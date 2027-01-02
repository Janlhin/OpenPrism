"""缝 B 客户端：只依赖版本化 HTTP/JSON 契约，严禁 import RTC 任何 Python 模块。

请求：POST /rpc
  {"contractVersion":"1.0","workspace":...,"command":...,"params":...,"idempotencyKey":...}
响应：{contractVersion,tzdbVersion,code,params,rev,seq} 或 {isError,code,message}
"""

from __future__ import annotations

import json
import re
import threading
import urllib.error
import urllib.request
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable, Mapping

CONTRACT_VERSION = "1.0"
UID_RE = re.compile(r"^[A-Za-z0-9_-]{1,128}$")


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


class RtcRevisionConflict(RtcContractError):
    """版本前置校验失败：当前 rev 与 expectedRev 不一致，修改未应用。"""

    def __init__(
        self,
        *,
        expected_rev: Any,
        current_rev: Any,
        snapshot: Mapping[str, Any] | None = None,
        message: str | None = None,
        status: int = 409,
        payload: Mapping[str, Any] | None = None,
    ) -> None:
        text = message or f"版本冲突：期望 rev={expected_rev!r}，当前 rev={current_rev!r}"
        body = dict(payload or {})
        body.setdefault("code", "E_REV_CONFLICT")
        body.setdefault("rev", current_rev)
        body.setdefault("expectedRev", expected_rev)
        if snapshot is not None:
            body.setdefault("snapshot", dict(snapshot))
        super().__init__("E_REV_CONFLICT", text, status=status, payload=body)
        self.expected_rev = expected_rev
        self.current_rev = current_rev
        self.snapshot = dict(snapshot or {})

    @property
    def conflict_body(self) -> dict[str, Any]:
        return {
            "error": self.message,
            "code": "E_REV_CONFLICT",
            "rev": self.current_rev,
            "expectedRev": self.expected_rev,
            **({"snapshot": self.snapshot} if self.snapshot else {}),
        }


@dataclass(frozen=True)
class RtcResponse:
    contract_version: str
    tzdb_version: str
    code: str
    params: dict[str, Any]
    rev: Any
    seq: Any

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
    ) -> None:
        self.base_url = base_url.rstrip("/")
        self.contract_version = contract_version
        self.timeout = timeout
        self.data_dir = Path(data_dir).expanduser().resolve() if data_dir is not None else None
        self._urlopen = urlopen if urlopen is not None else urllib.request.urlopen
        # 同 workspace 的「读 rev → 写」必须串行，否则并发写会同时通过前置校验
        self._cas_guard = threading.Lock()
        self._cas_locks: dict[str, threading.Lock] = {}

    def _cas_lock(self, workspace: Path | str) -> threading.Lock:
        key = str(workspace)
        with self._cas_guard:
            lock = self._cas_locks.get(key)
            if lock is None:
                lock = threading.Lock()
                self._cas_locks[key] = lock
            return lock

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
        expected_rev: Any | None = None,
    ) -> RtcResponse:
        body = {
            "contractVersion": self.contract_version,
            "workspace": str(workspace),
            "command": command,
            "params": translate_params(command, params or {}),
            "idempotencyKey": idempotency_key,
        }
        if expected_rev is not None:
            # 缝 B 当前忽略未知顶层字段；未来支持 expectedRev 时此处即成为原子 CAS
            body["expectedRev"] = expected_rev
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
        expected_rev: Any | None = None,
    ) -> RtcResponse:
        return self.call(
            self.workspace(uid, data_dir),
            command,
            params,
            idempotency_key=idempotency_key,
            expected_rev=expected_rev,
        )

    def cas_call_for_uid(
        self,
        uid: str,
        command: str,
        params: Mapping[str, Any] | None = None,
        *,
        expected_rev: Any,
        idempotency_key: str | None = None,
        data_dir: Path | str | None = None,
    ) -> RtcResponse:
        """OP 侧最小可靠前置校验：读当前 rev 比较，一致才写并透传可选 expectedRev。

        宿主 CLI / 模型工具直接改 rtc.db 不会更新 gateway.db 的 plans.meta.rtcRev，
        因此必须以缝 B 当前 rev 为准；冲突时不重试、不合并、不覆盖。
        """
        workspace = self.workspace(uid, data_dir)
        with self._cas_lock(workspace):
            current = self.call_for_uid(uid, RtcCommand.STATUS, data_dir=data_dir)
            if current.rev != expected_rev:
                raise RtcRevisionConflict(
                    expected_rev=expected_rev,
                    current_rev=current.rev,
                    snapshot=current.params,
                )
            return self.call_for_uid(
                uid,
                command,
                params,
                idempotency_key=idempotency_key,
                expected_rev=expected_rev,
                data_dir=data_dir,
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
        code = str(payload.get("code") or "RTC_ERROR")
        message = str(payload.get("message") or "RTC 缝 B 返回错误")
        if code == "E_REV_CONFLICT":
            snapshot = payload.get("snapshot")
            return RtcRevisionConflict(
                expected_rev=payload.get("expectedRev"),
                current_rev=payload.get("rev"),
                snapshot=snapshot if isinstance(snapshot, Mapping) else None,
                message=message,
                status=status if status is not None else 409,
                payload=payload,
            )
        return RtcContractError(code, message, status=status, payload=payload)

    def overview(self, uid: str) -> RtcResponse:
        """read-only 总览：RTC 核无 overview 命令，直接取 status --json。"""
        return self.call_for_uid(uid, RtcCommand.STATUS)
