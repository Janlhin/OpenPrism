"""IM 通道统一契约（网关唯一文案渲染层）。

- 入站归一为 InboundMessage（channel / uid / bind_key / text / msg_id / ts / raw）。
- 出站统一 send_text(uid, text) -> DeliveryReceipt，三态 sent / delivered / undelivered；
  RTC 只给 code+params，任何用户文案都经 gateway.i18n 渲染，绝不透出 RTC 成品句子。
- #140 绑定码仅从明确命令/字段解析 + 内存滑窗频控；
  #121/#145 先处理消息再推进游标/offset，异常不推进；
  #127 重绑清空 last_context_token / last_msg_ts 等旧会话凭据。
"""

from __future__ import annotations

import json
import re
import secrets
import time
import urllib.error
import urllib.request
from abc import ABC, abstractmethod
from collections import OrderedDict, deque
from dataclasses import dataclass, field
from enum import Enum
from typing import Any, Callable, Mapping

from .. import i18n

SEEN_MEM_LIMIT = 4096  # #158：内存去重集合硬上限（无持久化 store 时兜底）


class DeliveryState(str, Enum):
    """投递三态：sent=平台已受理；delivered=平台明确确认送达；undelivered=失败。"""

    SENT = "sent"
    DELIVERED = "delivered"
    UNDELIVERED = "undelivered"


@dataclass(frozen=True)
class EventMessage:
    """结构化 RTC 事件（code+params），发送前必须经 i18n.render 渲染。"""

    code: str
    params: Mapping[str, Any] = field(default_factory=dict)
    locale: str = i18n.DEFAULT_LOCALE


@dataclass(frozen=True)
class InboundMessage:
    """五通道归一后的入站消息。uid 为空串表示未绑定/系统事件，不得进入用户会话。"""

    channel: str
    uid: str
    bind_key: str
    text: str
    msg_id: str
    ts: int
    raw: dict[str, Any] = field(default_factory=dict)
    context_token: str = ""

    def to_dict(self) -> dict[str, Any]:
        return {
            "channel": self.channel,
            "uid": self.uid,
            "bindKey": self.bind_key,
            "text": self.text,
            "msgId": self.msg_id,
            "ts": self.ts,
            "contextToken": self.context_token,
            "raw": dict(self.raw),
        }


@dataclass(frozen=True)
class DeliveryReceipt:
    """投递回执；落账见 registry.ReceiptLedger。"""

    channel: str
    uid: str
    state: DeliveryState
    code: str = "OK"
    msg_id: str | None = None
    chunks: int = 0
    error: str = ""
    ts: int = field(default_factory=lambda: int(time.time() * 1000))

    @property
    def succeeded(self) -> bool:
        return self.state is not DeliveryState.UNDELIVERED

    def to_dict(self) -> dict[str, Any]:
        return {
            "channel": self.channel,
            "uid": self.uid,
            "state": self.state.value,
            "code": self.code,
            "msgId": self.msg_id,
            "chunks": self.chunks,
            "error": self.error,
            "ts": self.ts,
        }


@dataclass(frozen=True)
class ChunkAck:
    """单段发送结果。"""

    state: DeliveryState
    msg_id: str | None = None
    code: str = "OK"
    error: str = ""


class ImAdapterError(Exception):
    """通道层归一错误（签名/令牌/频控/网络/平台错误）。"""

    def __init__(
        self,
        code: str,
        message: str = "",
        *,
        status: int | None = None,
        retryable: bool = False,
    ) -> None:
        super().__init__(message or code)
        self.code = code
        self.message = message or code
        self.status = status
        self.retryable = retryable


