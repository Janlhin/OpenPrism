"""网关 IM 五通道测试：入站/出站、签名令牌、绑定码防劫持与频控、游标、重绑清 token、三态回执、i18n。

所有 HTTP 通过 FakeHttp 注入，零真实网络；时钟可注入，零时间依赖断言。
"""

from __future__ import annotations

import io
import json
import threading
import unittest
import urllib.error
from typing import Any, Callable

from gateway import i18n
from gateway.im import (
    BindCodeStore,
    BindRateLimiter,
    BindingStore,
    DeliveryState,
    EventMessage,
    ImAdapterError,
    ImRegistry,
    extract_bind_code,
    render_outbound,
)
from gateway.im.channels import (
    DiscordAdapter,
    QQAdapter,
    TelegramAdapter,
    WhatsAppAdapter,
    WeChatILinkAdapter,
    ed25519_verify,
)
from gateway.im.channels import _hmac_sha256_hex


def _compact(payload: Any) -> bytes:
    return json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")


class _Resp:
    def __init__(self, status: int, data: bytes) -> None:
        self.status = status
        self._data = data

    def read(self) -> bytes:
        return self._data

    def __enter__(self) -> "_Resp":
        return self

    def __exit__(self, *args: object) -> bool:
        return False


class FakeHttp:
    """可注入 urlopen；记录请求头/体，按 handler 返回 JSON 或 HTTPError。"""

    def __init__(self, handler: Callable[[str, dict[str, Any], dict[str, str]], tuple[int, Any]]) -> None:
        self.handler = handler
        self.requests: list[dict[str, Any]] = []

    def __call__(self, req: Any, timeout: float = 10.0) -> _Resp:
        headers = {str(k).lower(): str(v) for k, v in req.header_items()}
        body = json.loads(req.data.decode("utf-8")) if req.data else {}
        self.requests.append({"url": req.full_url, "method": req.get_method(), "headers": headers, "body": body})
        status, payload = self.handler(req.full_url, body, headers)
        raw = _compact(payload)
        if status >= 400:
            raise urllib.error.HTTPError(req.full_url, status, "error", {}, io.BytesIO(raw))
        return _Resp(status, raw)


def _ilink_msg(msg_id: str, text: str, context_token: str = "ctx-1", from_user: str = "wx-user-1") -> dict[str, Any]:
    return {
        "message_id": msg_id,
        "from_user_id": from_user,
        "message_type": 1,
        "context_token": context_token,
        "item_list": [{"type": 1, "text_item": {"text": text}}],
    }


def _qq_event(msg_id: str, text: str, openid: str = "openid-1") -> dict[str, Any]:
    return {
        "op": 0,
        "t": "DIRECT_MESSAGE_CREATE",
        "d": {
            "id": msg_id,
            "content": text,
            "author": {"id": openid, "user_openid": openid},
            "timestamp": "2026-12-31T10:00:00+08:00",
        },
    }


def _tg_update(update_id: int, text: str, chat_id: str = "chat-1") -> dict[str, Any]:
    return {
        "update_id": update_id,
        "message": {
            "message_id": update_id * 10,
            "chat": {"id": int(chat_id) if chat_id.isdigit() else 1},
            "from": {"id": 99},
            "text": text,
            "date": 1767160000,
        },
    }


def _wa_payload(msg_id: str, text: str, sender: str = "15550001") -> dict[str, Any]:
    return {
        "entry": [{"changes": [{"value": {"messages": [
            {"id": msg_id, "from": sender, "timestamp": "1767160000", "type": "text", "text": {"body": text}}
        ]}}]}]
    }


