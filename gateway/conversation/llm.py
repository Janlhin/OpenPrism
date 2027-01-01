"""OpenAI 兼容 BYOK 客户端（仅标准库 urllib）。

- 流式 SSE 解析，UTF-8 增量安全切分（任意字节边界切分多字节字符不损坏内容）；
- 错误归一为稳定 code：AUTH / QUOTA / RATE_LIMIT / SERVER / TIMEOUT /
  TRANSPORT / EMPTY_RESPONSE / ABORTED；
- 支持超时与取消（threading.Event 或 callable）。
"""

from __future__ import annotations

import codecs
import json
import socket
import time
import urllib.error
import urllib.request
from dataclasses import dataclass, field
from typing import Any, Callable, Iterable, Iterator, Mapping, Sequence

ERROR_CODES = frozenset(
    {
        "AUTH",
        "QUOTA",
        "RATE_LIMIT",
        "SERVER",
        "TIMEOUT",
        "TRANSPORT",
        "EMPTY_RESPONSE",
        "ABORTED",
    }
)

_DONE = object()


class LLMError(Exception):
    """归一后的 LLM 错误，code 稳定、message 不泄漏密钥或上游原文。"""

    def __init__(
        self,
        code: str,
        message: str | None = None,
        *,
        status: int | None = None,
        payload: Mapping[str, Any] | None = None,
        retry_after: float | None = None,
    ) -> None:
        normalized = code if code in ERROR_CODES else "SERVER"
        super().__init__(message or f"LLM {normalized}" + (f" (HTTP {status})" if status else ""))
        self.code = normalized
        self.status = status
        self.payload = dict(payload or {})
        self.retry_after = retry_after


@dataclass(frozen=True)
class LLMConfig:
    base_url: str
    api_key: str
    model: str
    timeout: float = 60.0
    temperature: float | None = None
    max_tokens: int | None = None
    headers: dict[str, str] = field(default_factory=dict)

    def __post_init__(self) -> None:
        if not str(self.api_key or "").strip():
            raise ValueError("BYOK 需要 api_key")
        if not str(self.base_url or "").strip():
            raise ValueError("需要 OpenAI 兼容 base_url")
        if not str(self.model or "").strip():
            raise ValueError("需要 model")


@dataclass
class LLMEvent:
    """流式输出事件：delta 为增量文本；done 为最终汇总（含 tool_calls）。"""

    kind: str
    text: str = ""
    tool_calls: list[dict[str, Any]] = field(default_factory=list)
    usage: dict[str, Any] = field(default_factory=dict)
    finish_reason: str | None = None


def _parse_retry_after(headers: Mapping[str, str] | None) -> float | None:
    raw = headers.get("Retry-After") if headers else None
    if raw is None:
        return None
    try:
        seconds = float(raw.strip())
    except ValueError:
        return None
    return seconds if seconds >= 0 else None