# ── i18n 文案渲染 ────────────────────────────────────────────────
# IM 系统提示（非 RTC 事件）的本地目录；RTC 事件一律走 gateway.i18n.render。
_IM_CATALOG: dict[str, dict[str, str]] = {
    "BIND_CODE_ISSUED": {
        "zh": "绑定码：{code}（10 分钟内有效）",
        "en": "Binding code: {code} (valid for 10 minutes)",
    },
    "BIND_SUCCESS": {
        "zh": "绑定成功",
        "en": "Binding successful",
    },
    "BIND_CODE_INVALID": {
        "zh": "绑定码无效或已过期，请重新获取",
        "en": "Binding code is invalid or expired; please request a new one",
    },
    "BIND_RATE_LIMITED": {
        "zh": "绑定尝试过于频繁，请稍后再试",
        "en": "Too many binding attempts; please try again later",
    },
    "BIND_REQUIRED": {
        "zh": "请先在网关绑定此 IM 账号",
        "en": "Please bind this IM account in the gateway first",
    },
}


def render_im(code: str, *, locale: str = i18n.DEFAULT_LOCALE, **params: Any) -> str:
    lang = "en" if str(locale).lower().startswith("en") else "zh"
    template = _IM_CATALOG.get(code, {}).get(lang) or _IM_CATALOG.get(code, {}).get("zh")
    if template is None:
        return i18n.render(code, params, locale=lang)
    return template.format(**{k: str(v) for k, v in params.items()})


def render_outbound(
    text: str | EventMessage | Mapping[str, Any],
    *,
    locale: str = i18n.DEFAULT_LOCALE,
) -> str:
    """把出站载荷渲染成最终用户文案。

    - EventMessage / 结构化 {'code','params'} -> gateway.i18n.render(code, params)；
    - 纯字符串视为网关已渲染文案（绝不接受 RTC 成品句子直传，防御性识别 JSON 事件）。
    """
    lang = "en" if str(locale).lower().startswith("en") else "zh"
    if isinstance(text, EventMessage):
        return i18n.render(text.code, text.params, locale=text.locale or lang)
    if isinstance(text, Mapping):
        return i18n.render(str(text.get("code") or "RTC_ERROR"), text.get("params"), locale=lang)
    raw = str(text or "")
    if raw.lstrip().startswith("{"):
        try:
            parsed = json.loads(raw)
        except ValueError:
            return raw
        if isinstance(parsed, dict) and isinstance(parsed.get("code"), str):
            return i18n.render(parsed["code"], parsed.get("params"), locale=parsed.get("locale", lang))
    return raw


def find_subcommand(text: str, names: tuple[str, ...]) -> str | None:
    """从短命令中解析 6 位绑定码；严格整条匹配，绝不扫描普通文本数字子串。"""
    stripped = (text or "").strip()
    for name in names:
        match = re.fullmatch(rf"{re.escape(name)}\s+(\d{{6}})", stripped, flags=re.IGNORECASE)
        if match:
            return match.group(1)
    return None


# ── #140：绑定码严格解析 + 频控 ──────────────────────────────────
BIND_CODE_RE = re.compile(r"^\d{6}$")
BIND_COMMAND_RE = re.compile(r"^(?:/bind|绑定)\s+(\d{6})$", re.IGNORECASE)
BIND_FIELDS = ("bindCode", "bind_code", "code")
BIND_COMMANDS = ("/bind", "绑定")


def extract_bind_code(
    text: str | None = None,
    *,
    payload: Mapping[str, Any] | None = None,
) -> str | None:
    """只接受显式绑定意图：整条 6 位码、/bind 123456、'绑定 123456' 或显式字段。"""
    if payload is not None:
        for key in BIND_FIELDS:
            value = payload.get(key)
            if isinstance(value, str) and BIND_CODE_RE.fullmatch(value.strip()):
                return value.strip()
        command = payload.get("command") or payload.get("cmd")
        if isinstance(command, str):
            code = find_subcommand(command, BIND_COMMANDS)
            if code:
                return code
    stripped = (text or "").strip()
    if BIND_CODE_RE.fullmatch(stripped):
        return stripped
    match = BIND_COMMAND_RE.fullmatch(stripped)
    return match.group(1) if match else None


