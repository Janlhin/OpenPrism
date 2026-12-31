"""IM 适配器登记与统一入口（不依赖 gateway/app.py 内部对象）。

- dispatch_inbound / dispatch_callback：验签 + 入站归一 + 可选业务处理与回执投递；
- poll_once：长轮询统一入口，保证「先处理、后推进游标」；
- deliver：出站统一入口，文案由 i18n 渲染，三态回执落 ReceiptLedger；
- issue_bind_code / bind / unbind：绑定码与重绑凭据清理（#140 / #127）。
"""

from __future__ import annotations

from dataclasses import dataclass, replace
from typing import Any, Callable, Mapping, Protocol

from .. import i18n
from .base import (
    BindCodeStore,
    BindRateLimiter,
    BindingRecord,
    BindingStore,
    DeliveryReceipt,
    DeliveryState,
    EventMessage,
    ImAdapterError,
    ImChannelAdapter,
    InboundMessage,
    render_im,
)
from .channels import CHANNEL_CLASSES, make_adapter


class ReceiptLedger(Protocol):
    """三态回执落账接口；app.py 以后可注入自己的持久化实现。"""

    def record(self, receipt: DeliveryReceipt) -> None: ...

    def update_state(self, channel: str, msg_id: str, state: DeliveryState) -> bool: ...

    def list_receipts(
        self, *, uid: str | None = None, channel: str | None = None
    ) -> list[dict[str, Any]]: ...


class MemoryReceiptLedger:
    """进程内只追加回执账；无外部依赖。"""

    def __init__(self) -> None:
        self._items: list[DeliveryReceipt] = []

    def record(self, receipt: DeliveryReceipt) -> None:
        self._items.append(receipt)

    def update_state(self, channel: str, msg_id: str, state: DeliveryState) -> bool:
        for idx in range(len(self._items) - 1, -1, -1):
            item = self._items[idx]
            if item.channel == channel and item.msg_id and item.msg_id == msg_id:
                self._items[idx] = replace(item, state=state)
                return True
        return False

    def list_receipts(
        self, *, uid: str | None = None, channel: str | None = None
    ) -> list[dict[str, Any]]:
        return [
            r.to_dict()
            for r in self._items
            if (uid is None or r.uid == uid) and (channel is None or r.channel == channel)
        ]


@dataclass(frozen=True)
class DispatchOutcome:
    message: InboundMessage | None = None
    reply: DeliveryReceipt | None = None
    error: str | None = None


