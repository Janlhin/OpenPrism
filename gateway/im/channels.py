"""五个 IM 通道适配器：微信 iLink / QQ / Telegram / Discord / WhatsApp。

仅依赖 Python 3.11+ 标准库（urllib.request / json / hmac / hashlib / datetime / secrets）。
所有网络访问通过可注入的 urlopen 完成，测试零真实网络；出站文案一律经 i18n 渲染。
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import re
import secrets
import uuid
from datetime import datetime, timezone
from typing import Any, Mapping

from .base import (
    BindingRecord,
    ChunkAck,
    DeliveryState,
    ImAdapterError,
    ImChannelAdapter,
    header_value,
    safe_equals,
)

# ── 共用工具 ──────────────────────────────────────────────────
def _hmac_sha256_hex(secret: str, data: bytes) -> str:
    return hmac.new(secret.encode("utf-8"), data, hashlib.sha256).hexdigest()


def _raw_bytes(payload: Mapping[str, Any], raw_body: bytes | None) -> bytes:
    if raw_body is not None:
        return raw_body
    return json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")


def _iso_to_ms(value: Any) -> int:
    if value is None or value == "":
        return 0
    if isinstance(value, (int, float)):
        num = float(value)
        return int(num * 1000) if num < 10**11 else int(num)
    try:
        text = str(value).replace("Z", "+00:00")
        dt = datetime.fromisoformat(text)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return int(dt.timestamp() * 1000)
    except ValueError:
        return 0


# ── Discord Ed25519（RFC 8032 纯标准库验签） ───────────────────
_P = 2**255 - 19
_D = (-121665 * pow(121666, _P - 2, _P)) % _P
_L = 2**252 + 27742317777372353535851937790883648493
_I = pow(2, (_P - 1) // 4, _P)


def _ed_add(p1: tuple[int, int, int, int], p2: tuple[int, int, int, int]) -> tuple[int, int, int, int]:
    """扩展 Edwards 坐标加法（a=-1，complete formulas）。"""
    x1, y1, z1, t1 = p1
    x2, y2, z2, t2 = p2
    a = ((y1 - x1) * (y2 - x2)) % _P
    b = ((y1 + x1) * (y2 + x2)) % _P
    c = (2 * _D * t1 * t2) % _P
    d = (2 * z1 * z2) % _P
    e, f, g, h = (b - a) % _P, (d - c) % _P, (d + c) % _P, (b + a) % _P
    return ((e * f) % _P, (g * h) % _P, (f * g) % _P, (e * h) % _P)


def _ed_mul(point: tuple[int, int, int, int], scalar: int) -> tuple[int, int, int, int]:
    acc = (0, 1, 1, 0)
    base = point
    while scalar > 0:
        if scalar & 1:
            acc = _ed_add(acc, base)
        base = _ed_add(base, base)
        scalar >>= 1
    return acc


def _ed_recover_x(y: int, sign: int) -> int | None:
    if y >= _P:
        return None
    yy = (y * y) % _P
    u = (yy - 1) % _P
    v = (_D * yy + 1) % _P
    x_sq = (u * pow(v, _P - 2, _P)) % _P
    x = pow(x_sq, (_P + 3) // 8, _P)
    if (x * x - x_sq) % _P != 0:
        x = (x * _I) % _P
        if (x * x - x_sq) % _P != 0:
            return None
    if x == 0 and sign == 1:
        return None
    if (x & 1) != sign:
        x = (-x) % _P
    return x


def _ed_decode(data: bytes) -> tuple[int, int, int, int] | None:
    if len(data) != 32:
        return None
    raw = int.from_bytes(data, "little")
    sign = raw >> 255
    y = raw & ((1 << 255) - 1)
    x = _ed_recover_x(y, sign)
    if x is None:
        return None
    return (x, y, 1, (x * y) % _P)


_BY = (4 * pow(5, _P - 2, _P)) % _P
_BX = _ed_recover_x(_BY, 0)
assert _BX is not None
_ED_BASE = (_BX, _BY, 1, (_BX * _BY) % _P)


def ed25519_verify(public_key_hex: str, signature_hex: str, message: bytes) -> bool:
    """RFC 8032 Ed25519 验签；仅用 hashlib.sha512 与整数运算。"""
    try:
        pk = bytes.fromhex(public_key_hex.strip())
        sig = bytes.fromhex(signature_hex.strip())
    except ValueError:
        return False
    if len(pk) != 32 or len(sig) != 64:
        return False
    a = _ed_decode(pk)
    r = _ed_decode(sig[:32])
    s = int.from_bytes(sig[32:], "little")
    if a is None or r is None or s >= _L:
        return False
    k = int.from_bytes(hashlib.sha512(sig[:32] + pk + message).digest(), "little") % _L
    lhs = _ed_add(r, _ed_mul(a, k))
    rhs = _ed_mul(_ED_BASE, s)
    # 射影坐标下按 X/Z、Y/Z 比较（避免归一化求逆）
    return (lhs[0] * rhs[2] - rhs[0] * lhs[2]) % _P == 0 and (lhs[1] * rhs[2] - rhs[1] * lhs[2]) % _P == 0


# ── 1. 微信 iLink（长轮询 + REST 出站） ──────────────────────────
class WeChatILinkAdapter(ImChannelAdapter):
    """iLink Bot API：getupdates 长轮询 / sendmessage 出站 / errcode -14 过期 / ret=-2 上下文失效。"""

    channel = "wechat"
    chunk_limit = 2000
    ack_state = DeliveryState.DELIVERED  # sendmessage 成功返回 message_id 即已投递到对话（Q5 实证）

    def __init__(
        self,
        *,
        bot_token: str = "",
        base_url: str = "https://ilinkai.weixin.qq.com",
        bot_id: str = "",
        expected_user_id: str = "",
        signature_secret: str = "",
        **kwargs: Any,
    ) -> None:
        super().__init__(**kwargs)
        self.bot_token = bot_token
        self.base_url = base_url.rstrip("/")
        self.bot_id = bot_id
        self.expected_user_id = expected_user_id
        self.signature_secret = signature_secret
        self.get_updates_buf = ""

    def _auth_headers(self) -> dict[str, str]:
        uin = base64.b64encode(str(secrets.randbelow(2**32)).encode("ascii")).decode("ascii")
        return {
            "Authorization": f"Bearer {self.bot_token}",
            "AuthorizationType": "ilink_bot_token",
            "X-WECHAT-UIN": uin,
            "iLink-App-ClientVersion": "1",
            "Content-Type": "application/json",
        }

    def verify_inbound(
        self,
        payload: Mapping[str, Any],
        headers: Mapping[str, str],
        raw_body: bytes | None = None,
    ) -> None:
        if self.signature_secret:
            sig = header_value(headers, "X-ILink-Signature") or header_value(headers, "X-Signature")
            expected = "sha256=" + _hmac_sha256_hex(self.signature_secret, _raw_bytes(payload, raw_body))
            if not safe_equals(sig, expected):
                raise ImAdapterError("UNAUTHORIZED", "invalid iLink signature")
        if raw_body is not None and self.bot_token:
            auth = header_value(headers, "Authorization")
            if not safe_equals(auth, f"Bearer {self.bot_token}"):
                raise ImAdapterError("UNAUTHORIZED", "invalid iLink bot token")

    def _check_business_error(self, status: int, body: Mapping[str, Any]) -> None:
        errcode = int(body.get("errcode") or 0)
        ret = int(body.get("ret") or 0)
        if errcode == -14 or ret == -14:
            raise ImAdapterError("ILINK_TOKEN_EXPIRED", "bot token expired", status=status)
        if ret == -2 or errcode == -2:
            raise ImAdapterError("ILINK_CONTEXT_STALE", "context token stale", status=status)
        if status >= 400 or (ret != 0 and errcode != 0):
            raise ImAdapterError(
                str(body.get("errmsg") or f"ILINK_HTTP_{status}"),
                str(body.get("errmsg") or "iLink request failed"),
                status=status,
                retryable=status >= 500,
            )

    def _extract_inbound(self, payload: Mapping[str, Any]) -> dict[str, Any] | None:
        if int(payload.get("message_type") or 0) == 2:  # bot 自身消息
            return None
        from_user = str(payload.get("from_user_id") or "").strip()
        if not from_user:
            return None
        if self.expected_user_id and from_user != self.expected_user_id:
            return None  # AC5：非绑定微信用户忽略
        text = ""
        for item in payload.get("item_list") or []:
            if not isinstance(item, Mapping):
                continue
            if int(item.get("type") or 0) == 1:
                text = str((item.get("text_item") or {}).get("text") or "")
                break
            if int(item.get("type") or 0) == 3:  # 语音自带转写
                text = str((item.get("voice_item") or {}).get("transcript_text") or "")
                break
        if not text.strip():
            return None
        create_ms = payload.get("create_time_ms")
        ts = int(create_ms) if create_ms else int(payload.get("create_time") or 0) * 1000
        return {
            "bind_key": from_user,
            "text": text,
            "msg_id": str(payload.get("message_id") or payload.get("msg_id") or ""),
            "ts": ts,
            "context_token": str(payload.get("context_token") or ""),
            "extra": {"ilink_bot_id": self.bot_id} if self.bot_id else {},
        }

    def fetch_batch(self) -> tuple[list[dict[str, Any]], Any]:
        with self._state_lock:
            if self._pending:
                return super().fetch_batch()
            buf = self.get_updates_buf
        status, body = self.http_json(
            f"{self.base_url}/ilink/bot/getupdates",
            payload={"get_updates_buf": buf},
            headers=self._auth_headers(),
        )
        self._check_business_error(status, body)
        msgs = [m for m in (body.get("msgs") or []) if isinstance(m, Mapping)]
        cursor = str(body.get("next_cursor") or body.get("get_updates_buf") or buf)
        return msgs, cursor

    def commit_cursor(self, cursor: Any) -> None:
        with self._state_lock:
            if isinstance(cursor, int):
                super().commit_cursor(cursor)
            else:
                self.get_updates_buf = str(cursor)
                self._cursor = cursor

    def _send_chunk(self, binding: BindingRecord, text: str) -> ChunkAck:
        body = {
            "to_user_id": binding.bind_key,
            "from_user_id": "",
            "context_token": binding.context_token,
            "message_type": 2,
            "message_state": 2,
            "client_id": f"op-gw-{uuid.uuid4().hex[:16]}",
            "item_list": [{"type": 1, "text_item": {"text": text}}],
            "base_info": {"channel_version": "1.0.0"},
        }
        status, resp = self.http_json(
            f"{self.base_url}/ilink/bot/sendmessage",
            payload=body,
            headers=self._auth_headers(),
        )
        self._check_business_error(status, resp)
        return ChunkAck(DeliveryState.DELIVERED, msg_id=str(resp.get("message_id") or "") or None)

    def _on_send_error(self, binding: BindingRecord, exc: ImAdapterError) -> None:
        if exc.code == "ILINK_TOKEN_EXPIRED":
            self.bindings.mark_expired(self.channel, binding.uid)
        elif exc.code == "ILINK_CONTEXT_STALE":
            self.bindings.clear_session_credentials(self.channel, binding.uid)


# ── 2. QQ 官方机器人（Webhook 回调 + REST 出站） ──────────────────
_MENTION_RE = re.compile(r"<@!?\d+>")


class QQAdapter(ImChannelAdapter):
    channel = "qq"
    chunk_limit = 2000
    ack_state = DeliveryState.SENT

    def __init__(
        self,
        *,
        app_id: str = "",
        app_secret: str = "",
        access_token: str = "",
        signature_secret: str = "",
        api_base: str = "https://api.sgroup.qq.com",
        **kwargs: Any,
    ) -> None:
        super().__init__(**kwargs)
        self.app_id = app_id
        self.app_secret = app_secret
        self.access_token = access_token
        self.signature_secret = signature_secret
        self.api_base = api_base.rstrip("/")
        self._msg_seq = 0

    def _bot_auth(self) -> str:
        if self.access_token:
            return f"Bearer {self.access_token}"
        return f"Bot {self.app_id}.{self.app_secret}"

    def verify_inbound(
        self,
        payload: Mapping[str, Any],
        headers: Mapping[str, str],
        raw_body: bytes | None = None,
    ) -> None:
        data = _raw_bytes(payload, raw_body)
        if self.signature_secret:
            sig = header_value(headers, "X-Signature") or header_value(headers, "X-QQ-Signature")
            expected = _hmac_sha256_hex(self.signature_secret, data)
            if not safe_equals(sig.removeprefix("sha256="), expected):
                raise ImAdapterError("UNAUTHORIZED", "invalid QQ signature")
            return
        expected_token = self.access_token or (f"{self.app_id}.{self.app_secret}" if self.app_secret else "")
        if not expected_token:
            raise ImAdapterError("UNAUTHORIZED", "QQ webhook has no verification secret")
        supplied = header_value(headers, "X-Token") or header_value(headers, "Authorization").removeprefix("Bot ")
        if not safe_equals(supplied, expected_token):
            raise ImAdapterError("UNAUTHORIZED", "invalid QQ webhook token")

    def _extract_inbound(self, payload: Mapping[str, Any]) -> dict[str, Any] | None:
        event = payload.get("t") or ""
        if event not in ("AT_MESSAGE_CREATE", "MESSAGE_CREATE", "DIRECT_MESSAGE_CREATE", "GROUP_AT_MESSAGE_CREATE"):
            return None
        data = payload.get("d")
        if not isinstance(data, Mapping):
            return None
        author = data.get("author") or {}
        if not isinstance(author, Mapping) or author.get("bot"):
            return None
        bind_key = str(author.get("user_openid") or author.get("openid") or author.get("id") or "").strip()
        text = _MENTION_RE.sub("", str(data.get("content") or "")).strip()
        if not bind_key or not text:
            return None
        extra = {k: data[k] for k in ("guild_id", "channel_id", "group_id") if data.get(k)}
        return {
            "bind_key": bind_key,
            "text": text,
            "msg_id": str(data.get("id") or ""),
            "ts": _iso_to_ms(data.get("timestamp")),
            "context_token": "",
            "extra": extra,
        }

    def _send_chunk(self, binding: BindingRecord, text: str) -> ChunkAck:
        group_id = binding.extra.get("group_id")
        if group_id:
            url = f"{self.api_base}/v2/groups/{group_id}/messages"
        else:
            url = f"{self.api_base}/v2/users/{binding.bind_key}/messages"
        with self._state_lock:
            self._msg_seq += 1
            msg_seq = self._msg_seq
        status, body = self.http_json(
            url,
            payload={"content": text, "msg_seq": msg_seq},
            headers={"Authorization": self._bot_auth(), "Content-Type": "application/json"},
        )
        if status >= 400:
            raise self.classify_http_error(status, body)
        return ChunkAck(DeliveryState.SENT, msg_id=str(body.get("id") or "") or None)


# ── 3. Telegram（getUpdates 长轮询 + Webhook 令牌） ───────────────
_TOKEN_RE = re.compile(r"^\d+:[A-Za-z0-9_-]+$")


class TelegramAdapter(ImChannelAdapter):
    channel = "telegram"
    chunk_limit = 4096
    ack_state = DeliveryState.SENT

    def __init__(
        self,
        *,
        token: str = "",
        api_base: str = "https://api.telegram.org",
        webhook_secret: str = "",
        poll_timeout: int = 30,
        **kwargs: Any,
    ) -> None:
        super().__init__(**kwargs)
        self.token = token
        self.api_base = api_base.rstrip("/")
        self.webhook_secret = webhook_secret
        self.poll_timeout = poll_timeout
        self.offset = 0

    def verify_inbound(
        self,
        payload: Mapping[str, Any],
        headers: Mapping[str, str],
        raw_body: bytes | None = None,
    ) -> None:
        if self.webhook_secret:
            supplied = header_value(headers, "X-Telegram-Bot-Api-Secret-Token")
            if not safe_equals(supplied, self.webhook_secret):
                raise ImAdapterError("UNAUTHORIZED", "invalid Telegram webhook secret")
        elif not _TOKEN_RE.match(self.token):
            raise ImAdapterError("UNAUTHORIZED", "invalid Telegram bot token")

    def _extract_inbound(self, payload: Mapping[str, Any]) -> dict[str, Any] | None:
        update = payload.get("update") if isinstance(payload.get("update"), Mapping) else payload
        message = update.get("message") or update.get("edited_message")
        if not isinstance(message, Mapping):
            return None
        text = str(message.get("text") or message.get("caption") or "").strip()
        chat = message.get("chat") or {}
        bind_key = str((chat.get("id") if isinstance(chat, Mapping) else None) or (message.get("from") or {}).get("id") or "")
        if not bind_key or not text:
            return None
        return {
            "bind_key": bind_key,
            "text": text,
            "msg_id": str(update.get("update_id") or message.get("message_id") or ""),
            "ts": int(message.get("date") or 0) * 1000,
            "context_token": "",
            "extra": {"chat_id": str(chat.get("id") or bind_key)} if isinstance(chat, Mapping) else {},
        }

    def fetch_batch(self) -> tuple[list[dict[str, Any]], Any]:
        with self._state_lock:
            if self._pending:
                return super().fetch_batch()
            offset = self.offset
        status, body = self.http_json(
            f"{self.api_base}/bot{self.token}/getUpdates",
            payload={"offset": offset, "timeout": self.poll_timeout, "allowed_updates": ["message"]},
        )
        if status >= 400 or body.get("ok") is False:
            desc = str(body.get("description") or "")
            code = "AUTH_FAILED" if status in (401, 403) else "IM_HTTP_ERROR"
            raise ImAdapterError(code, desc, status=status, retryable=status >= 500)
        updates = [u for u in (body.get("result") or []) if isinstance(u, Mapping)]
        # 仅计算候选游标，绝不在此推进 self.offset
        next_offset = max((int(u.get("update_id") or 0) + 1 for u in updates), default=offset)
        return updates, next_offset

    def commit_cursor(self, cursor: Any) -> None:
        with self._state_lock:
            if isinstance(cursor, int):
                self.offset = max(self.offset, cursor)
                self._cursor = self.offset
            else:
                super().commit_cursor(cursor)

    def _send_chunk(self, binding: BindingRecord, text: str) -> ChunkAck:
        chat_id = binding.extra.get("chat_id") or binding.bind_key
        status, body = self.http_json(
            f"{self.api_base}/bot{self.token}/sendMessage",
            payload={"chat_id": chat_id, "text": text},
        )
        if status >= 400 or body.get("ok") is False:
            desc = str(body.get("description") or "")
            code = "BOT_BLOCKED" if body.get("error_code") == 403 else self.classify_http_error(status, body).code
            raise ImAdapterError(code, desc, status=status)
        result = body.get("result") or {}
        return ChunkAck(DeliveryState.SENT, msg_id=str(result.get("message_id") or "") or None)


# ── 4. Discord（Ed25519 / HMAC 验签 + Interaction / REST 出站） ──
class DiscordAdapter(ImChannelAdapter):
    channel = "discord"
    chunk_limit = 2000
    ack_state = DeliveryState.SENT

    def __init__(
        self,
        *,
        bot_token: str = "",
        public_key: str = "",
        signature_secret: str = "",
        api_base: str = "https://discord.com/api/v10",
        **kwargs: Any,
    ) -> None:
        super().__init__(**kwargs)
        self.bot_token = bot_token
        self.public_key = public_key
        self.signature_secret = signature_secret
        self.api_base = api_base.rstrip("/")

    def verify_inbound(
        self,
        payload: Mapping[str, Any],
        headers: Mapping[str, str],
        raw_body: bytes | None = None,
    ) -> None:
        data = _raw_bytes(payload, raw_body)
        if self.public_key:
            sig = header_value(headers, "X-Signature-Ed25519")
            ts = header_value(headers, "X-Signature-Timestamp")
            if not ed25519_verify(self.public_key, sig, ts.encode("utf-8") + data):
                raise ImAdapterError("UNAUTHORIZED", "invalid Discord Ed25519 signature")
            return
        if self.signature_secret:
            sig = header_value(headers, "X-Discord-Signature")
            expected = _hmac_sha256_hex(self.signature_secret, data)
            if not safe_equals(sig.removeprefix("sha256="), expected):
                raise ImAdapterError("UNAUTHORIZED", "invalid Discord signature")
            return
        raise ImAdapterError("UNAUTHORIZED", "Discord interaction has no verification key")

    def interaction_response(self, payload: Mapping[str, Any]) -> dict[str, Any] | None:
        """PING(type=1) 必须回 PONG；其余交互回调返回 None 由业务处理。"""
        return {"type": 1} if int(payload.get("type") or 0) == 1 else None

    def _extract_inbound(self, payload: Mapping[str, Any]) -> dict[str, Any] | None:
        ptype = int(payload.get("type") or 0)
        if ptype == 1:  # PING
            return None
        author = payload.get("author")
        if not isinstance(author, Mapping):
            member = payload.get("member") or {}
            author = member.get("user") if isinstance(member, Mapping) else None
        if not isinstance(author, Mapping) or author.get("bot") or author.get("id") is None:
            return None
        data = payload.get("data") if ptype == 2 else None
        text = ""
        if isinstance(data, Mapping):
            opts = data.get("options") or []
            if opts and isinstance(opts[0], Mapping):
                text = str(opts[0].get("value") or "")
            if not text:
                text = str(data.get("custom_id") or "")
        if not text:
            text = str(payload.get("content") or "").strip()
        if not text:
            return None
        extra = {k: payload[k] for k in ("channel_id", "guild_id", "token") if payload.get(k)}
        return {
            "bind_key": str(author["id"]),
            "text": text,
            "msg_id": str(payload.get("id") or ""),
            "ts": _iso_to_ms(payload.get("timestamp")),
            "context_token": "",
            "extra": extra,
        }

    def _send_chunk(self, binding: BindingRecord, text: str) -> ChunkAck:
        channel_id = binding.extra.get("channel_id") or binding.bind_key
        status, body = self.http_json(
            f"{self.api_base}/channels/{channel_id}/messages",
            payload={"content": text},
            headers={"Authorization": f"Bot {self.bot_token}", "Content-Type": "application/json"},
        )
        if status >= 400:
            raise self.classify_http_error(status, body)
        return ChunkAck(DeliveryState.SENT, msg_id=str(body.get("id") or "") or None)


# ── 5. WhatsApp Cloud API（Webhook 验签 + 投递状态回执） ──────────
class WhatsAppAdapter(ImChannelAdapter):
    channel = "whatsapp"
    chunk_limit = 4096
    ack_state = DeliveryState.SENT

    def __init__(
        self,
        *,
        access_token: str = "",
        app_secret: str = "",
        verify_token: str = "",
        phone_number_id: str = "",
        api_base: str = "https://graph.facebook.com/v20.0",
        **kwargs: Any,
    ) -> None:
        super().__init__(**kwargs)
        self.access_token = access_token
        self.app_secret = app_secret
        self.verify_token = verify_token
        self.phone_number_id = phone_number_id
        self.api_base = api_base.rstrip("/")
        self.delivery_updates: list[dict[str, Any]] = []

    def verify_webhook_challenge(self, query: Mapping[str, Any]) -> str | None:
        mode = query.get("hub.mode") or query.get("mode")
        token = query.get("hub.verify_token") or query.get("verify_token")
        challenge = query.get("hub.challenge") or query.get("challenge")
        if str(mode) == "subscribe" and safe_equals(token, self.verify_token) and challenge is not None:
            return str(challenge)
        return None

    def verify_inbound(
        self,
        payload: Mapping[str, Any],
        headers: Mapping[str, str],
        raw_body: bytes | None = None,
    ) -> None:
        if not self.app_secret:
            raise ImAdapterError("UNAUTHORIZED", "WhatsApp webhook has no app secret")
        sig = header_value(headers, "X-Hub-Signature-256")
        expected = "sha256=" + _hmac_sha256_hex(self.app_secret, _raw_bytes(payload, raw_body))
        if not safe_equals(sig, expected):
            raise ImAdapterError("UNAUTHORIZED", "invalid WhatsApp signature")

    def _extract_inbound(self, payload: Mapping[str, Any]) -> dict[str, Any] | None:
        for entry in payload.get("entry") or []:
            if not isinstance(entry, Mapping):
                continue
            for change in entry.get("changes") or []:
                if not isinstance(change, Mapping):
                    continue
                value = change.get("value") or {}
                if not isinstance(value, Mapping):
                    continue
                for status in value.get("statuses") or []:
                    if isinstance(status, Mapping):
                        with self._state_lock:
                            self.delivery_updates.append(dict(status))
                for message in value.get("messages") or []:
                    if not isinstance(message, Mapping) or message.get("type") != "text":
                        continue
                    text = str((message.get("text") or {}).get("body") or "").strip()
                    bind_key = str(message.get("from") or "").strip()
                    if bind_key and text:
                        return {
                            "bind_key": bind_key,
                            "text": text,
                            "msg_id": str(message.get("id") or ""),
                            "ts": int(message.get("timestamp") or 0) * 1000,
                            "context_token": "",
                            "extra": {},
                        }
        return None

    def pop_delivery_updates(self) -> list[dict[str, Any]]:
        with self._state_lock:
            updates = list(self.delivery_updates)
            self.delivery_updates.clear()
        return updates

    def _send_chunk(self, binding: BindingRecord, text: str) -> ChunkAck:
        status, body = self.http_json(
            f"{self.api_base}/{self.phone_number_id}/messages",
            payload={
                "messaging_product": "whatsapp",
                "to": binding.bind_key,
                "type": "text",
                "text": {"body": text},
            },
            headers={"Authorization": f"Bearer {self.access_token}", "Content-Type": "application/json"},
        )
        if status >= 400 or body.get("error"):
            err = body.get("error") or {}
            code_int = int(err.get("code") or 0)
            code = "WHATSAPP_WINDOW_CLOSED" if code_int == 131047 else self.classify_http_error(status, body).code
            raise ImAdapterError(code, str(err.get("message") or ""), status=status)
        messages = body.get("messages") or []
        msg_id = str(messages[0].get("id") or "") if messages and isinstance(messages[0], Mapping) else None
        return ChunkAck(DeliveryState.SENT, msg_id=msg_id)


CHANNEL_CLASSES: dict[str, type[ImChannelAdapter]] = {
    "wechat": WeChatILinkAdapter,
    "qq": QQAdapter,
    "telegram": TelegramAdapter,
    "discord": DiscordAdapter,
    "whatsapp": WhatsAppAdapter,
}


def make_adapter(channel: str, **kwargs: Any) -> ImChannelAdapter:
    """按通道名构造适配器；未注入 urlopen 时默认标准库 urllib.request.urlopen。"""
    cls = CHANNEL_CLASSES.get(channel)
    if cls is None:
        raise KeyError(f"unknown IM channel: {channel}")
    return cls(**kwargs)


__all__ = [
    "WeChatILinkAdapter",
    "QQAdapter",
    "TelegramAdapter",
    "DiscordAdapter",
    "WhatsAppAdapter",
    "CHANNEL_CLASSES",
    "make_adapter",
    "ed25519_verify",
]
