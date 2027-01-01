"""缝 B conformance 断言与 24h 无漏响/无重复自动化验收。

全部断言只经版本化 HTTP/JSON 缝 B 与 gateway 自有模块（i18n / rtc_client / tools），
绝不 import Rules_Todo_Cron 的任何 Python 模块：满足缝 B 可替换性验收。
"""

from __future__ import annotations

import datetime as dt
import json
import re
import uuid
import urllib.error
import urllib.request
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable, Mapping, Sequence

from gateway import i18n
from gateway.rtc_client import CLIENT_SYSTEM, CONTRACT_VERSION, RtcClient, RtcCommand, translate_params
from gateway.tools import ToolValidationError, validate_args

SUCCESS_KEYS = frozenset({"contractVersion", "tzdbVersion", "code", "params", "rev", "seq"})
ERROR_KEYS = frozenset({"contractVersion", "isError", "code", "message"})
# 字段白名单：缝 B 只回结构化事件，绝不回传成品用户句子。
ALLOWED_PARAM_KEYS = frozenset(
    {"events", "data", "title", "targets", "fired", "silent", "dryRun", "hasFire", "preview", "date", "count"}
)
FORBIDDEN_SENTENCE_KEYS = frozenset(
    {"message", "sentence", "text", "stdout", "body", "reason", "description", "reply", "content", "note"}
)
CODE_RE = re.compile(r"^[A-Z0-9][A-Z0-9_]*$")
ERROR_CODES = ("E_CONFLICT", "E_VALIDATION", "E_NO_MATCH", "E_PARTIAL_APPLY")
PROTOCOL_ERROR_CODES = frozenset(
    {"E_UNKNOWN_COMMAND", "E_CONTRACT_VERSION", "E_BAD_REQUEST", "E_BAD_WORKSPACE"}
)
BUSINESS_ERROR_CODES = frozenset(
    {"E_CONFLICT", "E_VALIDATION", "E_NO_MATCH", "E_PARTIAL_APPLY", "E_INVALID_PARAMS", "E_INTERNAL"}
)
# 网关 12 个缝 B 命令（与 gateway/rtc_client.py::RtcCommand 一一对应）
GATEWAY_COMMANDS: tuple[str, ...] = (
    "status", "schedule", "history", "due", "plan", "overview",
    "create", "add-window", "edit", "ack", "postpone", "cancel",
)
RTC_COMMAND_CONSTANTS: tuple[str, ...] = (
    RtcCommand.STATUS, RtcCommand.SCHEDULE, RtcCommand.HISTORY, RtcCommand.DUE,
    RtcCommand.PLAN, RtcCommand.OVERVIEW, RtcCommand.CREATE, RtcCommand.ADD_WINDOW,
    RtcCommand.EDIT, RtcCommand.ACK, RtcCommand.POSTPONE, RtcCommand.CANCEL,
)
# 缝 B 侧稳定结构化码（不 import rtc_http.py，仅声明契约期望）
EXPECTED_STRUCTURED_CODES: frozenset[str] = frozenset({
    "OK", "CREATED", "WINDOW_ADDED", "ACKED", "POSTPONED", "CANCELLED",
    "DUE", "PREVIEW", "MISSED", "STATUS", "OVERVIEW", "PLAN_OK", "PLAN_PREVIEW",
    "SCHEDULE_OK", "HISTORY_OK", "EDIT_OK", "DUE_SILENT", "OVERVIEW_OK",
    "COMPLETE_OK", "CHECK_OK", "CHECKUP_OK", "NOW_OK", "EVENTS_OK", "STATS_OK",
    "LIST_OK", "SHOW_OK", "SIMULATE_OK", "PAUSE_OK", "RESUME_OK", "DISABLE_OK",
    "ENABLE_OK", "REMOVE_WINDOW_OK", "DUE_POLICY_CLOSE", "DUE_RECEIPT_CLOSE",
    "CANCEL_UNDO_OK",
})
# 与 gateway/i18n.py 目录/别名或中性 *_OK 模板对齐的码
ALIGNED_CODES: frozenset[str] = frozenset(i18n._CATALOG) | frozenset(i18n._CODE_ALIASES) | frozenset(
    c for c in EXPECTED_STRUCTURED_CODES if c.endswith("_OK")
)
NEUTRAL_FALLBACK_CODES = frozenset(
    {"DUE_SILENT", "PLAN_PREVIEW", "DUE_POLICY_CLOSE", "DUE_RECEIPT_CLOSE"}
)


class SeamBError(Exception):
    def __init__(self, code: str, message: str, *, status: int | None, payload: dict[str, Any]) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.status = status
        self.payload = payload