class BindRateLimiter:
    """进程内滑窗频控：按 channel+bind_key 统计失败次数，超限锁定。"""

    def __init__(
        self,
        *,
        max_failures: int = 5,
        window_seconds: float = 300.0,
        lock_seconds: float = 600.0,
        max_keys: int = 10_000,
        clock: Callable[[], float] | None = None,
    ) -> None:
        self.max_failures = max_failures
        self.window_seconds = window_seconds
        self.lock_seconds = lock_seconds
        self.max_keys = max_keys
        self.clock = clock or time.time
        # OrderedDict 按最近活动排序，供全局过期清扫与容量淘汰从最旧条目开始（#345）
        self._failures: OrderedDict[str, list[float]] = OrderedDict()
        self._locked_until: OrderedDict[str, float] = OrderedDict()

    def check(self, key: str, *, now: float | None = None) -> None:
        ts = self.clock() if now is None else now
        self._sweep(ts)
        locked = self._locked_until.get(key, 0.0)
        if locked > ts:
            raise ImAdapterError("BIND_RATE_LIMITED", "binding attempts locked", retryable=False)
        if locked and locked <= ts:
            self._locked_until.pop(key, None)
            self._failures.pop(key, None)
        recent = self._prune(key, ts)
        if len(recent) >= self.max_failures:
            self._locked_until[key] = ts + self.lock_seconds
            self._locked_until.move_to_end(key)
            self._failures.pop(key, None)
            self._enforce_capacity()
            raise ImAdapterError("BIND_RATE_LIMITED", "too many binding failures", retryable=False)

    def record_failure(self, key: str, *, now: float | None = None) -> None:
        ts = self.clock() if now is None else now
        self.check(key, now=ts)
        self._failures.setdefault(key, []).append(ts)
        self._failures.move_to_end(key)
        self._enforce_capacity()

    def reset(self, key: str) -> None:
        self._failures.pop(key, None)
        self._locked_until.pop(key, None)

    def _prune(self, key: str, ts: float) -> list[float]:
        cutoff = ts - self.window_seconds
        recent = [t for t in self._failures.get(key, []) if t >= cutoff]
        if recent:
            self._failures[key] = recent
        else:
            self._failures.pop(key, None)
        return recent

    def _sweep(self, ts: float) -> None:
        """回收所有已过期条目，不只清理本次访问的 key。"""
        cutoff = ts - self.window_seconds
        while self._failures:
            recent = next(iter(self._failures.values()))
            if recent[-1] >= cutoff:
                break
            self._failures.popitem(last=False)
        while self._locked_until:
            until = next(iter(self._locked_until.values()))
            if until > ts:
                break
            self._locked_until.popitem(last=False)

    def _enforce_capacity(self) -> None:
        while len(self._failures) + len(self._locked_until) > self.max_keys:
            failure_key = next(iter(self._failures), None)
            locked_key = next(iter(self._locked_until), None)
            if failure_key is None:
                self._locked_until.popitem(last=False)
            elif locked_key is None:
                self._failures.popitem(last=False)
            elif self._failures[failure_key][-1] <= self._locked_until[locked_key] - self.lock_seconds:
                self._failures.popitem(last=False)
            else:
                self._locked_until.popitem(last=False)


@dataclass(frozen=True)
class _CodeEntry:
    uid: str
    channel: str
    expires_at: float