class ImRegistry:
    """按 channel 名登记适配器，提供 dispatch_inbound / deliver 与回执落账。"""

    def __init__(
        self,
        *,
        ledger: ReceiptLedger | None = None,
        bindings: BindingStore | None = None,
        codes: BindCodeStore | None = None,
        rate_limiter: BindRateLimiter | None = None,
    ) -> None:
        self.ledger = ledger or MemoryReceiptLedger()
        self.bindings = bindings or BindingStore()
        self.rate_limiter = rate_limiter or BindRateLimiter()
        self.codes = codes or BindCodeStore(rate_limiter=self.rate_limiter)
        self._adapters: dict[str, ImChannelAdapter] = {}

    def register(self, adapter: ImChannelAdapter, *, replace: bool = False) -> None:
        name = str(adapter.channel or "").lower()
        if not name:
            raise ValueError("adapter.channel must not be empty")
        if name in self._adapters and not replace:
            raise ValueError(f"IM channel already registered: {name}")
        self._adapters[name] = adapter

    def register_default(self, channel: str, *, seen_store: Any = None, **kwargs: Any) -> ImChannelAdapter:
        """按通道名用共享绑定/绑定码/频控存储构造并登记适配器。

        seen_store 为公开注入点（#158 持久化去重键，#247 由 app.py 注入），
        避免调用方直接写适配器私有属性。
        """
        cls = CHANNEL_CLASSES.get(channel)
        if cls is None:
            raise KeyError(f"unknown IM channel: {channel}")
        adapter = make_adapter(
            channel,
            bindings=self.bindings,
            codes=self.codes,
            rate_limiter=self.rate_limiter,
            seen_store=seen_store,
            **kwargs,
        )
        self.register(adapter, replace=True)
        return adapter

    def get(self, channel: str) -> ImChannelAdapter:
        name = str(channel or "").lower()
        adapter = self._adapters.get(name)
        if adapter is None:
            raise KeyError(f"IM channel not registered: {channel}")
        return adapter

    def channels(self) -> list[str]:
        return sorted(self._adapters)

    # ── 绑定与绑定码 ───────────────────────────────────────────
    def issue_bind_code(self, channel: str, uid: str) -> str:
        return self.codes.issue(uid, channel=channel)

    def bind_code_text(self, code: str, *, locale: str = i18n.DEFAULT_LOCALE) -> str:
        return render_im("BIND_CODE_ISSUED", locale=locale, code=code)

    def bind(
        self,
        channel: str,
        bind_key: str,
        uid: str,
        *,
        context_token: str = "",
        extra: Mapping[str, Any] | None = None,
    ) -> BindingRecord:
        """绑定/重绑：#127 强制清空 last_context_token / last_msg_ts。"""
        return self.bindings.bind(
            channel, bind_key, uid, context_token=context_token, extra=extra
        )

    def unbind(self, channel: str, uid: str) -> bool:
        return self.bindings.unbind(channel, uid)

    def status(self, channel: str, uid: str) -> dict[str, Any]:
        return self.bindings.status(channel, uid)

    # ── 入站统一入口 ───────────────────────────────────────────
    def dispatch_inbound(
        self,
        channel: str,
        payload: Mapping[str, Any],
        *,
        headers: Mapping[str, str] | None = None,
        raw_body: bytes | None = None,
        on_message: Callable[[InboundMessage], Any] | None = None,
        locale: str | None = None,
    ) -> DispatchOutcome:
        adapter = self.get(channel)
        try:
            message = adapter.parse_inbound(payload, headers=headers, raw_body=raw_body)
        except ImAdapterError as exc:
            return DispatchOutcome(error=exc.code)
        if message is None or not message.uid:
            return DispatchOutcome()
        reply_receipt = None
        if on_message is not None:
            reply = on_message(message)
            if reply is not None:
                reply_receipt = self.deliver(channel, message.uid, reply, locale=locale)
        return DispatchOutcome(message=message, reply=reply_receipt)

    def dispatch_callback(
        self,
        channel: str,
        payload: Mapping[str, Any],
        *,
        headers: Mapping[str, str] | None = None,
        raw_body: bytes | None = None,
        on_message: Callable[[InboundMessage], Any] | None = None,
        locale: str | None = None,
    ) -> DispatchOutcome:
        """Webhook 回调统一入口；先验签再解析，处理成功后才确认消费。"""
        adapter = self.get(channel)
        try:
            adapter.verify_inbound(payload, headers or {}, raw_body)
        except ImAdapterError as exc:
            return DispatchOutcome(error=exc.code)
        return self.dispatch_inbound(
            channel, payload, headers=headers, raw_body=raw_body,
            on_message=on_message, locale=locale,
        )

    def poll_once(
        self,
        channel: str,
        on_message: Callable[[InboundMessage], Any] | None = None,
        *,
        max_batches: int = 1,
        locale: str | None = None,
    ) -> int:
        """长轮询/回调队列统一入口；#121/#145 保障异常不推进游标。"""
        adapter = self.get(channel)

        def _handle(message: InboundMessage) -> None:
            if on_message is None:
                return
            reply = on_message(message)
            if reply is not None:
                self.deliver(channel, message.uid, reply, locale=locale)

        return adapter.drain_inbound(_handle, max_batches=max_batches)

    # ── 出站统一入口 ───────────────────────────────────────────
    def deliver(
        self,
        channel: str,
        uid: str,
        text: str | EventMessage | Mapping[str, Any],
        *,
        locale: str | None = None,
        record: bool = True,
    ) -> DeliveryReceipt:
        """出站统一入口：i18n 渲染 -> 通道分段 -> 三态回执落账。"""
        receipt = self.get(channel).send_text(uid, text, locale=locale)
        if record:
            self.ledger.record(receipt)
        return receipt

    def confirm_delivery(self, channel: str, msg_id: str, state: str | DeliveryState) -> bool:
        """平台异步投递状态（如 WhatsApp statuses webhook）升级/纠正回执。"""
        if isinstance(state, DeliveryState):
            target = state
        else:
            value = str(state or "").lower()
            if value in ("delivered", "read"):
                target = DeliveryState.DELIVERED
            elif value == "sent":
                target = DeliveryState.SENT
            elif value in ("failed", "undelivered"):
                target = DeliveryState.UNDELIVERED
            else:
                return False
        return self.ledger.update_state(channel, str(msg_id), target)

    def process_delivery_statuses(self, channel: str) -> int:
        """消费 WhatsApp 等通道的投递状态回调并落账。"""
        adapter = self.get(channel)
        pop = getattr(adapter, "pop_delivery_updates", None)
        if not callable(pop):
            return 0
        updated = 0
        for status in pop():
            msg_id = str(status.get("id") or "")
            if msg_id and self.confirm_delivery(channel, msg_id, str(status.get("status") or "")):
                updated += 1
        return updated


__all__ = [
    "ImRegistry",
    "MemoryReceiptLedger",
    "ReceiptLedger",
    "DispatchOutcome",
]