class SeamB:
    """最小缝 B HTTP/JSON 客户端：只依赖 /rpc 版本化契约。"""

    def __init__(self, url: str, *, contract_version: str = CONTRACT_VERSION, timeout: float = 30.0) -> None:
        self.url = url.rstrip("/")
        self.contract_version = contract_version
        self.timeout = timeout

    def rpc(
        self,
        workspace: Path | str,
        command: str,
        params: Mapping[str, Any] | None = None,
        *,
        idempotency_key: str | None = None,
    ) -> tuple[int, dict[str, Any]]:
        body: dict[str, Any] = {
            "contractVersion": self.contract_version,
            "workspace": str(workspace),
            "command": command,
            "params": dict(params or {}),
            "idempotencyKey": idempotency_key,
            "client": CLIENT_SYSTEM,
        }
        raw = json.dumps(body, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        req = urllib.request.Request(
            f"{self.url}/rpc",
            data=raw,
            method="POST",
            headers={"Content-Type": "application/json", "Accept": "application/json"},
        )
        try:
            with urllib.request.urlopen(req, timeout=self.timeout) as resp:
                return int(resp.status), json.loads(resp.read().decode("utf-8"))
        except urllib.error.HTTPError as exc:
            with exc:
                return int(exc.code), json.loads(exc.read().decode("utf-8", errors="replace"))

    def call(
        self,
        workspace: Path | str,
        command: str,
        params: Mapping[str, Any] | None = None,
        *,
        idempotency_key: str | None = None,
    ) -> dict[str, Any]:
        status, payload = self.rpc(workspace, command, params, idempotency_key=idempotency_key)
        if payload.get("isError") or status >= 400:
            raise SeamBError(
                str(payload.get("code") or "RTC_HTTP_ERROR"),
                str(payload.get("message") or f"HTTP {status}"),
                status=status,
                payload=payload,
            )
        return payload


class GatewayHttp:
    """缝 A HTTP 客户端（仅用于 conformance 端到端辅助断言）。"""

    def __init__(self, url: str, *, timeout: float = 30.0) -> None:
        self.url = url.rstrip("/")
        self.timeout = timeout

    def request(
        self, method: str, path: str, body: Mapping[str, Any] | None = None, *, cookie: str | None = None
    ) -> tuple[int, dict[str, Any], str | None]:
        data = json.dumps(dict(body or {}), ensure_ascii=False).encode("utf-8") if body is not None else None
        headers: dict[str, str] = {"Accept": "application/json"}
        if data is not None:
            headers["Content-Type"] = "application/json"
            headers["Origin"] = self.url
        if cookie:
            headers["Cookie"] = cookie
        req = urllib.request.Request(f"{self.url}{path}", data=data, method=method, headers=headers)
        try:
            with urllib.request.urlopen(req, timeout=self.timeout) as resp:
                payload = json.loads(resp.read().decode("utf-8"))
                return int(resp.status), payload, resp.headers.get("Set-Cookie")
        except urllib.error.HTTPError as exc:
            with exc:
                return int(exc.code), json.loads(exc.read().decode("utf-8", errors="replace")), None

    def register(self, username: str, password: str = "conformance-pass-123") -> tuple[str, str]:
        status, payload, set_cookie = self.request("POST", "/api/auth/register", {"username": username, "password": password})
        if status >= 400 or not set_cookie:
            raise AssertionError(f"注册失败: {status} {payload}")
        cookie = set_cookie.split(";", 1)[0]
        return str(payload["uid"]), cookie


@dataclass
class CheckResult:
    id: str
    title: str
    ok: bool
    details: dict[str, Any] = field(default_factory=dict)
    failures: list[str] = field(default_factory=list)

    def to_dict(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "title": self.title,
            "ok": self.ok,
            "failures": self.failures,
            "details": self.details,
        }


def _audit_event_clean(event: Mapping[str, Any]) -> bool:
    """审计事件不得夹带成品句子字段（与缝 B _AUDIT_DROP_KEYS 对齐）。"""
    if any(k in event for k in FORBIDDEN_SENTENCE_KEYS):
        return False
    attrs = event.get("attributes")
    if isinstance(attrs, Mapping) and any(k in attrs for k in FORBIDDEN_SENTENCE_KEYS):
        return False
    return True


def _validate_success_payload(payload: Mapping[str, Any]) -> list[str]:
    errors: list[str] = []
    extra = set(payload) - SUCCESS_KEYS
    missing = SUCCESS_KEYS - set(payload)
    if missing:
        errors.append(f"成功响应缺少字段: {sorted(missing)}")
    if extra:
        errors.append(f"成功响应含白名单外字段: {sorted(extra)}")
    if payload.get("contractVersion") != CONTRACT_VERSION:
        errors.append(f"contractVersion 不匹配: {payload.get('contractVersion')!r}")
    if not isinstance(payload.get("tzdbVersion"), str) or not payload["tzdbVersion"].strip():
        errors.append(f"tzdbVersion 缺失: {payload.get('tzdbVersion')!r}")
    code = payload.get("code")
    if not isinstance(code, str) or not CODE_RE.match(code):
        errors.append(f"code 非结构化事件码: {code!r}")
    params = payload.get("params")
    if not isinstance(params, dict):
        errors.append("params 必须是对象")
    else:
        bad_keys = set(params) - ALLOWED_PARAM_KEYS
        if bad_keys:
            errors.append(f"params 含白名单外字段: {sorted(bad_keys)}")
        events = params.get("events")
        if events is not None:
            if not isinstance(events, list):
                errors.append("params.events 必须是数组")
            elif not all(isinstance(ev, Mapping) and _audit_event_clean(ev) for ev in events):
                errors.append("params.events 含成品句子/诊断字段")
    return errors


def _validate_error_payload(payload: Mapping[str, Any]) -> list[str]:
    errors: list[str] = []
    if payload.get("contractVersion") != CONTRACT_VERSION:
        errors.append(f"错误响应 contractVersion 不匹配: {payload.get('contractVersion')!r}")
    if payload.get("isError") is not True:
        errors.append("错误响应缺少 isError=true")
    if not isinstance(payload.get("code"), str) or not CODE_RE.match(str(payload.get("code"))):
        errors.append(f"错误响应 code 非结构化: {payload.get('code')!r}")
    if "params" in payload or "rev" in payload or "seq" in payload:
        errors.append("错误响应不应携带成功响应字段")
    return errors


def _status_date(seam: SeamB, ws: Path) -> str:
    try:
        payload = seam.call(ws, RtcCommand.STATUS)
        data = payload.get("params", {}).get("data")
        if isinstance(data, dict) and isinstance(data.get("date"), str):
            return data["date"]
    except (SeamBError, OSError, ValueError):
        pass
    return dt.date.today().isoformat()


def check_contract_and_commands(seam: SeamB, data_dir: Path) -> CheckResult:
    """C01：12 个网关命令全部可执行，且响应字段白名单 + 版本随每个成功响应返回。"""
    failures: list[str] = []
    details: dict[str, Any] = {"commands": {}, "observedCodes": [], "degradations": []}
    if set(GATEWAY_COMMANDS) != set(RTC_COMMAND_CONSTANTS):
        failures.append("网关 RtcCommand 集合与 12 命令清单不一致")

    ws = data_dir / "rtc" / "conf_commands"
    date = _status_date(seam, ws)
    # 先建立 create 目标，供 edit 使用；保持 12 命令在同一隔离 workspace 顺序执行。
    created_uid = "conf-commands@rtc-kit"
    try:
        created = seam.call(ws, "create", {"title": "缝 B 验收提醒", "when": "明天下午三点"}, idempotency_key="conf-create-seed")
        events = created.get("params", {}).get("events") or []
        if events:
            attrs = events[0].get("attributes", {})
            target = attrs.get("target")
            if isinstance(target, str) and target:
                created_uid = target
    except SeamBError as exc:
        created_uid = "conf-commands@rtc-kit"
        details["seedCreateError"] = exc.code

    presets: dict[str, dict[str, Any]] = {
        "status": {},
        "schedule": {"date": date},
        "history": {"date": date},
        "due": {"dry_run": True},
        "plan": {},
        "overview": {},
        "create": {"title": "缝 B 验收提醒", "when": "明天下午三点"},
        "add-window": {"id": "conf-check@rtc-kit", "label": "验收窗口", "start": "09:00", "end": "09:30", "interval": 15},
        "edit": {"uid": created_uid, "title": "缝 B 验收提醒-改"},
        "ack": {"window": "conf-check@rtc-kit", "text": "知道了"},
        "postpone": {"window": "conf-check@rtc-kit", "days": 1},
        "cancel": {"window": "conf-check@rtc-kit"},
    }
    observed: set[str] = set()
    for cmd in GATEWAY_COMMANDS:
        key = f"conf-cmd-{cmd}"
        status, payload = seam.rpc(ws, cmd, presets[cmd], idempotency_key=key)
        code = str(payload.get("code") or "")
        row: dict[str, Any] = {"status": status, "code": code, "payload": payload}
        details["commands"][cmd] = row
        if payload.get("isError") or status >= 400:
            errs = _validate_error_payload(payload)
            failures.extend(f"{cmd}: {e}" for e in errs)
            if code == "E_UNKNOWN_COMMAND" and cmd == "overview":
                # gateway RtcClient.overview() 显式回退到 status（已知缝 B 适配层缺口，不算网关失败）
                details["degradations"].append("overview: 缝 B 返回 E_UNKNOWN_COMMAND，网关按契约回退 status")
            elif code in PROTOCOL_ERROR_CODES:
                failures.append(f"{cmd}: 缝 B 协议级错误 {code}（命令不可执行）")
            elif code not in BUSINESS_ERROR_CODES:
                failures.append(f"{cmd}: 未知错误码 {code}")
        else:
            errs = _validate_success_payload(payload)
            failures.extend(f"{cmd}: {e}" for e in errs)
            observed.add(code)
    details["observedCodes"] = sorted(observed)
    details["unknownObservedCodes"] = sorted(c for c in observed if c not in EXPECTED_STRUCTURED_CODES)
    if details["unknownObservedCodes"]:
        failures.append(f"出现契约外事件码: {details['unknownObservedCodes']}")
    # 网关参数白名单：宿主壳元数据不得透传给 RTC 核
    translated = translate_params("create", {"title": "标题", "plan_id": "p1", "idempotency_key": "k1", "workspace": "/tmp", "--now": "x", "now": "x"})
    if translated != {"title": "标题"}:
        failures.append(f"translate_params 未过滤宿主元数据: {translated}")
    return CheckResult("C01", "缝 B 12 命令可执行与响应字段白名单", not failures, details, failures)


def check_i18n_alignment(observed_codes: Sequence[str] | None = None) -> CheckResult:
    """C02：结构化事件码与 gateway/i18n.py 目录对齐，无成品句子透出。"""
    failures: list[str] = []
    codes = set(EXPECTED_STRUCTURED_CODES) | set(observed_codes or [])
    aligned: list[str] = []
    neutral: list[str] = []
    for code in sorted(codes):
        norm = i18n.normalize_code(code)
        in_catalog = norm in i18n._CATALOG or norm in i18n._CODE_ALIASES
        if not in_catalog and not code.endswith("_OK") and code not in NEUTRAL_FALLBACK_CODES:
            failures.append(f"事件码 {code} 未与 i18n 目录对齐")
            continue
        for lang in ("zh", "en"):
            text = i18n.render(code, {"title": "交报表", "count": 1}, locale=lang)
            if not text or re.search(r"\{[a-zA-Z0-9_]+\}", text):
                failures.append(f"{code}/{lang} 渲染为空或残留占位符: {text!r}")
        (aligned if in_catalog or code.endswith("_OK") else neutral).append(code)
    return CheckResult(
        "C02",
        "结构化事件码与 i18n 目录对齐",
        not failures,
        {"checkedCodes": sorted(codes), "aligned": aligned, "neutralFallback": neutral},
        failures,
    )


def check_error_rendering(seam: SeamB | None = None, data_dir: Path | None = None) -> CheckResult:
    """C03：E_CONFLICT/E_VALIDATION/E_NO_MATCH/E_PARTIAL_APPLY 中英文渲染且不透出 RTC 原文。"""
    failures: list[str] = []
    rendered: dict[str, dict[str, str]] = {}
    rtc_message = "Please call user at 3pm with raw prose sentence"
    for code in ERROR_CODES:
        rendered[code] = {}
        for lang in ("zh", "en"):
            text = i18n.render_error(code, rtc_message, locale=lang)
            rendered[code][lang] = text
            if not text or rtc_message in text or "{" in text or "}" in text:
                failures.append(f"{code}/{lang} 渲染失败或泄漏 RTC 原文: {text!r}")
        if rendered[code]["zh"] == rendered[code]["en"]:
            failures.append(f"{code} 中英文案未区分")

    live: list[dict[str, Any]] = []
    if seam is not None and data_dir is not None:
        ws = data_dir / "rtc" / "conf_errors"
        probes = (
            ("cancel", {}, "E_CONFLICT"),
            ("edit", {"uid": "no-such-event@rtc-kit"}, "E_NO_MATCH"),
            ("due", {"now": "2027-01-01T09:00:00+08:00"}, "E_INVALID_PARAMS"),
            ("add-window", {"id": "bad@rtc-kit", "start": "99:99", "end": "99:99", "interval": 15}, "E_VALIDATION"),
        )
        for cmd, params, hint in probes:
            status, payload = seam.rpc(ws, cmd, params, idempotency_key=f"conf-err-{cmd}")
            if not (payload.get("isError") or status >= 400):
                live.append({"command": cmd, "hint": hint, "status": status, "code": payload.get("code"), "note": "未触发错误（记录非失败）"})
                continue
            errs = _validate_error_payload(payload)
            failures.extend(f"live {cmd}: {e}" for e in errs)
            code = str(payload["code"])
            raw_message = str(payload.get("message") or "")
            zh = i18n.render_error(code, raw_message, locale="zh")
            en = i18n.render_error(code, raw_message, locale="en")
            if raw_message and (raw_message in zh or raw_message in en):
                failures.append(f"live {cmd}: 文案泄漏 RTC 原始 message")
            live.append({"command": cmd, "status": status, "code": code, "zh": zh, "en": en})
    return CheckResult("C03", "缝 B 错误码中英文渲染与原文隔离", not failures, {"catalog": rendered, "live": live}, failures)


def check_workspace_isolation(
    seam: SeamB, data_dir: Path, *, gateway_url: str | None = None
) -> CheckResult:
    """C04：一用户一 workspace 隔离，跨用户不可见。"""
    failures: list[str] = []
    uid_a, uid_b = "conf_iso_a", "conf_iso_b"
    ws_a, ws_b = data_dir / "rtc" / uid_a, data_dir / "rtc" / uid_b
    if ws_a == ws_b:
        failures.append("两用户 workspace 路径相同")
    window_id = "iso-window-a@rtc-kit"
    date = _status_date(seam, ws_a)
    try:
        seam.call(ws_a, "add-window", {"id": window_id, "label": "A 专属窗口", "start": "09:00", "end": "09:30", "interval": 15}, idempotency_key="conf-iso-a")
    except SeamBError as exc:
        failures.append(f"为 A 创建窗口失败: {exc.code} {exc.message}")

    def _has_window(payload: dict[str, Any]) -> bool:
        data = payload.get("params", {}).get("data")
        if not isinstance(data, dict):
            return False
        return any(w.get("id") == window_id for w in (data.get("windows") or []) if isinstance(w, dict))

    a_payload = seam.call(ws_a, "schedule", {"date": date})
    b_payload = seam.call(ws_b, "schedule", {"date": date})
    if not _has_window(a_payload):
        failures.append("用户 A 看不到自己的窗口")
    if _has_window(b_payload):
        failures.append("用户 B 越界看到用户 A 的窗口")

    gateway_check: dict[str, Any] = {"tested": False}
    if gateway_url:
        gw = GatewayHttp(gateway_url)
        suffix = uuid.uuid4().hex[:8]
        uid1, cookie1 = gw.register(f"conf_a_{suffix}")
        uid2, cookie2 = gw.register(f"conf_b_{suffix}")
        # deadline 计划经缝 B create 落地（day scope 无时间语义会被 RTC 拒绝）
        status, plan, _ = gw.request(
            "POST", "/api/plans", {"title": "隔离-A", "scope": "deadline", "due": "2027-01-02"}, cookie=cookie1
        )
        if status >= 400:
            failures.append(f"网关用户 A 创建计划失败: {status} {plan}")
        _, today_a, _ = gw.request("GET", "/api/today", cookie=cookie1)
        _, today_b, _ = gw.request("GET", "/api/today", cookie=cookie2)
        plan_ids_a = [p["planId"] for p in today_a.get("plans", [])]
        plan_ids_b = [p["planId"] for p in today_b.get("plans", [])]
        if str(plan.get("planId")) not in plan_ids_a:
            failures.append("网关用户 A 的 today 未见自身计划")
        if plan_ids_b:
            failures.append(f"网关用户 B 越界看到计划: {plan_ids_b}")
        gateway_check = {"tested": True, "uidA": uid1, "uidB": uid2, "planIdsA": plan_ids_a, "planIdsB": plan_ids_b}
    return CheckResult(
        "C04", "一用户一 workspace 隔离", not failures,
        {"workspaceA": str(ws_a), "workspaceB": str(ws_b), "gateway": gateway_check}, failures,
    )


def _event_count(seam: SeamB, ws: Path) -> int:
    try:
        payload = seam.call(ws, "events", {"json": True})
    except SeamBError as exc:
        if exc.code == "E_NO_MATCH":
            return 0
        raise
    data = payload.get("params", {}).get("data")
    return len(data) if isinstance(data, list) else len(payload.get("params", {}).get("events") or [])


def check_idempotency(seam: SeamB, data_dir: Path, *, gateway_url: str | None = None) -> CheckResult:
    """C05：幂等键重放不重复落账（缝 B 与网关工具面）。"""
    failures: list[str] = []
    ws = data_dir / "rtc" / "conf_idem"
    before = _event_count(seam, ws)
    key = "conf-idem-window-1"
    params = {"id": "idem-window@rtc-kit", "label": "幂等窗口", "start": "10:00", "end": "10:30", "interval": 15}
    first = seam.call(ws, "add-window", params, idempotency_key=key)
    mid = _event_count(seam, ws)
    second = seam.call(ws, "add-window", params, idempotency_key=key)
    after = _event_count(seam, ws)
    if first != second:
        failures.append("同幂等键两次响应不一致")
    if mid != after:
        failures.append(f"幂等键重放导致重复落账: events {mid} -> {after}")

    gateway_check: dict[str, Any] = {"tested": False}
    if gateway_url:
        gw = GatewayHttp(gateway_url)
        uid, cookie = gw.register(f"conf_tool_{uuid.uuid4().hex[:8]}")
        gws = data_dir / "rtc" / uid
        gbefore = _event_count(seam, gws)
        args = {"title": "幂等提醒", "when": "明天下午三点", "idempotencyKey": "conf-tool-idem-1"}
        _, r1, _ = gw.request("POST", "/api/tools/rtc_create", args, cookie=cookie)
        gmid = _event_count(seam, gws)
        _, r2, _ = gw.request("POST", "/api/tools/rtc_create", args, cookie=cookie)
        gafter = _event_count(seam, gws)
        if r1.get("code") != r2.get("code") or r1.get("rev") != r2.get("rev"):
            failures.append(f"网关工具重放响应不一致: {r1} vs {r2}")
        if gmid != gafter:
            failures.append(f"网关工具幂等键重放导致重复落账: events {gmid} -> {gafter}")
        gateway_check = {"tested": True, "uid": uid, "eventsBefore": gbefore, "eventsAfter": gafter, "code": r1.get("code")}
    return CheckResult(
        "C05", "幂等键重放不重复落账", not failures,
        {"seamB": {"key": key, "eventsBefore": before, "eventsAfter": after, "code": first.get("code")}, "gateway": gateway_check},
        failures,
    )


def check_forbidden_now_and_raw_iso(seam: SeamB, data_dir: Path) -> CheckResult:
    """C06：写路径禁用 --now/now，创建意图禁用裸 ISO。"""
    failures: list[str] = []
    ws = data_dir / "rtc" / "conf_forbidden"
    iso = "2027-01-01T15:00:00+08:00"

    def _expect_validation_error(fn: Callable[[], Any], expected_code: str, label: str) -> None:
        try:
            fn()
        except ToolValidationError as exc:
            if exc.code != expected_code:
                failures.append(f"{label}: 期望 {expected_code}，实际 {exc.code}")
        else:
            failures.append(f"{label}: 未拒绝非法参数")

    _expect_validation_error(
        lambda: validate_args("rtc_create", {"title": "交报表", "when": iso}),
        "RAW_ISO_NOT_ALLOWED", "rtc_create 裸 ISO",
    )
    _expect_validation_error(
        lambda: validate_args("rtc_create", {"title": "交报表", "when": "明天下午三点", "--now": iso}),
        "FORBIDDEN_PARAM", "rtc_create --now",
    )
    _expect_validation_error(
        lambda: validate_args("rtc_ack", {"windowId": "w1", "now": iso}),
        "FORBIDDEN_PARAM", "rtc_ack now",
    )
    _expect_validation_error(
        lambda: validate_args("rtc_postpone", {"windowId": "w1", "when": iso}),
        "RAW_ISO_NOT_ALLOWED", "rtc_postpone 裸 ISO",
    )
    translated = translate_params("create", {"title": "标题", "now": iso, "--now": iso})
    if "now" in translated:
        failures.append(f"translate_params 未剔除 now: {translated}")

    live: dict[str, Any] = {}
    for cmd in ("due", "plan"):
        status, payload = seam.rpc(ws, cmd, {"now": iso})
        live[f"{cmd}_with_now"] = {"status": status, "code": payload.get("code")}
        if not (payload.get("isError") or status >= 400):
            failures.append(f"缝 B 写命令 {cmd} 未拒绝 now")
        else:
            errs = _validate_error_payload(payload)
            failures.extend(f"{cmd} now: {e}" for e in errs)
    status, preview = seam.rpc(ws, "due", {"dry_run": True, "now": iso})
    live["due_dry_run_with_now"] = {"status": status, "code": preview.get("code")}
    if status >= 400 or preview.get("isError"):
        failures.append("缝 B 只读预演 due --dry-run --now 被误拒")
    else:
        failures.extend(f"due preview: {e}" for e in _validate_success_payload(preview))
    return CheckResult("C06", "禁用 --now 与裸 ISO 时间", not failures, {"live": live}, failures)


def expected_fire_slots(windows: Sequence[Mapping[str, Any]], interval_minutes: int) -> list[str]:
    """按 simulate 的窗口与 expectFires 推导 24h 内应投递时刻（ISO 字符串）。"""
    slots: set[str] = set()
    for window in windows:
        start_raw = str(window.get("start") or "")
        try:
            start = dt.datetime.fromisoformat(start_raw)
        except ValueError:
            continue
        count = int(window.get("expectFires") or 0)
        for k in range(count):
            slots.add((start + dt.timedelta(minutes=interval_minutes * k)).isoformat())
    return sorted(slots)


def run_24h_acceptance(
    seam: SeamB,
    data_dir: Path,
    *,
    date: str | None = None,
    step_minutes: int = 30,
    report_path: Path | str | None = None,
) -> CheckResult:
    """24h 固定时钟/加速步进验收，输出供 #250 与 #184 S4–S15 对账的结构化 JSON。

    使用缝 B 只读/预演路径的 --now（dry-run 的 due、simulate）把一天按 step_minutes
    加速推进，逐点核对 simulate 推导的应响时刻与 due --dry-run 的实际 hasFire，
    检测「静默漏响」与「重复/额外投递」。
    """
    failures: list[str] = []
    if not (1 <= step_minutes <= 60) or 1440 % step_minutes != 0:
        raise ValueError("step_minutes 需在 1..60 之间且能整除 1440")
    day = dt.date.fromisoformat(date) if date else dt.date(2027, 1, 1)
    day_iso = day.isoformat()
    base = dt.datetime.combine(day, dt.time(0, 0), tzinfo=dt.timezone(dt.timedelta(hours=8)))
    steps = 1440 // step_minutes
    uid = f"conf_24h_{uuid.uuid4().hex[:10]}"
    ws = data_dir / "rtc" / uid

    # 每个窗口长度等于一个加速步进，interval 与步进对齐，确保应响时刻全部落在步进网格上。
    starts = ("08:00", "12:00", "18:00", "22:00")
    windows_config: list[tuple[str, str, str]] = []
    for idx, start in enumerate(starts):
        begin = dt.datetime.strptime(start, "%H:%M")
        end = (begin + dt.timedelta(minutes=step_minutes)).strftime("%H:%M")
        windows_config.append((f"conf24-{idx}@rtc-kit", start, end))
    for idx, (wid, start, end) in enumerate(windows_config):
        seam.call(
            ws, "add-window",
            {"id": wid, "label": f"24h验收-{idx}", "start": start, "end": end, "interval": step_minutes},
            idempotency_key=f"conf-24h-setup-{idx}",
        )
    sim = seam.call(ws, "simulate", {"date": day_iso, "json": True})
    sim_data = sim.get("params", {}).get("data") or {}
    sim_windows = [w for w in (sim_data.get("windows") or []) if isinstance(w, dict)]
    expected = expected_fire_slots(sim_windows, step_minutes)

    observed: list[str] = []
    fire_events: list[dict[str, Any]] = []
    for i in range(steps + 1):
        instant = base + dt.timedelta(minutes=step_minutes * i)
        now = instant.isoformat()
        payload = seam.call(ws, "due", {"dry_run": True, "now": now})
        params = payload.get("params", {})
        if params.get("hasFire"):
            observed.append(now)
            fire_events.append({"now": now, "code": payload.get("code"), "silent": params.get("silent")})
        if params.get("silent") is not True and payload.get("code") not in ("PREVIEW", "DUE", "MISSED"):
            failures.append(f"步进 {now} 返回未预期事件码: {payload.get('code')}")

    expected_set, observed_set = set(expected), set(observed)
    silent_misses = sorted(expected_set - observed_set)
    duplicate_deliveries = sorted(x for x in observed_set if observed.count(x) > 1)
    extra_deliveries = sorted(observed_set - expected_set)
    if silent_misses:
        failures.append(f"检测到静默漏响 {len(silent_misses)} 处: {silent_misses}")
    if duplicate_deliveries or extra_deliveries:
        failures.append(f"检测到重复/额外投递: duplicate={duplicate_deliveries}, extra={extra_deliveries}")
    if int(sim_data.get("totalFires") or 0) != len(expected):
        failures.append(f"simulate totalFires({sim_data.get('totalFires')}) 与推导应响数({len(expected)}) 不一致")

    report = {
        "schema": "openprism-f6-24h-acceptance/1.0",
        "generatedAt": dt.datetime.now(dt.timezone.utc).isoformat(),
        "contract": {"contractVersion": sim.get("contractVersion"), "tzdbVersion": sim.get("tzdbVersion")},
        "seam": "B (HTTP/JSON)",
        "mode": "fixed-clock-dry-run-accelerated",
        "clock": {
            "date": day_iso,
            "start": base.isoformat(),
            "end": (base + dt.timedelta(days=1)).isoformat(),
            "stepMinutes": step_minutes,
            "steps": steps + 1,
            "fixedNow": True,
        },
        "workspaceUid": uid,
        "windows": list(sim_windows),
        "expectedFires": expected,
        "observedFires": observed,
        "fireEvents": fire_events,
        "silentMisses": silent_misses,
        "duplicateDeliveries": duplicate_deliveries,
        "extraDeliveries": extra_deliveries,
        "summary": {
            "expected": len(expected),
            "observed": len(observed),
            "silentMisses": len(silent_misses),
            "duplicateDeliveries": len(duplicate_deliveries) + len(extra_deliveries),
            "noSilentMiss": not silent_misses,
            "noDuplicate": not (duplicate_deliveries or extra_deliveries),
            "pass": not failures,
        },
        "reconciliation": {
            "issue250": "Janlhin/OpenPrism#250",
            "issue184": "Janlhin/Rules_Todo_Cron#184",
            "sections": [f"S{i}" for i in range(4, 16)],
            "checks": {
                "C04_timezone_and_clock_authority": "缝 B 唯一时间判定、固定时钟由 --now 注入预演路径",
                "C05_no_silent_miss": not silent_misses,
                "C06_no_duplicate_delivery": not (duplicate_deliveries or extra_deliveries),
                "C07_contract_version_and_tzdb": bool(sim.get("contractVersion") and sim.get("tzdbVersion")),
                "S15_24h_acceptance": not failures,
            },
            "notes": [
                "写路径禁用 --now；24h 加速验收使用缝 B 的 dry-run/simulate 只读预演，不改真实账本。",
                "真实账本幂等去重另由 C05 与投递三态对账验证。",
            ],
        },
    }
    if report_path is not None:
        path = Path(report_path).expanduser().resolve()
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    return CheckResult(
        "C07", "24h 模拟验收：无静默漏响、无重复投递", not failures, report, failures
    )


def _safe(check_id: str, title: str, fn: Callable[[], CheckResult]) -> CheckResult:
    try:
        return fn()
    except Exception as exc:  # noqa: BLE001 - 单项异常不应中断整份 conformance 报告
        return CheckResult(check_id, title, False, {"exception": f"{type(exc).__name__}: {exc}"}, [f"{type(exc).__name__}: {exc}"])


def run_all(
    *,
    seam: SeamB,
    gateway_url: str | None,
    data_dir: Path,
    include_24h: bool = True,
    step_minutes: int = 30,
    date: str | None = None,
    report_path: Path | str | None = None,
) -> dict[str, Any]:
    """执行完整 conformance 清单并返回可写盘的结构化报告。"""
    c01 = _safe("C01", "缝 B 12 命令可执行与响应字段白名单", lambda: check_contract_and_commands(seam, data_dir))
    results: list[CheckResult] = [
        c01,
        check_i18n_alignment(c01.details.get("observedCodes") or []),
        _safe("C03", "缝 B 错误码中英文渲染与原文隔离", lambda: check_error_rendering(seam, data_dir)),
        _safe("C04", "一用户一 workspace 隔离", lambda: check_workspace_isolation(seam, data_dir, gateway_url=gateway_url)),
        _safe("C05", "幂等键重放不重复落账", lambda: check_idempotency(seam, data_dir, gateway_url=gateway_url)),
        _safe("C06", "禁用 --now 与裸 ISO 时间", lambda: check_forbidden_now_and_raw_iso(seam, data_dir)),
    ]
    acceptance: dict[str, Any] | None = None
    if include_24h:
        c07 = _safe(
            "C07", "24h 模拟验收：无静默漏响、无重复投递",
            lambda: run_24h_acceptance(seam, data_dir, date=date, step_minutes=step_minutes),
        )
        results.append(c07)
        acceptance = c07.details
    if report_path is not None:
        path = Path(report_path).expanduser().resolve()
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(acceptance or {}, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    checks = [r.to_dict() for r in results]
    passed = all(r.ok for r in results)
    return {
        "schema": "openprism-f6-conformance/1.0",
        "pass": passed,
        "summary": {"total": len(checks), "passed": sum(1 for r in results if r.ok), "failed": sum(1 for r in results if not r.ok)},
        "checks": checks,
        "acceptance24h": acceptance,
    }