class BindCodeStore:
    """6 位一次性绑定码；TTL 10 分钟，严格命令消费 + 失败频控。"""

    def __init__(
        self,
        *,
        ttl_seconds: float = 600.0,
        clock: Callable[[], float] | None = None,
        rate_limiter: BindRateLimiter | None = None,
    ) -> None:
        self.ttl_seconds = ttl_seconds
        self.clock = clock or time.time
        self.rate_limiter = rate_limiter or BindRateLimiter(clock=self.clock)
        self._codes: dict[str, _CodeEntry] = {}

    def issue(self, uid: str, *, channel: str = "*", now: float | None = None) -> str:
        ts = self.clock() if now is None else now
        self._prune(ts)
        for _ in range(64):
            code = f"{secrets.randbelow(1_000_000):06d}"
            if code not in self._codes:
                self._codes[code] = _CodeEntry(uid=uid, channel=channel, expires_at=ts + self.ttl_seconds)
                return code
        raise ImAdapterError("BIND_CODE_UNAVAILABLE", "cannot allocate binding code")

    def pending(self, uid: str) -> list[str]:
        return sorted(code for code, e in self._codes.items() if e.uid == uid)

    def revoke(self, uid: str) -> None:
        for code in [c for c, e in self._codes.items() if e.uid == uid]:
            self._codes.pop(code, None)

    def consume(
        self,
        channel: str,
        bind_key: str,
        *,
        text: str | None = None,
        payload: Mapping[str, Any] | None = None,
        code: str | None = None,
        now: float | None = None,
    ) -> str:
        """消费绑定码并返回 uid；无显式绑定意图返回空串；非法码记失败并频控。"""
        extracted = extract_bind_code(payload=payload) if payload is not None else None
        if extracted is None:
            extracted = extract_bind_code(code if code is not None else text)
        if extracted is None:
            return ""
        ts = self.clock() if now is None else now
        self._prune(ts)
        rate_key = f"{channel}:{bind_key}"
        self.rate_limiter.check(rate_key, now=ts)
        entry = self._codes.get(extracted)
        if entry is None or entry.expires_at <= ts or entry.channel not in ("*", channel):
            self._codes.pop(extracted, None)
            self.rate_limiter.record_failure(rate_key, now=ts)
            raise ImAdapterError("BIND_CODE_INVALID", "binding code invalid or expired")
        self._codes.pop(extracted, None)
        self.rate_limiter.reset(rate_key)
        return entry.uid

    def _prune(self, ts: float) -> None:
        for code in [c for c, e in self._codes.items() if e.expires_at <= ts]:
            self._codes.pop(code, None)


# ── 绑定与会话凭据（#127） ───────────────────────────────────────
@dataclass
class BindingRecord:
    channel: str
    bind_key: str
    uid: str
    context_token: str = ""
    last_msg_ts: int | None = None
    bound_ts: int = 0
    state: str = "active"
    extra: dict[str, Any] = field(default_factory=dict)

    def clear_session_credentials(self) -> None:
        """#127：清空旧会话凭据，避免跨账号上下文串用。"""
        self.context_token = ""
        self.last_msg_ts = None


