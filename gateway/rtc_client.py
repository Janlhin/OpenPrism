"""缝 B 客户端：只依赖版本化 HTTP/JSON 契约，严禁 import RTC 任何 Python 模块。

请求：POST /rpc
  {"contractVersion":"1.0","workspace":...,"command":...,"params":...,"idempotencyKey":...}
响应：{contractVersion,tzdbVersion,code,params,rev,seq} 或 {isError,code,message}
"""

from __future__ import annotations

import hashlib
import json
import re
import sqlite3
import threading
import urllib.error
import urllib.request
from contextlib import contextmanager
from dataclasses import dataclass, replace
from pathlib import Path
from typing import Any, Callable, Iterator, Mapping

from .db import GatewayDB, IdempotencyConflict

CONTRACT_VERSION = "1.0"
UID_RE = re.compile(r"^[A-Za-z0-9_-]{1,128}$")
KEY_RE = re.compile(r"^[A-Za-z0-9_.:-]{1,128}$")
# 幂等落账的写命令（read/preview 不落 outbox）
WRITE_COMMANDS = frozenset({"create", "add-window", "edit", "ack", "postpone", "cancel"})


def client_idempotency_key(body: Mapping[str, Any]) -> str | None:
    """校验缝 A 客户端幂等键；无键返回 None，由网关生成并随响应返回。"""
    raw = body.get("idempotencyKey")
    if raw is None:
        return None
    if not isinstance(raw, str) or not KEY_RE.match(raw.strip()):
        raise ValueError("idempotencyKey 需为 1–128 位字母、数字或 _.:-")
    return raw.strip()



class RtcContractError(Exception):
    """缝 B 错误（无论来自 HTTP 状态码还是 isError 分支）。"""

    def __init__(
        self,
        code: str,
        message: str,
        *,
        status: int | None = None,
        payload: Mapping[str, Any] | None = None,
    ) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.status = status
        self.payload = dict(payload or {})


@dataclass(frozen=True)
class RtcResponse:
    contract_version: str
    tzdb_version: str
    code: str
    params: dict[str, Any]
    rev: Any
    seq: Any
    idempotency_key: str | None = None
    replayed: bool = False
    ledger_seq: int | None = None
    ledger_ts: int | None = None

    @property
    def raw(self) -> dict[str, Any]:
        return {
            "contractVersion": self.contract_version,
            "tzdbVersion": self.tzdb_version,
            "code": self.code,
            "params": self.params,
            "rev": self.rev,
            "seq": self.seq,
        }


class RtcCommand:
    """缝 B 命令名（与语言无关的字符串，不绑定任何 RTC Python 实现）。"""

    STATUS = "status"
    NOW = "now"
    SCHEDULE = "schedule"
    HISTORY = "history"
    DUE = "due"
    PLAN = "plan"
    OVERVIEW = "overview"
    CREATE = "create"
    ADD_WINDOW = "add-window"
    EDIT = "edit"
    ACK = "ack"
    POSTPONE = "postpone"
    CANCEL = "cancel"


def workspace_for_uid(uid: str, data_dir: Path | str) -> Path:
    """一用户一 workspace：<OP_DATA>/rtc/<uid>；路径规范化并创建。"""
    if not UID_RE.match(uid):
        raise ValueError(f"非法 uid: {uid!r}")
    root = Path(data_dir).expanduser().resolve() / "rtc"
    workspace = (root / uid).resolve()
    if workspace.parent != root:
        raise ValueError(f"workspace 越界: {uid!r}")
    workspace.mkdir(parents=True, exist_ok=True)
    return workspace



# 缝 B 参数白名单：网关侧字段（planId/done/scope/tz 等）不得透传给 RTC 核 CLI，
# 只把与提醒相关的字段按核参数名映射过去；日期/时间判定全在 RTC 核内。
_RTC_ALLOWED: dict[str, frozenset[str]] = {
    "status": frozenset({"context", "now"}),
    "schedule": frozenset({"date", "month", "query", "kind", "json"}),
    "history": frozenset({"date", "month", "range", "query", "kind", "json"}),
    "due": frozenset({"now", "dry_run", "bootstrap", "dryRun"}),
    "plan": frozenset({"force", "reset_ringing", "for_date", "dry_run", "preview", "now", "dryRun"}),
    "create": frozenset({"title", "when", "start", "end", "rrule", "owner", "deadline", "pre_remind", "ddl_ladder", "snooze", "uid"}),
    "add-window": frozenset({"id", "label", "start", "end", "interval", "repeat", "ack", "ack_policy", "checklist", "oneoff", "date", "update", "dry_run", "window", "title", "window_id"}),
    "edit": frozenset({"uid", "alias", "title", "start", "end", "rrule", "owner", "deadline", "pre_remind", "ddl_ladder", "snooze"}),
    "ack": frozenset({"window", "text", "date", "source", "event_id", "snooze", "windowId", "note"}),
    "postpone": frozenset({"window", "to", "days", "deadline", "windowId"}),
    "cancel": frozenset({"window", "uid", "alias", "date", "undo", "windowId", "taskId"}),
    "simulate": frozenset({"date", "now"}),
    "now": frozenset({"json", "caller"}),
}