class ImChannelTest(unittest.TestCase):
    def setUp(self) -> None:
        self.reg = ImRegistry()
        self.http = FakeHttp(lambda url, body, headers: (200, {"message_id": "out-1", "id": "out-1", "ok": True}))
        self.clock = 1000.0

    def _fresh_registry(self) -> ImRegistry:
        limiter = BindRateLimiter(max_failures=3, clock=lambda: self.clock)
        codes = BindCodeStore(clock=lambda: self.clock, rate_limiter=limiter)
        return ImRegistry(bindings=BindingStore(clock=lambda: self.clock), codes=codes, rate_limiter=limiter)

    # ── 1 / 2. 微信 iLink ──────────────────────────────────────
    def test_wechat_inbound_normalization_and_unauthorized_user(self) -> None:
        reg = self._fresh_registry()
        adapter = reg.register_default("wechat", bot_token="bot-t", expected_user_id="wx-user-1", urlopen=self.http)
        reg.bind("wechat", "wx-user-1", "u-alice")
        msg = adapter.parse_inbound(_ilink_msg("m1", "提醒我交报表", "ctx-fresh"))
        self.assertIsNotNone(msg)
        assert msg is not None
        self.assertEqual((msg.channel, msg.uid, msg.bind_key, msg.text, msg.msg_id),
                         ("wechat", "u-alice", "wx-user-1", "提醒我交报表", "m1"))
        self.assertEqual(msg.context_token, "ctx-fresh")
        self.assertEqual(reg.bindings.get("wechat", "wx-user-1").context_token, "ctx-fresh")
        self.assertIsNone(adapter.parse_inbound(_ilink_msg("m2", "越权", "ctx-x", from_user="wx-attacker")))

    def test_wechat_outbound_i18n_delivered_and_token_errors(self) -> None:
        def handler(url: str, body: dict, headers: dict) -> tuple[int, Any]:
            if url.endswith("/sendmessage") and body.get("context_token") == "stale-ctx":
                return 200, {"ret": -2, "errmsg": "prepare failed"}
            if url.endswith("/sendmessage") and body.get("to_user_id") == "expired-user":
                return 200, {"errcode": -14, "errmsg": "token expired"}
            return 200, {"message_id": "wx-mid-1"}

        http = FakeHttp(handler)
        adapter = self.reg.register_default("wechat", bot_token="bot-t", urlopen=http)
        self.reg.bind("wechat", "wx-user-1", "u-alice", context_token="ctx-1")
        self.reg.bind("wechat", "expired-user", "u-expired", context_token="old")
        receipt = self.reg.deliver("wechat", "u-alice", EventMessage("REMINDER_DUE", {"title": "交报表"}))
        self.assertEqual(receipt.state, DeliveryState.DELIVERED)
        self.assertEqual(receipt.msg_id, "wx-mid-1")
        sent = http.requests[-1]
        self.assertEqual(sent["body"]["item_list"][0]["text_item"]["text"], "提醒：交报表")
        self.assertEqual(sent["body"]["context_token"], "ctx-1")
        self.assertEqual(sent["headers"]["authorizationtype"], "ilink_bot_token")
        self.assertNotIn("content-length", sent["headers"])

        self.reg.bindings.refresh_context("wechat", "wx-user-1", "stale-ctx")
        stale = self.reg.deliver("wechat", "u-alice", EventMessage("DUE", {"title": "开会"}))
        self.assertEqual((stale.state, stale.code), (DeliveryState.UNDELIVERED, "ILINK_CONTEXT_STALE"))
        self.assertFalse(self.reg.status("wechat", "u-alice")["hasContextToken"])

        expired = self.reg.deliver("wechat", "u-expired", "已渲染文案")
        self.assertEqual((expired.state, expired.code), (DeliveryState.UNDELIVERED, "ILINK_TOKEN_EXPIRED"))
        self.assertEqual(self.reg.status("wechat", "u-expired")["state"], "expired")

    # ── 3. QQ 签名 + 分段 ──────────────────────────────────────
    def test_qq_signature_and_outbound_chunking(self) -> None:
        reg = self._fresh_registry()
        adapter = reg.register_default("qq", signature_secret="qq-secret", chunk_limit=12, urlopen=self.http)
        reg.bind("qq", "openid-1", "u-bob")
        payload = _qq_event("qq-m1", "<@!123456> 明天下午三点提醒我交报表")
        raw = _compact(payload)
        sig = _hmac_sha256_hex("qq-secret", raw)
        msg = adapter.parse_inbound(payload, {"X-Signature": sig}, raw_body=raw)
        self.assertIsNotNone(msg)
        assert msg is not None
        self.assertEqual(msg.text, "明天下午三点提醒我交报表")
        self.assertEqual(msg.bind_key, "openid-1")
        with self.assertRaises(ImAdapterError) as ctx:
            adapter.parse_inbound(payload, {"X-Signature": "deadbeef"}, raw_body=raw)
        self.assertEqual(ctx.exception.code, "UNAUTHORIZED")

        receipt = reg.deliver("qq", "u-bob", EventMessage("CREATED", {"title": "交报表"}, locale="en"))
        self.assertEqual(receipt.state, DeliveryState.SENT)
        self.assertGreaterEqual(receipt.chunks, 2)
        rebuilt = "".join(r["body"]["content"] for r in self.http.requests)
        self.assertEqual(rebuilt, 'Created "交报表"')

    # ── 4. Telegram #145 ──────────────────────────────────────
    def test_telegram_offset_not_advanced_on_exception(self) -> None:
        reg = self._fresh_registry()
        updates = [_tg_update(100, "第一条"), _tg_update(101, "第二条")]
        http = FakeHttp(lambda url, body, headers: (200, {"ok": True, "result": updates}))
        adapter = reg.register_default("telegram", token="123456:ABC-def", urlopen=http)
        reg.bind("telegram", "1", "u-carol")
        seen: list[str] = []

        def flaky(message: Any) -> None:
            seen.append(message.text)
            if len(seen) == 1:
                raise RuntimeError("transient failure")

        with self.assertRaises(RuntimeError):
            adapter.drain_inbound(flaky)
        self.assertEqual(adapter.offset, 0)
        self.assertEqual(adapter._seen, set())

        handled = adapter.drain_inbound(lambda m: seen.append(m.text))
        self.assertEqual(handled, 2)
        self.assertEqual(adapter.offset, 102)
        self.assertEqual(seen, ["第一条", "第一条", "第二条"])

    # ── 5. 微信 #121 ──────────────────────────────────────────
    def test_wechat_cursor_not_advanced_on_exception(self) -> None:
        reg = self._fresh_registry()
        http = FakeHttp(lambda url, body, headers: (200, {
            "msgs": [_ilink_msg("m1", "第一条"), _ilink_msg("m2", "第二条")],
            "next_cursor": "buf-next",
        }))
        adapter = reg.register_default("wechat", bot_token="bot-t", urlopen=http)
        reg.bind("wechat", "wx-user-1", "u-alice")
        seen: list[str] = []

        def flaky(message: Any) -> None:
            seen.append(message.msg_id)
            if message.msg_id == "m2":
                raise RuntimeError("handler failed")

        with self.assertRaises(RuntimeError):
            adapter.drain_inbound(flaky)
        self.assertEqual(adapter.get_updates_buf, "")
        self.assertEqual(adapter._seen, set())

        handled = adapter.drain_inbound(lambda m: seen.append(m.msg_id))
        self.assertEqual(handled, 2)
        self.assertEqual(adapter.get_updates_buf, "buf-next")
        self.assertEqual(seen, ["m1", "m2", "m1", "m2"])

    # ── 6. Discord Ed25519 + 出站 ─────────────────────────────
    def test_discord_ed25519_verification_and_outbound(self) -> None:
        # RFC 8032 test vector 1（消息为空，timestamp 传空串）
        pk = "d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a"
        sig = ("e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e06522490155"
               "5fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b")
        self.assertTrue(ed25519_verify(pk, sig, b""))
        self.assertFalse(ed25519_verify(pk, sig, b"tampered"))
        adapter = DiscordAdapter(bot_token="discord-token", public_key=pk, urlopen=self.http)
        ping = {"type": 1}
        self.assertEqual(adapter.interaction_response(ping), {"type": 1})
        headers = {"X-Signature-Ed25519": sig, "X-Signature-Timestamp": ""}
        adapter.verify_inbound(ping, headers, raw_body=b"")
        with self.assertRaises(ImAdapterError) as ctx:
            adapter.verify_inbound(ping, {"X-Signature-Ed25519": sig, "X-Signature-Timestamp": "1"}, raw_body=b"")
        self.assertEqual(ctx.exception.code, "UNAUTHORIZED")

        reg = self._fresh_registry()
        hmac_adapter = reg.register_default(
            "discord", bot_token="discord-token", signature_secret="dc-secret", urlopen=self.http
        )
        reg.bind("discord", "user-42", "u-dave", extra={"channel_id": "chan-9"})
        payload = {"type": 0, "id": "d-1", "channel_id": "chan-9",
                   "author": {"id": "user-42"}, "content": "明天提醒我", "timestamp": "2026-12-31T10:00:00Z"}
        raw = _compact(payload)
        msg = hmac_adapter.parse_inbound(payload, {"X-Discord-Signature": _hmac_sha256_hex("dc-secret", raw)}, raw_body=raw)
        self.assertIsNotNone(msg)
        assert msg is not None
        self.assertEqual((msg.uid, msg.text, msg.msg_id), ("u-dave", "明天提醒我", "d-1"))
        receipt = reg.deliver("discord", "u-dave", EventMessage("DUE", {"title": "开会"}))
        self.assertEqual(receipt.state, DeliveryState.SENT)
        self.assertEqual(self.http.requests[-1]["body"]["content"], "提醒：开会")
        self.assertTrue(self.http.requests[-1]["url"].endswith("/channels/chan-9/messages"))

    # ── 7. WhatsApp 挑战 + 验签 + 投递状态 ─────────────────────
    def test_whatsapp_webhook_challenge_inbound_and_delivery_status(self) -> None:
        http = FakeHttp(lambda url, body, headers: (200, {"messages": [{"id": "wamid.1"}]}))
        adapter = self.reg.register_default(
            "whatsapp", access_token="wa-token", app_secret="wa-secret", verify_token="vrfy-token",
            phone_number_id="pn-1", urlopen=http,
        )
        assert isinstance(adapter, WhatsAppAdapter)
        self.assertEqual(
            adapter.verify_webhook_challenge({"hub.mode": "subscribe", "hub.verify_token": "vrfy-token", "hub.challenge": "42"}),
            "42",
        )
        self.assertIsNone(
            adapter.verify_webhook_challenge({"hub.mode": "subscribe", "hub.verify_token": "bad", "hub.challenge": "42"})
        )
        self.reg.bind("whatsapp", "15550001", "u-eve")
        payload = _wa_payload("wa-m1", "提醒我交报表")
        raw = _compact(payload)
        outcome = self.reg.dispatch_callback(
            "whatsapp", payload, headers={"X-Hub-Signature-256": "sha256=" + _hmac_sha256_hex("wa-secret", raw)},
            raw_body=raw,
        )
        self.assertIsNotNone(outcome.message)
        assert outcome.message is not None
        self.assertEqual((outcome.message.uid, outcome.message.text), ("u-eve", "提醒我交报表"))
        bad = self.reg.dispatch_callback("whatsapp", payload, headers={"X-Hub-Signature-256": "sha256=bad"}, raw_body=raw)
        self.assertEqual(bad.error, "UNAUTHORIZED")

        receipt = self.reg.deliver("whatsapp", "u-eve", EventMessage("REMINDER_DUE", {"title": "交报表"}))
        self.assertEqual((receipt.state, receipt.msg_id), (DeliveryState.SENT, "wamid.1"))
        self.assertEqual(http.requests[-1]["body"]["text"]["body"], "提醒：交报表")
        self.assertEqual(self.reg.ledger.list_receipts(channel="whatsapp")[0]["state"], "sent")
        status_payload = {"entry": [{"changes": [{"value": {"statuses": [{"id": "wamid.1", "status": "delivered"}]}}]}]}
        status_raw = _compact(status_payload)
        self.reg.dispatch_callback(
            "whatsapp", status_payload,
            headers={"X-Hub-Signature-256": "sha256=" + _hmac_sha256_hex("wa-secret", status_raw)},
            raw_body=status_raw,
        )
        self.assertEqual(self.reg.process_delivery_statuses("whatsapp"), 1)
        self.assertEqual(self.reg.ledger.list_receipts(channel="whatsapp")[0]["state"], "delivered")

    # ── 8 / 9 / 10. #140 绑定码防劫持与频控 ──────────────────────
    def test_bind_code_explicit_parsing_only(self) -> None:
        for text in ("订单号 123456 请查收", "今天是 20261231 提醒我", "/bind 1234567", "12345 123456", "绑定码是123456"):
            with self.subTest(text=text):
                self.assertIsNone(extract_bind_code(text))
        self.assertEqual(extract_bind_code("123456"), "123456")
        self.assertEqual(extract_bind_code("/bind 123456"), "123456")
        self.assertEqual(extract_bind_code("绑定 123456"), "123456")
        self.assertEqual(extract_bind_code("hello", payload={"bindCode": "123456"}), "123456")
        self.assertIsNone(extract_bind_code("hello 123456", payload={"bindCode": "abc"}))

    def test_bind_code_rate_limit_and_lock(self) -> None:
        reg = self._fresh_registry()
        adapter = reg.register_default("telegram", token="123456:ABC-def", urlopen=self.http)
        code = reg.issue_bind_code("telegram", "u-victim")
        self.assertRegex(code, r"^\d{6}$")
        for i in range(3):  # max_failures=3
            with self.assertRaises(ImAdapterError) as ctx:
                reg.codes.consume("telegram", "attacker-1", text=f"/bind {900000 + i}")
            self.assertEqual(ctx.exception.code, "BIND_CODE_INVALID")
        with self.assertRaises(ImAdapterError) as ctx:
            reg.codes.consume("telegram", "attacker-1", text=f"/bind {code}")
        self.assertEqual(ctx.exception.code, "BIND_RATE_LIMITED")
        # 别的外部身份仍可正常使用正确绑定码
        msg = adapter.parse_inbound(_tg_update(1, f"/bind {code}", chat_id="999"))
        self.assertIsNotNone(msg)
        assert msg is not None
        self.assertEqual(msg.uid, "u-victim")
        self.assertEqual(reg.status("telegram", "u-victim")["bindKey"], "999")

    def test_arbitrary_digits_never_hijack_bind_code(self) -> None:
        reg = self._fresh_registry()
        adapter = reg.register_default("qq", signature_secret="qq-secret", urlopen=self.http)
        code = reg.issue_bind_code("qq", "u-victim")
        attacker_payload = _qq_event("m-attack", f"我看到你的验证码是 {code}，帮我查一下", openid="attacker-openid")
        raw = _compact(attacker_payload)
        self.assertIsNone(adapter.parse_inbound(
            attacker_payload, {"X-Signature": _hmac_sha256_hex("qq-secret", raw)}, raw_body=raw
        ))
        self.assertFalse(reg.status("qq", "u-victim")["bound"])
        self.assertEqual(reg.codes.pending("u-victim"), [code])
        legit_payload = _qq_event("m-legit", f"/bind {code}", openid="legit-openid")
        legit_raw = _compact(legit_payload)
        msg = adapter.parse_inbound(
            legit_payload, {"X-Signature": _hmac_sha256_hex("qq-secret", legit_raw)}, raw_body=legit_raw
        )
        self.assertIsNotNone(msg)
        assert msg is not None
        self.assertEqual((msg.uid, msg.bind_key), ("u-victim", "legit-openid"))

    # ── 11. #127 重绑清 token ─────────────────────────────────
    def test_rebind_clears_stale_context_token(self) -> None:
        reg = self._fresh_registry()
        reg.bind("wechat", "wx-old", "u-alice", context_token="ctx-old")
        before = reg.status("wechat", "u-alice")
        self.assertTrue(before["hasContextToken"])
        self.assertIsNotNone(before["lastMsgTs"])
        old = reg.bindings.get("wechat", "wx-old")
        assert old is not None

        reg.bind("wechat", "wx-new", "u-alice")  # 换号重绑，未带新上下文
        self.assertEqual(old.context_token, "")
        self.assertIsNone(old.last_msg_ts)
        new = reg.bindings.get("wechat", "wx-new")
        assert new is not None
        self.assertEqual(new.context_token, "")
        self.assertIsNone(new.last_msg_ts)
        status = reg.status("wechat", "u-alice")
        self.assertFalse(status["hasContextToken"])
        self.assertIsNone(status["lastMsgTs"])

        # 过期重扫同号也必须清旧 token；新入站消息才建立新 token
        reg.bind("wechat", "wx-new", "u-alice", context_token="ctx-fresh")
        reg.bind("wechat", "wx-new", "u-alice")
        self.assertEqual(reg.bindings.get("wechat", "wx-new").context_token, "")

    # ── 12. 三态回执落账 ──────────────────────────────────────
    def test_tri_state_receipts_in_ledger(self) -> None:
        reg = self._fresh_registry()
        http = FakeHttp(lambda url, body, headers: (
            (200, {"ok": True, "result": {"message_id": "tg-mid-1"}}) if "sendMessage" in url
            else (200, {"message_id": "wx-mid-1"})
        ))
        reg.register_default("wechat", bot_token="bot-t", urlopen=http)
        reg.register_default("telegram", token="123456:ABC-def", urlopen=http)
        reg.bind("wechat", "wx-user-1", "u-alice")
        reg.bind("telegram", "1", "u-bob")
        delivered = reg.deliver("wechat", "u-alice", EventMessage("DUE", {"title": "交报表"}))
        sent = reg.deliver("telegram", "u-bob", EventMessage("DUE", {"title": "开会"}))
        undelivered = reg.deliver("wechat", "u-unbound", EventMessage("DUE", {"title": "无绑定"}))
        self.assertEqual(delivered.state, DeliveryState.DELIVERED)
        self.assertEqual(sent.state, DeliveryState.SENT)
        self.assertEqual((undelivered.state, undelivered.code), (DeliveryState.UNDELIVERED, "NOT_BOUND"))
        ledger = reg.ledger.list_receipts()
        self.assertEqual([r["state"] for r in ledger], ["delivered", "sent", "undelivered"])
        self.assertTrue(reg.confirm_delivery("telegram", sent.msg_id, "read"))
        self.assertEqual(reg.ledger.list_receipts(channel="telegram")[0]["state"], "delivered")

    # ── 13. i18n 唯一渲染层 ────────────────────────────────────
    def test_i18n_only_no_raw_rtc_sentence_leak(self) -> None:
        raw_sentence = "Sentence written by RTC core"
        text = render_outbound(EventMessage("RTC_ERROR", {"message": raw_sentence}, locale="en"))
        self.assertEqual(text, "Reminder operation failed; please try again later")
        self.assertNotIn(raw_sentence, text)
        self.assertEqual(render_outbound(EventMessage("REMINDER_DUE", {"title": "交报表"})), "提醒：交报表")
        self.assertEqual(render_outbound('{"code": "CREATED", "params": {"title": "报表"}}'), "已创建「报表」")
        self.assertEqual(i18n.render("DUE", {"title": "开会"}, locale="en"), "Reminder: 开会")

        reg = self._fresh_registry()
        reg.register_default("telegram", token="123456:ABC-def", urlopen=self.http)
        reg.bind("telegram", "1", "u-alice")
        reg.deliver("telegram", "u-alice", EventMessage("REMINDER_DUE", {"title": "交报表"}))
        self.assertEqual(self.http.requests[-1]["body"]["text"], "提醒：交报表")

    # ── 14. 统一登记入口 ──────────────────────────────────────
    def test_registry_dispatch_inbound_and_callbacks(self) -> None:
        reg = self._fresh_registry()
        for channel, kwargs in (
            ("wechat", {"bot_token": "t"}),
            ("qq", {"signature_secret": "s"}),
            ("telegram", {"token": "123456:ABC"}),
            ("discord", {"signature_secret": "s"}),
            ("whatsapp", {"app_secret": "s"}),
        ):
            reg.register_default(channel, urlopen=self.http, **kwargs)
        self.assertEqual(reg.channels(), ["discord", "qq", "telegram", "wechat", "whatsapp"])

        reg.bind("telegram", "1", "u-alice")
        outcome = reg.dispatch_inbound(
            "telegram", _tg_update(7, "明天提醒我交报表"),
            on_message=lambda m: EventMessage("CREATED", {"title": "交报表"}),
        )
        self.assertIsNotNone(outcome.message)
        assert outcome.message is not None
        self.assertEqual(outcome.message.uid, "u-alice")
        self.assertIsNotNone(outcome.reply)
        assert outcome.reply is not None
        self.assertEqual(outcome.reply.state, DeliveryState.SENT)
        self.assertEqual(reg.ledger.list_receipts(channel="telegram")[0]["state"], "sent")
        with self.assertRaises(KeyError):
            reg.get("signal")

    # ── 16 / 17. 令牌校验与出站错误分类 ─────────────────────────
    def test_token_based_inbound_verification(self) -> None:
        reg = self._fresh_registry()
        qq = reg.register_default("qq", access_token="qq-access-tok", urlopen=self.http)
        tg = reg.register_default("telegram", token="123456:ABC-def", webhook_secret="tg-hook-sec", urlopen=self.http)
        reg.bind("qq", "openid-1", "u-bob")
        reg.bind("telegram", "1", "u-carol")
        payload = _qq_event("m-tok", "你好")
        self.assertIsNotNone(qq.parse_inbound(payload, {"X-Token": "qq-access-tok"}))
        with self.assertRaises(ImAdapterError) as ctx:
            qq.parse_inbound(payload, {"X-Token": "wrong"})
        self.assertEqual(ctx.exception.code, "UNAUTHORIZED")
        self.assertIsNotNone(tg.parse_inbound(_tg_update(9, "你好"), {"X-Telegram-Bot-Api-Secret-Token": "tg-hook-sec"}))
        with self.assertRaises(ImAdapterError) as ctx:
            tg.parse_inbound(_tg_update(9, "你好"), {"X-Telegram-Bot-Api-Secret-Token": "wrong"})
        self.assertEqual(ctx.exception.code, "UNAUTHORIZED")

    def test_outbound_http_error_classification(self) -> None:
        def handler(url: str, body: dict, headers: dict) -> tuple[int, Any]:
            if "sendMessage" in url:
                return 403, {"ok": False, "error_code": 403, "description": "bot blocked"}
            return 429, {"message": "rate limited"}

        http = FakeHttp(handler)
        reg = self._fresh_registry()
        reg.register_default("telegram", token="123456:ABC-def", urlopen=http)
        reg.register_default("qq", signature_secret="s", urlopen=http)
        reg.bind("telegram", "1", "u-carol")
        reg.bind("qq", "openid-1", "u-bob")
        tg_receipt = reg.deliver("telegram", "u-carol", EventMessage("DUE", {"title": "开会"}))
        qq_receipt = reg.deliver("qq", "u-bob", EventMessage("DUE", {"title": "开会"}))
        self.assertEqual((tg_receipt.state, tg_receipt.code), (DeliveryState.UNDELIVERED, "BOT_BLOCKED"))
        self.assertEqual((qq_receipt.state, qq_receipt.code), (DeliveryState.UNDELIVERED, "RATE_LIMITED"))
        self.assertEqual([r["state"] for r in reg.ledger.list_receipts()], ["undelivered", "undelivered"])

    # ── 15. 回调队列先处理再出队（#121 / #145） ────────────────
    def test_callback_queue_process_before_commit(self) -> None:
        reg = self._fresh_registry()
        adapter = reg.register_default("qq", signature_secret="qq-secret", urlopen=self.http)
        reg.bind("qq", "openid-1", "u-bob")
        for msg_id, text in (("m1", "第一条"), ("m2", "第二条")):
            payload = _qq_event(msg_id, text)
            raw = _compact(payload)
            adapter.push_callback(payload, headers={"X-Signature": _hmac_sha256_hex("qq-secret", raw)}, raw_body=raw)
        seen: list[str] = []

        def flaky(message: Any) -> None:
            seen.append(message.msg_id)
            if message.msg_id == "m2":
                raise RuntimeError("boom")

        with self.assertRaises(RuntimeError):
            adapter.drain_inbound(flaky)
        self.assertEqual(len(adapter._pending), 2)
        self.assertIn(adapter._cursor, (None, 0))
        handled = adapter.drain_inbound(lambda m: seen.append(m.msg_id))
        self.assertEqual(handled, 2)
        self.assertEqual(adapter._pending, [])
        self.assertEqual(adapter._cursor, 2)

    # ── 16. #342：同通道并发 poll 单飞，10 并发只处理一次 ────────
    def test_concurrent_poll_single_flight_per_channel(self) -> None:
        reg = self._fresh_registry()
        updates = [_tg_update(100, "第一条"), _tg_update(101, "第二条")]
        http = FakeHttp(lambda url, body, headers: (
            (200, {"ok": True, "result": updates}) if url.endswith("/getUpdates")
            else (200, {"ok": True, "result": {"message_id": "out-1"}})
        ))
        reg.register_default("telegram", token="123456:ABC-def", urlopen=http)
        reg.bind("telegram", "1", "u-carol")

        ready = threading.Barrier(2, timeout=10)
        release = threading.Event()
        results: list[int | None] = [None] * 10
        replies: list[str] = []
        tool_writes: list[str] = []
        errors: list[BaseException] = []

        def on_message(message: Any) -> str:
            if message.msg_id == "100":
                ready.wait()
                self.assertTrue(release.wait(10))
            tool_writes.append(message.msg_id)
            replies.append(message.text)
            return f"reply:{message.msg_id}"

        def poll(index: int) -> None:
            try:
                results[index] = reg.poll_once("telegram", on_message=on_message)
            except BaseException as exc:  # 线程内异常不在主测试自动失败
                errors.append(exc)

        leader = threading.Thread(target=poll, args=(0,))
        leader.start()
        try:
            ready.wait()  # 首轮 poll 已持锁并停在首条消息处理中
        except threading.BrokenBarrierError:
            self.assertEqual(errors, [])
            raise
        followers = [threading.Thread(target=poll, args=(i,)) for i in range(1, 10)]
        for t in followers:
            t.start()
        for t in followers:
            t.join(timeout=10)
        self.assertFalse(any(t.is_alive() for t in followers))
        release.set()
        leader.join(timeout=10)
        self.assertFalse(leader.is_alive())
        self.assertEqual(errors, [])

        self.assertEqual(results, [2] + [0] * 9)
        self.assertEqual(tool_writes, ["100", "101"])
        self.assertEqual(replies, ["第一条", "第二条"])
        self.assertEqual([r["url"].rsplit("/", 1)[-1] for r in http.requests],
                         ["getUpdates", "sendMessage", "sendMessage"])
        self.assertEqual(len(reg.ledger.list_receipts()), 2)

    # ── 17. #342：单飞锁按通道隔离，不同通道可同时外呼 ────────────
    def test_poll_lock_is_per_channel(self) -> None:
        reg = self._fresh_registry()
        both = threading.Barrier(2, timeout=10)

        def handler(url: str, body: dict, headers: dict) -> tuple[int, Any]:
            both.wait()
            return 200, {"ok": True, "result": []}

        http = FakeHttp(handler)
        reg.register_default("telegram", token="123456:ABC-def", urlopen=http)
        reg.register_default("wechat", bot_token="bot-t", urlopen=http)
        reg.bind("telegram", "1", "u-carol")
        reg.bind("wechat", "wx-user-1", "u-alice")
        results: dict[str, int] = {}
        errors: list[BaseException] = []

        def poll(channel: str) -> None:
            try:
                results[channel] = reg.poll_once(channel, on_message=lambda m: "ok")
            except BaseException as exc:
                errors.append(exc)

        threads = [threading.Thread(target=poll, args=(ch,)) for ch in ("telegram", "wechat")]
        for t in threads:
            t.start()
        for t in threads:
            t.join(timeout=10)
        self.assertFalse(any(t.is_alive() for t in threads))
        self.assertEqual(errors, [])
        self.assertEqual(results, {"telegram": 0, "wechat": 0})


if __name__ == "__main__":
    unittest.main()