class BindingStore:
    """通道侧绑定状态；bind() 对任何重绑都强制清空旧 context_token。"""

    def __init__(self, clock: Callable[[], float] | None = None) -> None:
        self.clock = clock or time.time
        self._by_ext: dict[tuple[str, str], BindingRecord] = {}
        self._by_uid: dict[tuple[str, str], BindingRecord] = {}

    def get(self, channel: str, bind_key: str) -> BindingRecord | None:
        return self._by_ext.get((channel, bind_key))

    def get_by_uid(self, channel: str, uid: str) -> BindingRecord | None:
        return self._by_uid.get((channel, uid))

    def bind(
        self,
        channel: str,
        bind_key: str,
        uid: str,
        *,
        context_token: str = "",
        extra: Mapping[str, Any] | None = None,
        state: str = "active",
    ) -> BindingRecord:
        # #127：同一 uid 在同一通道重绑（过期重扫 / 换外部账号）时清空旧锚与时间戳。
        old_uid = self._by_uid.pop((channel, uid), None)
        if old_uid is not None:
            old_uid.clear_session_credentials()
            if self._by_ext.get((channel, old_uid.bind_key)) is old_uid:
                self._by_ext.pop((channel, old_uid.bind_key), None)
        # 同一外部身份被改绑到别的用户时同样清空旧凭据。
        old_ext = self._by_ext.pop((channel, bind_key), None)
        if old_ext is not None:
            old_ext.clear_session_credentials()
            if self._by_uid.get((channel, old_ext.uid)) is old_ext:
                self._by_uid.pop((channel, old_ext.uid), None)
        now_ms = int(self.clock() * 1000)
        record = BindingRecord(
            channel=channel,
            bind_key=bind_key,
            uid=uid,
            context_token=context_token or "",
            last_msg_ts=now_ms if context_token else None,
            bound_ts=now_ms,
            state=state,
            extra=dict(extra or {}),
        )
        self._by_ext[(channel, bind_key)] = record
        self._by_uid[(channel, uid)] = record
        return record

    def refresh_context(self, channel: str, bind_key: str, context_token: str) -> None:
        record = self.get(channel, bind_key)
        if record is None or not context_token or record.state != "active":
            return
        record.context_token = context_token
        record.last_msg_ts = int(self.clock() * 1000)

    def update_extra(self, channel: str, bind_key: str, extra: Mapping[str, Any]) -> None:
        record = self.get(channel, bind_key)
        if record is not None and extra:
            record.extra.update(extra)

    def clear_session_credentials(self, channel: str, uid: str) -> None:
        record = self.get_by_uid(channel, uid)
        if record is not None:
            record.clear_session_credentials()

    def mark_expired(self, channel: str, uid: str) -> None:
        record = self.get_by_uid(channel, uid)
        if record is not None:
            record.state = "expired"
            record.clear_session_credentials()

    def unbind(self, channel: str, uid: str) -> bool:
        record = self._by_uid.pop((channel, uid), None)
        if record is None:
            return False
        record.clear_session_credentials()
        if self._by_ext.get((channel, record.bind_key)) is record:
            self._by_ext.pop((channel, record.bind_key), None)
        return True

    def status(self, channel: str, uid: str) -> dict[str, Any]:
        record = self.get_by_uid(channel, uid)
        if record is None:
            return {"bound": False, "state": "unbound"}
        return {
            "bound": record.state == "active",
            "state": record.state,
            "bindKey": record.bind_key,
            "lastMsgTs": record.last_msg_ts,
            "hasContextToken": bool(record.context_token),
        }