def normalize_error(
    status: int | None = None,
    body: Any = None,
    *,
    error: BaseException | None = None,
    headers: Mapping[str, str] | None = None,
) -> LLMError:
    """把 HTTP 状态、错误体或异常归一为稳定 code。"""
    if isinstance(error, LLMError):
        return error
    retry_after = _parse_retry_after(headers)
    if isinstance(error, (socket.timeout, TimeoutError)):
        return LLMError("TIMEOUT", "LLM TIMEOUT", retry_after=retry_after)
    payload = body if isinstance(body, Mapping) else {}
    err = payload.get("error") if isinstance(payload.get("error"), Mapping) else payload
    raw = " ".join(
        str(err.get(k) or "")
        for k in ("code", "type", "id", "message")
    ).lower()
    if status is not None:
        if status in (401, 403):
            return LLMError("AUTH", "LLM AUTH", status=status, payload=payload, retry_after=retry_after)
        if status == 402 or "quota" in raw or "billing" in raw or "insufficient" in raw:
            return LLMError("QUOTA", "LLM QUOTA", status=status, payload=payload, retry_after=retry_after)
        if status == 429 or "rate_limit" in raw or "rate limit" in raw:
            return LLMError("RATE_LIMIT", "LLM RATE_LIMIT", status=status, payload=payload, retry_after=retry_after)
        if status >= 500:
            return LLMError("SERVER", "LLM SERVER", status=status, payload=payload, retry_after=retry_after)
        if status >= 400:
            return LLMError("SERVER", "LLM SERVER", status=status, payload=payload, retry_after=retry_after)
    if "quota" in raw or "billing" in raw:
        return LLMError("QUOTA", "LLM QUOTA", payload=payload, retry_after=retry_after)
    if "rate_limit" in raw or "rate limit" in raw:
        return LLMError("RATE_LIMIT", "LLM RATE_LIMIT", payload=payload, retry_after=retry_after)
    if "auth" in raw or "api_key" in raw or "unauthorized" in raw:
        return LLMError("AUTH", "LLM AUTH", payload=payload, retry_after=retry_after)
    if isinstance(error, urllib.error.URLError):
        reason = error.reason
        if isinstance(reason, (socket.timeout, TimeoutError)):
            return LLMError("TIMEOUT", "LLM TIMEOUT", retry_after=retry_after)
        return LLMError("TRANSPORT", "LLM TRANSPORT", retry_after=retry_after)
    if isinstance(error, OSError):
        return LLMError("TRANSPORT", "LLM TRANSPORT", retry_after=retry_after)
    return LLMError("SERVER", "LLM SERVER", payload=payload, retry_after=retry_after)


def to_openai_tools(schemas: Sequence[Mapping[str, Any]]) -> list[dict[str, Any]]:
    """ToolRegistry schema -> OpenAI function tool（去掉网关专有注解）。"""
    result: list[dict[str, Any]] = []
    for schema in schemas:
        if schema.get("type") == "function":
            result.append(dict(schema))
            continue
        result.append(
            {
                "type": "function",
                "function": {
                    "name": schema["name"],
                    "description": str(schema.get("description") or ""),
                    "parameters": dict(schema.get("parameters") or {"type": "object", "properties": {}}),
                },
            }
        )
    return result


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


def _parse_tool_calls(raw: Sequence[Mapping[str, Any]]) -> list[dict[str, Any]]:
    """把 OpenAI tool_call（流式或非流式）归一为引擎可消费的形状。"""
    out: list[dict[str, Any]] = []
    for idx, item in enumerate(raw):
        if not isinstance(item, Mapping):
            continue
        fn = item.get("function") if isinstance(item.get("function"), Mapping) else {}
        call_id = str(item.get("id") or f"call_{idx}")
        name = str(fn.get("name") or "")
        args = fn.get("arguments")
        if isinstance(args, str):
            try:
                parsed: Any = json.loads(args) if args.strip() else {}
            except ValueError:
                parsed = args  # 交由引擎归一为合法 tool/result
        elif isinstance(args, Mapping):
            parsed = dict(args)
        else:
            parsed = {}
        out.append({"id": call_id, "type": "function", "name": name, "arguments": parsed})
    return out


def iter_sse_events(raw_chunks: Iterable[bytes]) -> Iterator[dict[str, Any]]:
    """增量 UTF-8 解码 + SSE data 行解析；多字节字符跨 chunk 安全。"""
    decoder = codecs.getincrementaldecoder("utf-8")("replace")
    buffer = ""
    data_lines: list[str] = []

    def emit_block() -> Any:
        if not data_lines:
            return None
        raw = "\n".join(data_lines)
        data_lines.clear()
        if raw.strip() == "[DONE]":
            return _DONE
        try:
            parsed = json.loads(raw)
        except ValueError as exc:
            raise LLMError("TRANSPORT", "LLM TRANSPORT") from exc
        if not isinstance(parsed, dict):
            raise LLMError("TRANSPORT", "LLM TRANSPORT")
        return parsed

    for chunk in raw_chunks:
        if not chunk:
            continue
        text = buffer + decoder.decode(chunk, final=False)
        parts = text.split("\n")
        buffer = parts.pop()
        for part in parts:
            line = part.rstrip("\r")
            if not line:
                block = emit_block()
                if block is not None:
                    yield block
            elif line.startswith(":"):
                continue
            elif line.startswith("data:"):
                data_lines.append(line[5:].lstrip(" "))
            # event: / id: / retry: 等 SSE 字段忽略
    tail = buffer + decoder.decode(b"", final=True)
    tail = tail.rstrip("\r")
    if tail.startswith("data:"):
        data_lines.append(tail[5:].lstrip(" "))
    block = emit_block()
    if block is not None:
        yield block


