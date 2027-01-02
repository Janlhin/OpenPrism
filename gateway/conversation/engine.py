"""Turn/Step 对话引擎：模型只通过受控 rtc_* 工具访问 RTC。

- 每轮模型可见消息一律先落 ``EventLog``，请求上下文由日志重放投影重建；
- 工具调用经 ``ToolRegistry``，写工具由引擎附加确定性幂等键；
- 工具失败归一为合法 ``tool/result``，绝不把裸异常或成品句子透给模型；
- Step 上限与可重试失败预算双重护栏，兜底文案由网关确定性渲染。
"""

from __future__ import annotations

import copy
import json
import time
import uuid
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable

from .. import i18n
from ..rtc_client import RtcContractError
from ..tools import ToolRegistry, ToolValidationError, WRITE_TOOLS
from .llm import LLMClient, LLMError, LLMEvent
from .log import EventLog, log_path_for
from .memory import MemoryStore

RETRYABLE_LLM_CODES = frozenset({"RATE_LIMIT", "SERVER", "TIMEOUT", "TRANSPORT"})
RETRYABLE_TOOL_CODES = frozenset({"REV_CONFLICT", "CAS_CONFLICT", "RTC_UNREACHABLE", "RTC_TIMEOUT", "RTC_ERROR"})
_TOOL_RESULT_KEYS = frozenset(
    {"ok", "tool", "code", "message", "params", "rev", "seq", "contractVersion", "tzdbVersion", "idempotencyKey", "error"}
)

_FALLBACKS: dict[str, dict[str, str]] = {
    "zh": {
        "step_limit": "本轮操作步数已达上限，请拆分为更小的请求再试。",
        "retry_budget_exceeded": "重试次数已用尽，请稍后再试。",
        "AUTH": "模型服务鉴权失败，请检查 BYOK 密钥配置。",
        "QUOTA": "模型服务额度不足，请检查账户配额。",
        "RATE_LIMIT": "模型服务请求过于频繁，请稍后再试。",
        "SERVER": "模型服务暂时不可用，请稍后再试。",
        "TIMEOUT": "模型服务响应超时，请稍后再试。",
        "TRANSPORT": "无法连接模型服务，请稍后再试。",
        "EMPTY_RESPONSE": "模型服务返回了空响应，请重试。",
        "ABORTED": "请求已取消。",
    },
    "en": {
        "step_limit": "Step limit reached; please split the request into smaller steps.",
        "retry_budget_exceeded": "Retry budget exhausted; please try again later.",
        "AUTH": "Model authentication failed; check the BYOK API key.",
        "QUOTA": "Model quota exceeded; check your account billing.",
        "RATE_LIMIT": "Model rate limit reached; please retry later.",
        "SERVER": "Model service is temporarily unavailable; please retry later.",
        "TIMEOUT": "Model service timed out; please retry later.",
        "TRANSPORT": "Could not reach the model service; please retry later.",
        "EMPTY_RESPONSE": "Model returned an empty response; please retry.",
        "ABORTED": "Request aborted.",
    },
}


@dataclass(frozen=True)
class EngineConfig:
    max_steps: int = 6
    max_retry_failures: int = 2
    retry_delay: float = 0.25
    retry_backoff_cap: float = 8.0
    sleep_fn: Callable[[float], None] = time.sleep
    max_recall: int = 5
    max_memory_chars: int = 2000

    def __post_init__(self) -> None:
        if self.max_steps < 1:
            raise ValueError("max_steps 需 >= 1")
        if self.max_retry_failures < 0:
            raise ValueError("max_retry_failures 需 >= 0")


@dataclass
class TurnResult:
    uid: str
    conversation_id: str
    turn_id: str
    status: str
    text: str
    steps: int
    retry_failures: int
    usage: dict[str, Any] = field(default_factory=dict)
    memory_injected: dict[str, Any] = field(default_factory=dict)
    events: list[dict[str, Any]] = field(default_factory=list)
    log_path: str = ""

    @property
    def ok(self) -> bool:
        return self.status == "completed"


def _lang(locale: str | None) -> str:
    return "en" if str(locale or i18n.DEFAULT_LOCALE).lower().startswith("en") else "zh"


def _system_prompt(lang: str, memory_prompt: str) -> str:
    if lang == "en":
        base = (
            "You are the OpenPrism reminder assistant. All reminder status, creation, "
            "acknowledgement, postponement, cancellation and previews MUST go through the "
            "controlled rtc_* tools only. Never compute dates/times yourself, never assemble "
            "or run CLI commands, never write rtc.db directly, and never pass raw ISO "
            "timestamps in `when`. Write tools are given an idempotency key automatically. "
            "Ask for clarification when the tool reports ambiguity; never invent facts or memories."
        )
    else:
        base = (
            "你是 OpenPrism 提醒助手。所有提醒状态、创建、确认、推迟、取消与预览"
            "必须且只能通过受控 rtc_* 工具完成；不得自行推算日期时间、不得拼接或执行 CLI、"
            "不得直写 rtc.db、不得在 when 参数中传裸 ISO 时间。写入工具由网关自动附幂等键。"
            "遇到歧义按工具返回的错误文案澄清，不得编造事实或记忆。"
        )
    return base + ("\n\n" + memory_prompt if memory_prompt else "")