# ── 适配器基类 ──────────────────────────────────────────────────
class ImChannelAdapter(ABC):
    """五通道统一接口：验签/令牌、入站解析、分段出站、绑定码、长轮询/回调。"""

    channel: str = ""
    chunk_limit: int = 4000
    ack_state: DeliveryState = DeliveryState.SENT  # 平台显式确认送达时子类改为 DELIVERED

    def __init__(
        self,
        *,
        urlopen: Callable[..., Any] | None = None,
        locale: str = i18n.DEFAULT_LOCALE,
        bindings: BindingStore | None = None,
        codes: BindCodeStore | None = None,
        rate_limiter: BindRateLimiter | None = None,
        clock: Callable[[], float] | None = None,
        http_timeout: float = 10.0,
        chunk_limit: int | None = None,
        seen_store: Any = None,
    ) -> None:
        self._urlopen = urlopen or urllib.request.urlopen
        if chunk_limit is not None:
            self.chunk_limit = max(1, int(chunk_limit))
        self.locale = locale
        self.clock = clock or time.time
        self.bindings = bindings or BindingStore(clock=self.clock)
        self.codes = codes or BindCodeStore(clock=self.clock, rate_limiter=rate_limiter)
        self.http_timeout = http_timeout
        self._cursor: Any = None
        self._seen: set[str] = set()
        self._seen_order: deque[str] = deque()
        self._seen_store = seen_store
        self._pending: list[dict[str, Any]] = []
        self.last_bind_error: str | None = None

    # ── HTTP 传输（仅标准库；不手动设置 Content-Length） ─────────
    def http_json(
        self,
        url: str,
        *,
        method: str = "POST",
        payload: Mapping[str, Any] | None = None,
        headers: Mapping[str, str] | None = None,
        raw_body: bytes | None = None,
    ) -> tuple[int, dict[str, Any]]:
        data = raw_body
        if data is None and payload is not None:
            data = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        req = urllib.request.Request(
            url,
            data=data,
            method=method,
            headers={"Accept": "application/json", **(headers or {})},
        )
        try:
            with self._urlopen(req, timeout=self.http_timeout) as resp:
                status = int(getattr(resp, "status", 200))
                text = resp.read().decode("utf-8", errors="replace")
        except urllib.error.HTTPError as exc:
            text = exc.read().decode("utf-8", errors="replace")
            status = exc.code
        except (urllib.error.URLError, TimeoutError, OSError) as exc:
            raise ImAdapterError("NETWORK_ERROR", str(exc), retryable=True) from exc
        try:
            parsed = json.loads(text) if text else {}
        except ValueError as exc:
            raise ImAdapterError("INVALID_RESPONSE", "platform response is not JSON", status=status, retryable=True) from exc
        if not isinstance(parsed, dict):
            raise ImAdapterError("INVALID_RESPONSE", "platform response must be an object", status=status, retryable=True)
        return status, parsed

    @staticmethod
    def classify_http_error(status: int, payload: Mapping[str, Any] | None = None) -> ImAdapterError:
        body = payload or {}
        detail = str(body.get("message") or body.get("errmsg") or body.get("description") or "")
        if status in (401, 403):
            return ImAdapterError("AUTH_FAILED", detail, status=status)
        if status == 429:
            return ImAdapterError("RATE_LIMITED", detail, status=status, retryable=True)
        if status in (400, 404):
            return ImAdapterError("INVALID_TARGET", detail, status=status)
        if status >= 500:
            return ImAdapterError("REMOTE_ERROR", detail, status=status, retryable=True)
        return ImAdapterError("IM_HTTP_ERROR", detail, status=status)

    @staticmethod
    def split_text(text: str, limit: int) -> list[str]:
        """分段：优先在换行/空格处切分，不丢字符。"""
        if not text:
            return [""]
        limit = max(1, limit)
        chunks: list[str] = []
        rest = text
        while len(rest) > limit:
            piece = rest[:limit]
            break_at = max(piece.rfind("\n"), piece.rfind(" "))
            if break_at >= max(1, limit // 2):
                piece, rest = rest[:break_at], rest[break_at:]
            else:
                piece, rest = rest[:limit], rest[limit:]
            chunks.append(piece)
        if rest:
            chunks.append(rest)
        return chunks

    def send_text(
        self,
        uid: str,
        text: str | EventMessage | Mapping[str, Any],
        *,
        locale: str | None = None,
    ) -> DeliveryReceipt:
        """出站统一入口：i18n 渲染 -> 分段 -> 三态回执。"""
        rendered = render_outbound(text, locale=locale or self.locale)
        binding = self.bindings.get_by_uid(self.channel, uid)
        if binding is None or binding.state != "active":
            return DeliveryReceipt(
                channel=self.channel, uid=uid, state=DeliveryState.UNDELIVERED,
                code="NOT_BOUND", chunks=0, error="no active binding", ts=int(self.clock() * 1000),
            )
        if not rendered:
            return DeliveryReceipt(
                channel=self.channel, uid=uid, state=DeliveryState.SENT,
                code="EMPTY", chunks=0, ts=int(self.clock() * 1000),
            )
        chunks = self.split_text(rendered, self.chunk_limit)
        acks: list[ChunkAck] = []
        for chunk in chunks:
            try:
                acks.append(self._send_chunk(binding, chunk))
            except ImAdapterError as exc:
                self._on_send_error(binding, exc)
                acks.append(ChunkAck(DeliveryState.UNDELIVERED, code=exc.code, error=exc.message))
        return self._aggregate(uid, acks)

    def _aggregate(self, uid: str, acks: list[ChunkAck]) -> DeliveryReceipt:
        failed = next((a for a in acks if a.state is DeliveryState.UNDELIVERED), None)
        if failed is not None:
            state, code, error = DeliveryState.UNDELIVERED, failed.code, failed.error
        elif acks and all(a.state is DeliveryState.DELIVERED for a in acks):
            state, code, error = DeliveryState.DELIVERED, "OK", ""
        else:
            state, code, error = DeliveryState.SENT, "OK", ""
        msg_id = next((a.msg_id for a in reversed(acks) if a.msg_id), None)
        return DeliveryReceipt(
            channel=self.channel, uid=uid, state=state, code=code,
            msg_id=msg_id, chunks=len(acks), error=error, ts=int(self.clock() * 1000),
        )

    def _on_send_error(self, binding: BindingRecord, exc: ImAdapterError) -> None:
        """通道凭据失效钩子（如微信 -14 / ret=-2）。"""

    @abstractmethod
    def _send_chunk(self, binding: BindingRecord, text: str) -> ChunkAck:
        """发送单个分段；返回 ChunkAck 或抛 ImAdapterError。"""

    # ── 入站校验与解析 ──────────────────────────────────────────
    @abstractmethod
    def verify_inbound(
        self,
        payload: Mapping[str, Any],
        headers: Mapping[str, str],
        raw_body: bytes | None = None,
    ) -> None:
        """校验签名/令牌；失败抛 ImAdapterError('UNAUTHORIZED')。"""

    @abstractmethod
    def _extract_inbound(
        self,
        payload: Mapping[str, Any],
    ) -> dict[str, Any] | None:
        """返回 {bind_key, text, msg_id, ts, context_token, extra}；非文本/忽略项返回 None。"""

    def parse_inbound(
        self,
        payload: Mapping[str, Any],
        headers: Mapping[str, str] | None = None,
        raw_body: bytes | None = None,
    ) -> InboundMessage | None:
        hdrs = headers or {}
        self.verify_inbound(payload, hdrs, raw_body)
        extracted = self._extract_inbound(payload)
        if extracted is None:
            return None
        bind_key = str(extracted.get("bind_key") or "").strip()
        text = str(extracted.get("text") or "")
        msg_id = str(extracted.get("msg_id") or "")
        ts = int(extracted.get("ts") or int(self.clock() * 1000))
        context_token = str(extracted.get("context_token") or "")
        extra = dict(extracted.get("extra") or {})
        if not bind_key:
            return None

        # #140：只从显式命令/字段消费绑定码；普通文本绝不触发。
        if extract_bind_code(text, payload=payload) is not None:
            try:
                uid = self.codes.consume(self.channel, bind_key, text=text, payload=payload)
            except ImAdapterError as exc:
                self.last_bind_error = exc.code
                return None  # 拒绝并静默记失败，不进用户会话、不毒丸整批
            if uid:
                # #127：重绑清空旧 last_context_token / last_msg_ts，只保留新入站带来的凭据。
                record = self.bindings.bind(
                    self.channel, bind_key, uid, context_token=context_token, extra=extra
                )
                return InboundMessage(
                    channel=self.channel, uid=uid, bind_key=bind_key, text=text,
                    msg_id=msg_id, ts=ts, raw=dict(payload), context_token=record.context_token,
                )

        binding = self.bindings.get(self.channel, bind_key)
        if binding is None or binding.state != "active":
            return None  # 越权/未绑定消息不进入任何会话
        if context_token:
            self.bindings.refresh_context(self.channel, bind_key, context_token)
        if extra:
            self.bindings.update_extra(self.channel, bind_key, extra)
        return InboundMessage(
            channel=self.channel, uid=binding.uid, bind_key=bind_key, text=text,
            msg_id=msg_id, ts=ts, raw=dict(payload), context_token=context_token or binding.context_token,
        )

    # ── 统一长轮询 / 回调接口 + #121/#145 游标语义 ──────────────
    def push_callback(
        self,
        payload: Mapping[str, Any],
        *,
        headers: Mapping[str, str] | None = None,
        raw_body: bytes | None = None,
    ) -> None:
        """回调通道入口：先验签再入队，由 drain_inbound 保证处理后确认。"""
        self.verify_inbound(payload, headers or {}, raw_body)
        self._pending.append({"payload": dict(payload), "headers": dict(headers or {}), "raw_body": raw_body})

    def fetch_batch(self) -> tuple[list[dict[str, Any]], Any]:
        """返回 (本批原始项, 新游标)；回调通道使用待处理队列，长轮询子类覆盖。"""
        return list(self._pending), len(self._pending)

    def commit_cursor(self, cursor: Any) -> None:
        """仅在整批处理成功后被调用；回调通道此时才出队。"""
        if cursor:
            del self._pending[: int(cursor)]
        self._cursor = (self._cursor or 0) + int(cursor or 0)

    def _message_key(self, raw: Mapping[str, Any]) -> str:
        value = raw.get("payload") if "payload" in raw else raw
        if isinstance(value, Mapping):
            for key in ("message_id", "msg_id", "update_id", "id", "event_id"):
                if value.get(key) is not None:
                    return f"{key}:{value[key]}"
        return ""

    # ── 入站去重（#158：内存集合有硬上限，持久化 store 可选） ────
    def _seen_has(self, key: str) -> bool:
        if self._seen_store is not None and self._seen_store.contains(key):
            return True
        return key in self._seen

    def _seen_remember(self, keys: list[str]) -> None:
        valid = [key for key in keys if key]
        if not valid:
            return
        for key in valid:
            self._seen.add(key)
            self._seen_order.append(key)
        while len(self._seen_order) > SEEN_MEM_LIMIT:
            self._seen.discard(self._seen_order.popleft())
        if self._seen_store is not None:
            add_many = getattr(self._seen_store, "add_many", None)
            if callable(add_many):
                add_many(valid)
            else:
                for key in valid:
                    self._seen_store.add(key)

    def drain_inbound(
        self,
        on_message: Callable[[InboundMessage], Any],
        *,
        max_batches: int = 1,
    ) -> int:
        """#121/#145：逐条处理，全部成功后才推进游标/offset；异常不推进、不入 seen。"""
        handled = 0
        for _ in range(max(1, max_batches)):
            batch, cursor = self.fetch_batch()
            if not batch:
                continue
            pending_seen: list[str] = []
            for raw in batch:
                key = self._message_key(raw) if isinstance(raw, Mapping) else ""
                if key and self._seen_has(key):
                    continue
                payload = raw.get("payload") if isinstance(raw, Mapping) and "payload" in raw else raw
                headers = raw.get("headers") if isinstance(raw, Mapping) and "headers" in raw else {}
                raw_body = raw.get("raw_body") if isinstance(raw, Mapping) else None
                inbound = self.parse_inbound(payload, headers=headers, raw_body=raw_body)
                if inbound is not None and inbound.uid:
                    on_message(inbound)
                    handled += 1
                if key:
                    pending_seen.append(key)
            # 只有循环完整结束才标记 seen 并推进游标
            self._seen_remember(pending_seen)
            self.commit_cursor(cursor)
        return handled


def safe_equals(left: str | None, right: str | None) -> bool:
    return secrets.compare_digest(str(left or ""), str(right or "")) and bool(right)


def header_value(headers: Mapping[str, str], name: str) -> str:
    """大小写不敏感读取 HTTP 头。"""
    target = name.lower()
    for key, value in headers.items():
        if str(key).lower() == target:
            return str(value or "")
    return ""