class LLMClient:
    def __init__(
        self,
        config: LLMConfig,
        *,
        urlopen: Callable[..., Any] | None = None,
    ) -> None:
        self.config = config
        self._urlopen = urlopen if urlopen is not None else urllib.request.urlopen

    def _request(self, messages: Sequence[Mapping[str, Any]], tools: Sequence[Mapping[str, Any]] | None, stream: bool) -> urllib.request.Request:
        body: dict[str, Any] = {
            "model": self.config.model,
            "messages": list(messages),
            "stream": stream,
        }
        if tools:
            body["tools"] = to_openai_tools(tools)
            body["tool_choice"] = "auto"
        if self.config.temperature is not None:
            body["temperature"] = self.config.temperature
        if self.config.max_tokens is not None:
            body["max_tokens"] = self.config.max_tokens
        headers = {
            "Authorization": f"Bearer {self.config.api_key}",
            "Content-Type": "application/json",
            "Accept": "text/event-stream" if stream else "application/json",
            **self.config.headers,
        }
        return urllib.request.Request(
            f"{self.config.base_url.rstrip('/')}/chat/completions",
            data=json.dumps(body, ensure_ascii=False, separators=(",", ":")).encode("utf-8"),
            headers=headers,
            method="POST",
        )

    def _open(self, req: urllib.request.Request) -> Any:
        try:
            return self._urlopen(req, timeout=self.config.timeout)
        except urllib.error.HTTPError as exc:
            try:
                raw = exc.read().decode("utf-8", errors="replace")
            finally:
                exc.close()
            try:
                parsed = json.loads(raw)
            except ValueError:
                parsed = {"message": raw[:512]}
            raise normalize_error(status=exc.code, body=parsed, headers=exc.headers) from exc
        except (urllib.error.URLError, socket.timeout, TimeoutError, OSError) as exc:
            raise normalize_error(error=exc) from exc

    @staticmethod
    def _read_chunks(
        resp: Any,
        cancel: Any,
        *,
        chunk_size: int = 512,
        deadline: float | None = None,
    ) -> Iterator[bytes]:
        while True:
            if _cancelled(cancel):
                raise LLMError("ABORTED", "LLM ABORTED")
            if deadline is not None and time.monotonic() > deadline:
                raise LLMError("TIMEOUT", "LLM TIMEOUT")
            try:
                chunk = resp.read(chunk_size)
            except (socket.timeout, TimeoutError) as exc:
                raise normalize_error(error=exc) from exc
            except OSError as exc:
                raise normalize_error(error=exc) from exc
            if not chunk:
                return
            yield chunk

    def stream(
        self,
        messages: Sequence[Mapping[str, Any]],
        tools: Sequence[Mapping[str, Any]] | None = None,
        *,
        cancel: Any = None,
        on_delta: Callable[[str], None] | None = None,
        chunk_size: int = 512,
    ) -> Iterator[LLMEvent]:
        """流式 SSE；产出 delta 事件与最终 done 事件。"""
        if _cancelled(cancel):
            raise LLMError("ABORTED", "LLM ABORTED")
        req = self._request(messages, tools, stream=True)
        deadline = time.monotonic() + float(self.config.timeout) if self.config.timeout > 0 else None
        resp = self._open(req)
        accum: dict[int, dict[str, Any]] = {}
        usage: dict[str, Any] = {}
        finish_reason: str | None = None
        saw_any = False
        try:
            chunks = self._read_chunks(resp, cancel, chunk_size=chunk_size, deadline=deadline)
            for event in iter_sse_events(chunks):
                if _cancelled(cancel):
                    raise LLMError("ABORTED", "LLM ABORTED")
                if event is _DONE:
                    break
                if event.get("error"):
                    raise normalize_error(body=event)
                if event.get("usage"):
                    usage = dict(event["usage"])
                choices = event.get("choices")
                if not isinstance(choices, list) or not choices:
                    continue
                choice = choices[0] if isinstance(choices[0], Mapping) else {}
                if choice.get("finish_reason"):
                    finish_reason = str(choice["finish_reason"])
                delta = choice.get("delta") if isinstance(choice.get("delta"), Mapping) else {}
                piece = delta.get("content")
                if isinstance(piece, str) and piece:
                    saw_any = True
                    if on_delta is not None:
                        on_delta(piece)
                    yield LLMEvent("delta", text=piece)
                fragments = delta.get("tool_calls")
                if isinstance(fragments, list):
                    for frag in fragments:
                        if not isinstance(frag, Mapping):
                            continue
                        idx = int(frag.get("index") or 0)
                        slot = accum.setdefault(idx, {"id": "", "name": "", "arguments": ""})
                        if frag.get("id"):
                            slot["id"] = str(frag["id"])
                        fn = frag.get("function") if isinstance(frag.get("function"), Mapping) else {}
                        if fn.get("name"):
                            slot["name"] += str(fn["name"])
                        if fn.get("arguments"):
                            slot["arguments"] += str(fn["arguments"])
                        saw_any = True
        finally:
            close = getattr(resp, "close", None)
            if callable(close):
                close()
        if _cancelled(cancel):
            raise LLMError("ABORTED", "LLM ABORTED")
        if not saw_any:
            raise LLMError("EMPTY_RESPONSE", "LLM EMPTY_RESPONSE")
        tool_calls = (
            _parse_tool_calls(
                [
                    {
                        "id": accum[k]["id"],
                        "function": {
                            "name": accum[k]["name"],
                            "arguments": accum[k]["arguments"],
                        },
                    }
                    for k in sorted(accum)
                ]
            )
            if accum
            else []
        )
        yield LLMEvent("done", tool_calls=tool_calls, usage=usage, finish_reason=finish_reason)

    def complete(
        self,
        messages: Sequence[Mapping[str, Any]],
        tools: Sequence[Mapping[str, Any]] | None = None,
        *,
        cancel: Any = None,
    ) -> LLMEvent:
        """非流式请求；返回与 stream 汇总一致的 done 事件。"""
        if _cancelled(cancel):
            raise LLMError("ABORTED", "LLM ABORTED")
        req = self._request(messages, tools, stream=False)
        try:
            with self._open(req) as resp:
                raw = resp.read().decode("utf-8", errors="replace")
        except (socket.timeout, TimeoutError, OSError, urllib.error.URLError) as exc:
            raise normalize_error(error=exc) from exc
        try:
            payload = json.loads(raw)
        except ValueError as exc:
            raise LLMError("EMPTY_RESPONSE", "LLM EMPTY_RESPONSE") from exc
        if not isinstance(payload, dict):
            raise LLMError("EMPTY_RESPONSE", "LLM EMPTY_RESPONSE")
        if payload.get("error"):
            raise normalize_error(body=payload)
        choices = payload.get("choices")
        if not isinstance(choices, list) or not choices:
            raise LLMError("EMPTY_RESPONSE", "LLM EMPTY_RESPONSE")
        choice = choices[0] if isinstance(choices[0], Mapping) else {}
        message = choice.get("message") if isinstance(choice.get("message"), Mapping) else {}
        text = message.get("content") or ""
        tool_calls = _parse_tool_calls(message.get("tool_calls") or [])
        if not text and not tool_calls:
            raise LLMError("EMPTY_RESPONSE", "LLM EMPTY_RESPONSE")
        return LLMEvent(
            "done",
            text=str(text),
            tool_calls=tool_calls,
            usage=dict(payload.get("usage") or {}),
            finish_reason=(str(choice["finish_reason"]) if choice.get("finish_reason") else None),
        )