def translate_params(command: str, params: Mapping[str, Any]) -> dict[str, Any]:
    """把网关侧参数规整为缝 B 严格参数集，不透传宿主壳元数据。"""
    allowed = _RTC_ALLOWED.get(str(command).lower())
    if allowed is None:
        return {k: v for k, v in params.items() if v is not None}
    out: dict[str, Any] = {}
    for k, v in params.items():
        if v is None:
            continue
        if k == "dryRun":
            out["dry_run"] = v
        elif k == "windowId":
            out["window"] = v
        elif k == "note":
            out["text"] = v
        elif k == "taskId":
            out["uid"] = v
        elif k in allowed:
            out[k] = v
    if command == "create":
        if "deadline" not in out and params.get("due") and params.get("scope") == "deadline":
            out["deadline"] = params["due"]
        if "uid" not in out and params.get("planId"):
            out["uid"] = params["planId"]
    elif command == "edit":
        if "uid" not in out and params.get("planId"):
            out["uid"] = params["planId"]
        if "deadline" not in out and params.get("due") and params.get("scope") == "deadline":
            out["deadline"] = params["due"]
    return out

class RtcClient:
    def __init__(
        self,
        base_url: str,
        *,
        contract_version: str = CONTRACT_VERSION,
        timeout: float = 10.0,
        data_dir: Path | str | None = None,
        urlopen: Callable[..., Any] | None = None,
        db: GatewayDB | None = None,
    ) -> None:
        self.base_url = base_url.rstrip("/")
        self.contract_version = contract_version
        self.timeout = timeout
        self.data_dir = Path(data_dir).expanduser().resolve() if data_dir is not None else None
        self._urlopen = urlopen if urlopen is not None else urllib.request.urlopen
        self.db = db
        self._write_locks: dict[tuple[str, str, str], tuple[threading.Lock, int]] = {}
        self._write_locks_guard = threading.Lock()

    @contextmanager
    def _serialized_write(self, uid: str, command: str, key: str) -> Iterator[None]:
        """按 (uid, command, key) 串行化进程内并发写，后到者重查 outbox 直接命中原响应。"""
        ident = (uid, command.lower(), key)
        with self._write_locks_guard:
            lock, refs = self._write_locks.get(ident, (None, 0))
            if lock is None:
                lock = threading.Lock()
            self._write_locks[ident] = (lock, refs + 1)
        try:
            with lock:
                yield
        finally:
            with self._write_locks_guard:
                _, refs = self._write_locks[ident]
                if refs <= 1:
                    del self._write_locks[ident]
                else:
                    self._write_locks[ident] = (lock, refs - 1)

    def workspace(self, uid: str, data_dir: Path | str | None = None) -> Path:
        root = data_dir if data_dir is not None else self.data_dir
        if root is None:
            raise ValueError("RtcClient 未配置 data_dir，无法映射 workspace")
        return workspace_for_uid(uid, root)

    def call(
        self,
        workspace: Path | str,
        command: str,
        params: Mapping[str, Any] | None = None,
        *,
        idempotency_key: str | None = None,
    ) -> RtcResponse:
        return self._send(workspace, command, translate_params(command, params or {}), idempotency_key)

    def _send(
        self,
        workspace: Path | str,
        command: str,
        params: Mapping[str, Any],
        idempotency_key: str | None,
    ) -> RtcResponse:
        body = {
            "contractVersion": self.contract_version,
            "workspace": str(workspace),
            "command": command,
            "params": params,
            "idempotencyKey": idempotency_key,
        }
        raw = json.dumps(body, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        req = urllib.request.Request(
            f"{self.base_url}/rpc",
            data=raw,
            method="POST",
            headers={"Content-Type": "application/json", "Accept": "application/json"},
        )
        try:
            with self._urlopen(req, timeout=self.timeout) as resp:
                status = getattr(resp, "status", 200)
                text = resp.read().decode("utf-8")
        except urllib.error.HTTPError as exc:
            text = exc.read().decode("utf-8", errors="replace")
            raise self._parse_error(text, status=exc.code) from exc
        except (urllib.error.URLError, TimeoutError, OSError) as exc:
            raise RtcContractError("RTC_UNREACHABLE", f"RTC 缝 B 不可达: {exc}") from exc
        return self.parse_response(text, status=status)

    def call_for_uid(
        self,
        uid: str,
        command: str,
        params: Mapping[str, Any] | None = None,
        *,
        idempotency_key: str | None = None,
        data_dir: Path | str | None = None,
        on_commit: Callable[[RtcResponse], None] | None = None,
    ) -> RtcResponse:
        workspace = self.workspace(uid, data_dir)
        if command.lower() not in WRITE_COMMANDS:
            return self.call(workspace, command, params, idempotency_key=idempotency_key)
        # #284：无客户端键时按规范化请求指纹确定性生成，双击/重放同一请求复用同一 key；
        # 调用缝 B 前先落 outbox，超时/崩溃后重试取回原响应，不重复落账。
        translated = translate_params(command, params or {})
        fingerprint = self._fingerprint(workspace, command, translated)
        key = idempotency_key or f"gw-{fingerprint[:32]}"
        if self.db is None:
            return replace(self._send(workspace, command, translated, key), idempotency_key=key)
        with self._serialized_write(uid, command, key):
            try:
                cached = self.db.claim_rtc_write(uid, command, key, fingerprint)
            except IdempotencyConflict as exc:
                raise RtcContractError("IDEMPOTENCY_CONFLICT", str(exc), status=409) from exc
            if cached is not None:
                return self._from_cached(cached, key)
            try:
                resp = self._send(workspace, command, translated, key)
            except RtcContractError as exc:
                # 缝 B 明确返回 isError/4xx 说明未落账：标记 failed 释放键，允许改参后重试
                if exc.payload.get("isError") or (exc.status is not None and 400 <= exc.status < 500):
                    self.db.fail_rtc_write(uid, command, key)
                raise
            self.db.finish_rtc_write(uid, command, key, resp.raw)
            resp = replace(resp, idempotency_key=key)
            if on_commit is not None:
                on_commit(resp)
            return resp

    def _fingerprint(self, workspace: Path, command: str, params: Mapping[str, Any]) -> str:
        """与缝 B 对齐的规范化请求指纹；只含缝 B 契约字段，不含宿主壳元数据。"""
        canonical = {
            "contractVersion": self.contract_version,
            "command": command,
            "workspace": str(workspace.resolve()),
            "params": params,
        }
        raw = json.dumps(canonical, sort_keys=True, ensure_ascii=False, separators=(",", ":"), default=str)
        return hashlib.sha256(raw.encode("utf-8")).hexdigest()

    @staticmethod
    def _from_cached(row: sqlite3.Row, key: str) -> RtcResponse:
        data = json.loads(row["response_json"])
        return RtcResponse(
            contract_version=str(data["contractVersion"]),
            tzdb_version=str(data["tzdbVersion"]),
            code=str(data["code"]),
            params=dict(data["params"]),
            rev=data["rev"],
            seq=data["seq"],
            idempotency_key=key,
            replayed=True,
            ledger_seq=row["ledger_seq"],
            ledger_ts=row["ledger_ts"],
        )

    def parse_response(self, text: str, *, status: int = 200) -> RtcResponse:
        try:
            payload = json.loads(text)
        except (ValueError, TypeError) as exc:
            raise RtcContractError("INVALID_RTC_RESPONSE", "缝 B 响应不是合法 JSON", status=status) from exc
        if not isinstance(payload, dict):
            raise RtcContractError("INVALID_RTC_RESPONSE", "缝 B 响应必须是 JSON 对象", status=status)
        if payload.get("isError"):
            raise self._error_from_payload(payload, status=status)
        if status >= 400:
            raise RtcContractError(
                str(payload.get("code") or "RTC_HTTP_ERROR"),
                str(payload.get("message") or f"HTTP {status}"),
                status=status,
                payload=payload,
            )
        version = payload.get("contractVersion")
        if not isinstance(version, str) or version.split(".")[0] != self.contract_version.split(".")[0]:
            raise RtcContractError(
                "CONTRACT_VERSION_MISMATCH",
                f"缝 B 契约版本不兼容: {version!r}（期望 {self.contract_version}）",
                status=status,
                payload=payload,
            )
        required = ("contractVersion", "tzdbVersion", "code", "params", "rev", "seq")
        missing = [k for k in required if k not in payload]
        if missing:
            raise RtcContractError(
                "INVALID_RTC_RESPONSE",
                f"缝 B 响应缺少字段: {', '.join(missing)}",
                status=status,
                payload=payload,
            )
        params = payload["params"]
        if not isinstance(params, dict) or not isinstance(payload["code"], str):
            raise RtcContractError(
                "INVALID_RTC_RESPONSE",
                "缝 B 响应 code 需为字符串、params 需为对象",
                status=status,
                payload=payload,
            )
        return RtcResponse(
            contract_version=version,
            tzdb_version=str(payload["tzdbVersion"]),
            code=payload["code"],
            params=params,
            rev=payload["rev"],
            seq=payload["seq"],
        )

    @staticmethod
    def _parse_error(text: str, *, status: int) -> RtcContractError:
        try:
            payload = json.loads(text)
        except (ValueError, TypeError):
            raise RtcContractError("RTC_HTTP_ERROR", f"HTTP {status}", status=status) from None
        if isinstance(payload, dict):
            return RtcClient._error_from_payload(payload, status=status)
        return RtcContractError("RTC_HTTP_ERROR", f"HTTP {status}", status=status)

    @staticmethod
    def _error_from_payload(payload: Mapping[str, Any], *, status: int | None) -> RtcContractError:
        return RtcContractError(
            str(payload.get("code") or "RTC_ERROR"),
            str(payload.get("message") or "RTC 缝 B 返回错误"),
            status=status,
            payload=payload,
        )

    def overview(self, uid: str) -> RtcResponse:
        """read-only 总览：RTC 核无 overview 命令，直接取 status --json。"""
        return self.call_for_uid(uid, RtcCommand.STATUS)