def _fallback_text(reason: str, lang: str) -> str:
    table = _FALLBACKS[lang]
    return table.get(reason, table["SERVER"])


def _cancelled(cancel: Any) -> bool:
    if cancel is None:
        return False
    if isinstance(cancel, bool):
        return cancel
    if hasattr(cancel, "is_set"):
        return bool(cancel.is_set())
    if callable(cancel):
        return bool(cancel())
    return False


def normalize_tool_result(
    name: str,
    result: Any,
    *,
    locale: str = i18n.DEFAULT_LOCALE,
) -> dict[str, Any]:
    """把任意工具返回归一为合法 tool/result（错误只按 code 渲染）。"""
    lang = _lang(locale)
    if not isinstance(result, dict):
        result = {}
    ok = result.get("ok") is True
    tool = str(result.get("tool") or name)
    if not ok:
        error = result.get("error") if isinstance(result.get("error"), dict) else {}
        code = str(error.get("code") or "RTC_ERROR").upper()
        message = i18n.render_error(code, locale=lang)
        return {"ok": False, "tool": tool, "error": {"code": code, "message": message}}
    clean: dict[str, Any] = {"ok": True, "tool": tool}
    for key in _TOOL_RESULT_KEYS - {"ok", "tool", "error"}:
        if key in result and result[key] is not None:
            clean[key] = copy.deepcopy(result[key])
    clean.setdefault("code", "OK")
    clean.setdefault("message", i18n.render("OK", locale=lang))
    return clean


class ConversationEngine:
    def __init__(
        self,
        *,
        tools: ToolRegistry,
        llm: LLMClient,
        memory: MemoryStore | None = None,
        log: EventLog | None = None,
        log_dir: Path | str | None = None,
        config: EngineConfig | None = None,
        locale: str = i18n.DEFAULT_LOCALE,
    ) -> None:
        if log is None and log_dir is None:
            raise ValueError("需要提供 log 或 log_dir")
        self.tools = tools
        self.llm = llm
        self.memory = memory
        self.log = log
        self.log_dir = Path(log_dir).expanduser().resolve() if log_dir is not None else None
        self.config = config or EngineConfig()
        self.locale = locale

    def _log_for(self, conversation_id: str) -> EventLog:
        if self.log is not None:
            return self.log
        assert self.log_dir is not None
        self.log_dir.mkdir(parents=True, exist_ok=True)
        return EventLog(log_path_for(self.log_dir, conversation_id))

    def _step_llm(
        self,
        messages: list[dict[str, Any]],
        *,
        log: EventLog,
        turn_id: str,
        cancel: Any,
        on_delta: Callable[[str], None] | None,
    ) -> LLMEvent:
        text_parts: list[str] = []

        def deliver(piece: str) -> None:
            text_parts.append(piece)
            log.append("assistant.delta", {"turnId": turn_id, "text": piece})
            if on_delta is not None:
                on_delta(piece)

        final: LLMEvent | None = None
        for event in self.llm.stream(
            messages,
            self.tools.schemas(),
            cancel=cancel,
            on_delta=deliver,
        ):
            if event.kind == "done":
                final = event
        if final is None:
            raise LLMError("EMPTY_RESPONSE", "LLM EMPTY_RESPONSE")
        final.text = "".join(text_parts)
        return final

    def _invoke_tool(
        self,
        name: str,
        args: Any,
        *,
        uid: str,
        locale: str,
        turn_id: str,
        call_id: str,
    ) -> dict[str, Any]:
        lang = _lang(locale)
        key: str | None = None
        if name in WRITE_TOOLS:
            # 同一 tool_call_id 重试命中缝 B 幂等缓存，避免重复写入
            key = f"conv-{turn_id}-{call_id}"
        try:
            if not isinstance(args, dict):
                raise ToolValidationError("INVALID_ARGUMENT", "args 必须是 JSON 对象", {})
            raw = self.tools.call(name, args, uid=uid, locale=lang, idempotency_key=key)
        except ToolValidationError as exc:
            raw = {"ok": False, "tool": name, "error": {"code": exc.code, "message": str(exc)}}
        except RtcContractError as exc:
            raw = {"ok": False, "tool": name, "error": {"code": exc.code, "message": exc.message}}
        except Exception:  # noqa: BLE001 - 工具面兜底，绝不泄漏裸异常
            raw = {"ok": False, "tool": name, "error": {"code": "RTC_ERROR", "message": ""}}
        return normalize_tool_result(name, raw, locale=lang)

    def run_turn(
        self,
        uid: str,
        conversation_id: str,
        user_text: str,
        *,
        locale: str | None = None,
        cancel: Any = None,
        on_delta: Callable[[str], None] | None = None,
    ) -> TurnResult:
        """执行一轮对话；所有模型可见内容先落日志，再以日志投影作为请求上下文。"""
        lang = _lang(locale or self.locale)
        log = self._log_for(conversation_id)
        first_seq = log.last_seq + 1
        turn_id = uuid.uuid4().hex
        log.append(
            "turn.start",
            {
                "turnId": turn_id,
                "uid": uid,
                "conversationId": conversation_id,
                "userText": user_text,
                "locale": lang,
            },
        )
        memory_ctx = (
            self.memory.build_context(uid, user_text, max_recall=self.config.max_recall, max_chars=self.config.max_memory_chars)
            if self.memory is not None
            else {"resident": [], "recalled": [], "prompt": ""}
        )
        system_text = _system_prompt(lang, str(memory_ctx.get("prompt") or ""))
        surface = log.project_surface()
        if not surface["messages"] or surface["messages"][0].get("role") != "system" or surface["messages"][0].get("content") != system_text:
            log.append_message("system", system_text, source="system+memory", turn_id=turn_id)
        log.append_message("user", user_text, source="user", turn_id=turn_id)

        steps = 0
        retry_failures = 0
        status = "completed"
        answer = ""
        usage: dict[str, Any] = {}

        while steps < self.config.max_steps:
            steps += 1
            messages = log.project_surface()["messages"]
            try:
                done = self._step_llm(messages, log=log, turn_id=turn_id, cancel=cancel, on_delta=on_delta)
            except LLMError as exc:
                log.append("error", {"turnId": turn_id, "step": steps, "phase": "llm", "code": exc.code})
                if (
                    exc.code in RETRYABLE_LLM_CODES
                    and retry_failures < self.config.max_retry_failures
                    and not _cancelled(cancel)
                ):
                    retry_failures += 1
                    steps -= 1  # 重试不消耗 step 预算，但消耗可重试失败预算
                    # #343：优先遵循 Retry-After，否则指数退避；退避可注入避免测试真实等待
                    delay = exc.retry_after
                    if delay is None:
                        delay = min(self.config.retry_delay * (2 ** (retry_failures - 1)), self.config.retry_backoff_cap)
                    if delay > 0:
                        self.config.sleep_fn(delay)
                    continue
                status = "aborted" if exc.code == "ABORTED" else "llm_error"
                answer = _fallback_text(exc.code, lang)
                break

            usage = dict(done.usage or usage)
            assistant_content = done.text or None
            log.append_message(
                "assistant",
                assistant_content,
                tool_calls=done.tool_calls or None,
                source="model",
                turn_id=turn_id,
            )
            if not done.tool_calls:
                answer = done.text
                status = "completed"
                break

            retryable_tool = False
            for call in done.tool_calls:
                name = str(call.get("name") or "")
                call_id = str(call.get("id") or uuid.uuid4().hex)
                args = call.get("arguments")
                log.append(
                    "tool.call",
                    {"turnId": turn_id, "toolCallId": call_id, "name": name, "arguments": args},
                )
                result = self._invoke_tool(
                    name, args, uid=uid, locale=lang, turn_id=turn_id, call_id=call_id
                )
                error_code = str((result.get("error") or {}).get("code") or "")
                if not result.get("ok") and error_code in RETRYABLE_TOOL_CODES:
                    retryable_tool = True
                log.append(
                    "tool.result",
                    {"turnId": turn_id, "toolCallId": call_id, "name": name, "result": result},
                )
                log.append_message(
                    "tool",
                    json.dumps(result, ensure_ascii=False, separators=(",", ":")),
                    tool_call_id=call_id,
                    name=name,
                    source="tool",
                    turn_id=turn_id,
                )
            if retryable_tool:
                retry_failures += 1
                if retry_failures > self.config.max_retry_failures:
                    status = "retry_budget_exceeded"
                    answer = _fallback_text(status, lang)
                    break
        else:
            status = "step_limit"
            answer = _fallback_text(status, lang)

        log.append(
            "turn.end",
            {
                "turnId": turn_id,
                "status": status,
                "text": answer,
                "steps": steps,
                "retryFailures": retry_failures,
                "usage": usage,
            },
        )
        events = [e for e in log.iter_events() if int(e["seq"]) >= first_seq]
        return TurnResult(
            uid=uid,
            conversation_id=conversation_id,
            turn_id=turn_id,
            status=status,
            text=answer,
            steps=steps,
            retry_failures=retry_failures,
            usage=usage,
            memory_injected={
                "resident": [i.get("id") for i in memory_ctx.get("resident", [])],
                "recalled": [i.get("id") for i in memory_ctx.get("recalled", [])],
            },
            events=events,
            log_path=str(log.path),
        )
