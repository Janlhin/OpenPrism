"""对话引擎、只追加会话日志、BYOK LLM 与记忆注入测试（本地 mock HTTP 服务）。"""

from __future__ import annotations

import copy
import json
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, Callable
from unittest.mock import patch

from gateway import i18n
from gateway.conversation import log as log_mod
from gateway.conversation.engine import ConversationEngine, EngineConfig, _system_prompt, normalize_tool_result
from gateway.conversation.llm import LLMClient, LLMConfig, LLMError, iter_sse_events, to_openai_tools
from gateway.conversation.log import EventLog, project_surface
from gateway.conversation.memory import MemoryStore, keywords
from gateway.db import GatewayDB
from gateway.rtc_client import RtcClient
from gateway.tools import TOOL_SCHEMAS, ToolRegistry
from gateway.tests.helpers import MockRtcServer

HandlerFn = Callable[[dict[str, Any]], tuple[str, Any]]


def sse_frame(payload: dict[str, Any] | str) -> bytes:
    raw = payload if isinstance(payload, str) else json.dumps(payload, ensure_ascii=False, separators=(",", ":"))
    return f"data: {raw}\n\n".encode("utf-8")


def sse_response(events: list[dict[str, Any] | str], *, done: bool = True) -> bytes:
    out = b"".join(sse_frame(e) for e in events)
    return out + (b"data: [DONE]\n\n" if done else b"")


def delta_chunk(text: str | None = None, tool_calls: list[dict[str, Any]] | None = None) -> dict[str, Any]:
    delta: dict[str, Any] = {}
    if text is not None:
        delta["content"] = text
    if tool_calls is not None:
        delta["tool_calls"] = tool_calls
    return {"choices": [{"index": 0, "delta": delta, "finish_reason": None}]}


def tool_call_fragments(call_id: str, name: str, arguments: str) -> list[dict[str, Any]]:
    """把一次 tool_call 切成多片，模拟 OpenAI 流式增量参数。"""
    mid = max(1, len(arguments) // 2)
    return [
        delta_chunk(tool_calls=[{"index": 0, "id": call_id, "type": "function",
                                 "function": {"name": name, "arguments": arguments[:mid]}}]),
        delta_chunk(tool_calls=[{"index": 0, "function": {"arguments": arguments[mid:]}}]),
    ]


class MockLLMServer:
    """本地 OpenAI 兼容 /chat/completions mock（支持 SSE 与 HTTP 错误）。"""

    def __init__(self, handler: HandlerFn) -> None:
        self.requests: list[dict[str, Any]] = []
        self._handler = handler
        outer = self

        class MockHandler(BaseHTTPRequestHandler):
            def do_POST(self) -> None:
                length = int(self.headers.get("Content-Length") or 0)
                raw = self.rfile.read(length) if length else b"{}"
                try:
                    body = json.loads(raw.decode("utf-8"))
                except ValueError:
                    body = {}
                outer.requests.append(body)
                try:
                    kind, payload = outer._handler(body)
                except Exception as exc:  # noqa: BLE001
                    kind, payload = "json", (500, {"error": {"code": str(exc)}})
                if kind == "sse":
                    data = payload if isinstance(payload, bytes) else sse_response(payload)
                    ctype = "text/event-stream; charset=utf-8"
                    status = 200
                else:
                    status, obj = payload
                    data = json.dumps(obj, ensure_ascii=False).encode("utf-8")
                    ctype = "application/json; charset=utf-8"
                self.send_response(status)
                self.send_header("Content-Type", ctype)
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                try:
                    self.wfile.write(data)
                except OSError:
                    pass  # 客户端超时/取消后关闭连接

            def log_message(self, fmt: str, *args: Any) -> None:
                pass

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), MockHandler)
        self.server.daemon_threads = True
        self.url = f"http://127.0.0.1:{self.server.server_address[1]}"
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)

    def __enter__(self) -> "MockLLMServer":
        self.thread.start()
        return self

    def __exit__(self, *args: object) -> None:
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=3)


def make_llm(url: str, **kwargs: Any) -> LLMClient:
    return LLMClient(LLMConfig(base_url=url, api_key="sk-byok-test", model="test-model", **kwargs))


def make_engine(
    llm_url: str,
    rtc_url: str,
    data_dir: Path,
    *,
    config: EngineConfig | None = None,
    with_memory: bool = True,
) -> tuple[ConversationEngine, MemoryStore, GatewayDB]:
    db = GatewayDB(data_dir / "gateway.db")
    memory = MemoryStore(db)
    tools = ToolRegistry(RtcClient(rtc_url, data_dir=data_dir))
    engine = ConversationEngine(
        tools=tools,
        llm=make_llm(llm_url),
        memory=memory if with_memory else None,
        log_dir=data_dir / "logs",
        config=config,
    )
    return engine, memory, db


class LLMClientTest(unittest.TestCase):
    def test_sse_utf8_incremental_split(self) -> None:
        """按 1 字节切分 SSE 流，多字节 UTF-8 字符跨 chunk 不损坏。"""
        text = "提醒：明天下午三点交报表 ✅ 早上好"
        with MockLLMServer(lambda _b: ("sse", [delta_chunk(text), {"choices": [{"delta": {}, "finish_reason": "stop"}]}])) as srv:
            client = make_llm(srv.url)
            deltas: list[str] = []
            events = list(client.stream([{"role": "user", "content": "hi"}], chunk_size=1, on_delta=deltas.append))
        self.assertEqual("".join(deltas), text)
        self.assertEqual(len(events), 2)
        self.assertEqual(events[-1].kind, "done")
        self.assertEqual(events[-1].finish_reason, "stop")
        self.assertTrue(srv.requests[0]["stream"])
        self.assertEqual(srv.requests[0]["messages"], [{"role": "user", "content": "hi"}])

    def test_iter_sse_events_handles_comments_and_split_data(self) -> None:
        raw = (b": keepalive\n\n" + b"data: {\"choices\":[{\"delta\":{\"content\":\"\xe6\x8f\x90\"}}]}\n\n"
               + b"data: [DONE]\n\n")
        chunks = [raw[i : i + 3] for i in range(0, len(raw), 3)]
        out = [e for e in iter_sse_events(chunks) if isinstance(e, dict)]
        self.assertEqual(len(out), 1)
        self.assertEqual(out[0]["choices"][0]["delta"]["content"], "提")

    def test_error_normalization_codes(self) -> None:
        cases = [
            ((401, {"error": {"code": "invalid_api_key"}}), "AUTH"),
            ((402, {"error": {"code": "insufficient_quota"}}), "QUOTA"),
            ((429, {"error": {"code": "rate_limit_exceeded"}}), "RATE_LIMIT"),
            ((503, {"error": {"code": "overloaded"}}), "SERVER"),
            ((400, {"error": {"code": "quota_exceeded"}}), "QUOTA"),
        ]
        for (status, body), expected in cases:
            with self.subTest(expected=expected, status=status):
                with MockLLMServer(lambda _b, s=status, p=body: ("json", (s, p))) as srv:
                    with self.assertRaises(LLMError) as ctx:
                        make_llm(srv.url).complete([{"role": "user", "content": "x"}])
                    self.assertEqual(ctx.exception.code, expected)
        self.assertEqual(LLMError("TIMEOUT").code, "TIMEOUT")
        self.assertEqual(LLMError("TRANSPORT").code, "TRANSPORT")
        self.assertEqual(LLMError("EMPTY_RESPONSE").code, "EMPTY_RESPONSE")
        self.assertEqual(LLMError("ABORTED").code, "ABORTED")

    def test_empty_response_and_complete(self) -> None:
        with MockLLMServer(lambda _b: ("json", (200, {"choices": []}))) as srv:
            with self.assertRaises(LLMError) as ctx:
                make_llm(srv.url).complete([{"role": "user", "content": "x"}])
            self.assertEqual(ctx.exception.code, "EMPTY_RESPONSE")
        with MockLLMServer(lambda _b: ("json", (200, {"choices": [{"message": {"role": "assistant", "content": "好的"}}]}))) as srv:
            event = make_llm(srv.url).complete([{"role": "user", "content": "x"}])
        self.assertEqual(event.text, "好的")

    def test_stream_aborted(self) -> None:
        cancel = threading.Event()
        cancel.set()
        with MockLLMServer(lambda _b: ("sse", [delta_chunk("未应输出")])) as srv:
            with self.assertRaises(LLMError) as ctx:
                list(make_llm(srv.url).stream([{"role": "user", "content": "x"}], cancel=cancel))
        self.assertEqual(ctx.exception.code, "ABORTED")
        self.assertEqual(len(srv.requests), 0)

    def test_stream_cancel_mid_flight(self) -> None:
        cancel = threading.Event()

        def on_delta(_piece: str) -> None:
            cancel.set()

        with MockLLMServer(lambda _b: ("sse", [delta_chunk("第一段"), delta_chunk("第二段")])) as srv:
            with self.assertRaises(LLMError) as ctx:
                list(make_llm(srv.url).stream([{"role": "user", "content": "x"}], cancel=cancel, on_delta=on_delta))
        self.assertEqual(ctx.exception.code, "ABORTED")

    def test_timeout_and_transport_normalization(self) -> None:
        import time

        with MockLLMServer(lambda _b: (time.sleep(0.6), ("sse", [delta_chunk("late")]))[1]) as srv:
            with self.assertRaises(LLMError) as ctx:
                make_llm(srv.url, timeout=0.15).complete([{"role": "user", "content": "x"}])
        self.assertEqual(ctx.exception.code, "TIMEOUT")
        import urllib.error

        def broken_urlopen(_req: Any, timeout: float = 5.0) -> Any:
            raise urllib.error.URLError("connection refused")

        client = LLMClient(LLMConfig(base_url="http://127.0.0.1:1", api_key="sk-test", model="m"), urlopen=broken_urlopen)
        with self.assertRaises(LLMError) as ctx2:
            client.complete([{"role": "user", "content": "x"}])
        self.assertEqual(ctx2.exception.code, "TRANSPORT")

    def test_openai_tools_conversion(self) -> None:
        with MockRtcServer() as rtc:
            schemas = ToolRegistry(RtcClient(rtc.url, data_dir=Path(tempfile.mkdtemp()))).schemas()
            converted = to_openai_tools(schemas)
        self.assertEqual(len(converted), 8)
        self.assertTrue(all(t["type"] == "function" for t in converted))
        self.assertNotIn("requiresIdempotencyKey", converted[0]["function"])


class EventLogTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.path = Path(self.tmp.name) / "conv.jsonl"
        self.clock = iter(range(1000, 2000))
        self.log = EventLog(self.path, clock=lambda: next(self.clock))

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def test_seq_monotonic_and_jsonl_single_line(self) -> None:
        for i in range(5):
            ev = self.log.append("turn.start", {"i": i})
            self.assertEqual(ev["seq"], i + 1)
        lines = self.path.read_text(encoding="utf-8").splitlines()
        self.assertEqual(len(lines), 5)
        self.assertTrue(all(len(json.loads(line)) == 4 for line in lines))
        self.assertEqual(self.log.last_seq, 5)
        self.assertEqual(project_surface(self.log.iter_events())["seq"], 5)

    def test_corrupt_tail_tolerated_and_repaired(self) -> None:
        self.log.append_message("system", "sys")
        self.log.append_message("user", "你好")
        with self.path.open("ab") as f:
            f.write(b'{"seq":3,"type":"message.add","payload":{"message":{"role":"user","content":"\xe5\x8d\x8a')  # 半截 UTF-8 + 半截 JSON
        replay = EventLog(self.path)
        self.assertEqual(replay.dropped, 1)
        surf = replay.project_surface()
        self.assertEqual([m["content"] for m in surf["messages"]], ["sys", "你好"])
        self.assertEqual(surf["seq"], 2)
        ev = replay.append("turn.end", {"status": "completed"})
        self.assertEqual(ev["seq"], 3)
        fresh = EventLog(self.path)
        self.assertEqual(fresh.dropped, 0)
        self.assertEqual(fresh.last_seq, 3)
        self.assertEqual(len(fresh.project_surface()["messages"]), 2)
        self.assertTrue(all(json.loads(line) for line in self.path.read_text(encoding="utf-8").splitlines()))

    def test_projection_reconstructs_model_surface(self) -> None:
        self.log.append("turn.start", {"turnId": "t1", "userText": "hi"})
        self.log.append_message("system", "rules", source="system+memory", turn_id="t1")
        self.log.append_message("user", "hi", source="user", turn_id="t1")
        self.log.append("assistant.delta", {"turnId": "t1", "text": "ok"})
        self.log.append_message("assistant", "ok", tool_calls=[{"id": "c1", "name": "rtc_status", "arguments": {}}], turn_id="t1")
        self.log.append("tool.call", {"turnId": "t1", "toolCallId": "c1", "name": "rtc_status"})
        self.log.append("tool.result", {"turnId": "t1", "result": {"ok": True}})
        self.log.append_message("tool", '{"ok":true}', tool_call_id="c1", name="rtc_status", turn_id="t1")
        self.log.append("turn.end", {"turnId": "t1", "status": "completed", "text": "ok"})
        surf = self.log.project_surface()
        self.assertEqual([m["role"] for m in surf["messages"]], ["system", "user", "assistant", "tool"])
        self.assertEqual(surf["messages"][2]["tool_calls"][0]["id"], "c1")
        self.assertEqual(surf["messages"][3]["tool_call_id"], "c1")
        self.assertEqual(surf["turns"][0]["status"], "completed")
        self.assertEqual(surf["turns"][0]["startSeq"], 1)
        self.assertIsNotNone(surf["turns"][0]["endSeq"])

    def test_iter_events_min_seq_and_incremental_projection(self) -> None:
        for i in range(4):
            self.log.append_message("user", f"消息{i}")
        self.assertEqual(
            list(self.log.iter_events(min_seq=3)),
            [e for e in self.log.iter_events() if e["seq"] >= 3],
        )
        first = next(self.log.iter_events(min_seq=3))
        first["payload"]["message"]["content"] = "已篡改"
        self.assertEqual(self.log.project_surface()["messages"][2]["content"], "消息2")
        # 模拟外部追加后，增量投影仍与完整重放一致
        line = json.dumps(
            {"seq": 5, "ts": 1000, "type": "message.add", "payload": {"message": {"role": "user", "content": "外部"}}},
            ensure_ascii=False,
        )
        with self.path.open("ab") as f:
            f.write((line + "\n").encode("utf-8"))
        with patch.object(log_mod, "_apply_event", wraps=log_mod._apply_event) as apply_spy:
            self.log.append("turn.end", {"status": "completed"})
        self.assertEqual(apply_spy.call_count, 2)
        self.assertEqual(self.log.project_surface(), project_surface(self.log.iter_events()))


class MemoryTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.db = GatewayDB(Path(self.tmp.name) / "gateway.db")
        self.memory = MemoryStore(self.db)

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def test_resident_block_and_keyword_recall(self) -> None:
        self.memory.add("u1", "用户偏好中文回执", kind="resident", topic="profile", importance=10)
        self.memory.add("u1", "每周五交报表", kind="fact", topic="报表 截止", importance=3)
        self.memory.add("u1", "喜欢晨跑", kind="fact", topic="运动", importance=1)
        self.memory.add("u2", "用户 prefers English", kind="fact", topic="profile")
        ctx = self.memory.build_context("u1", "提醒我交报表")
        self.assertEqual(len(ctx["resident"]), 1)
        self.assertEqual(len(ctx["recalled"]), 1)
        self.assertEqual(ctx["recalled"][0]["content"], "每周五交报表")
        self.assertIn("用户偏好中文回执", ctx["prompt"])
        self.assertIn("每周五交报表", ctx["prompt"])
        self.assertNotIn("喜欢晨跑", ctx["prompt"])
        self.assertNotIn("prefers English", ctx["prompt"])
        self.assertIn("交报", keywords("提醒我交报表"))

    def test_no_fabrication_and_status_archived(self) -> None:
        empty = self.memory.build_context("u1", "随便问问")
        self.assertEqual(empty["prompt"], "")
        item = self.memory.add("u1", "对坚果过敏", kind="fact", topic="健康")
        self.assertTrue(self.memory.set_status("u1", item["id"], "archived"))
        self.assertEqual(self.memory.build_context("u1", "健康 过敏")["prompt"], "")
        self.assertFalse(self.memory.set_status("u1", "missing", "archived"))


class ConversationEngineTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.data = Path(self.tmp.name)

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def test_full_turn_tool_call_and_log_replay_consistency(self) -> None:
        """SSE 流式 -> 受控工具 -> 缝 B -> 网关文案；日志完整重建模型所见。"""
        with MockRtcServer() as rtc:
            def llm_handler(body: dict[str, Any]) -> tuple[str, Any]:
                if len(llm_outer.requests) == 1:
                    args = json.dumps({"title": "交报表", "when": "明天下午三点"}, ensure_ascii=False)
                    return "sse", tool_call_fragments("call-1", "rtc_create", args)
                return "sse", [delta_chunk("已按要求创建提醒。")]

            llm_outer = MockLLMServer(llm_handler)
            with llm_outer:
                engine, memory, _db = make_engine(llm_outer.url, rtc.url, self.data)
                memory.add("u1", "用户偏好中文回执", kind="resident", topic="profile")
                memory.add("u1", "报表通常在周五提交", kind="fact", topic="报表")
                deltas: list[str] = []
                result = engine.run_turn("u1", "c1", "明天下午三点提醒我交报表", on_delta=deltas.append)
                self.assertTrue(result.ok)
                self.assertEqual(result.text, "已按要求创建提醒。")
                self.assertEqual("".join(deltas), "已按要求创建提醒。")
                self.assertEqual(result.steps, 2)
                self.assertEqual(len(result.memory_injected["resident"]), 1)
                self.assertEqual(len(result.memory_injected["recalled"]), 1)
                # 缝 B 只收到 create，带引擎确定性幂等键，不含裸 ISO / --now
                self.assertEqual([r["body"]["command"] for r in rtc.requests], ["create"])
                self.assertEqual(rtc.requests[0]["body"]["idempotencyKey"], f"conv-{result.turn_id}-call-1")
                self.assertNotIn("2026-12-31T", json.dumps(rtc.requests[0]["body"], ensure_ascii=False))
                # 模型看到的消息与重放投影逐字一致
                log = EventLog(result.log_path)
                surf = log.project_surface()
                self.assertEqual(surf["messages"][:4], llm_outer.requests[1]["messages"])
                self.assertEqual([m["role"] for m in surf["messages"]], ["system", "user", "assistant", "tool", "assistant"])
                self.assertIn("用户偏好中文回执", surf["messages"][0]["content"])
                self.assertIn("报表通常在周五提交", surf["messages"][0]["content"])
                tool_msg = json.loads(surf["messages"][3]["content"])
                self.assertTrue(tool_msg["ok"])
                self.assertEqual(tool_msg["message"], i18n.render("CREATED", tool_msg["params"], locale="zh"))
                self.assertEqual(surf["turns"][0]["status"], "completed")

    def test_tool_failure_normalized_and_model_can_recover(self) -> None:
        """非法工具参数/禁裸 ISO 归一为合法 tool/result，模型据错误继续。"""
        with MockRtcServer() as rtc:
            def llm_handler(_body: dict[str, Any]) -> tuple[str, Any]:
                idx = len(llm_outer.requests)
                if idx == 1:
                    args = json.dumps({"title": "交报表", "when": "2026-12-31T15:00:00+08:00"}, ensure_ascii=False)
                    return "sse", tool_call_fragments("call-bad", "rtc_create", args)
                if idx == 2:
                    args = json.dumps({"name": "rtc.py --now"}, ensure_ascii=False)
                    return "sse", tool_call_fragments("call-unknown", "rtc.py --now", args)
                return "sse", [delta_chunk("请改用自然语言描述时间。")]

            llm_outer = MockLLMServer(llm_handler)
            with llm_outer:
                engine, _m, _db = make_engine(llm_outer.url, rtc.url, self.data, with_memory=False)
                result = engine.run_turn("u1", "c2", "提醒交报表")
                self.assertTrue(result.ok)
                self.assertEqual(len(rtc.requests), 0)  # 受控校验在缝 B 之前拦下
                surf = EventLog(result.log_path).project_surface()
                first = json.loads(surf["messages"][3]["content"])
                second = json.loads(surf["messages"][5]["content"])
                self.assertFalse(first["ok"])
                self.assertEqual(first["error"]["code"], "RAW_ISO_NOT_ALLOWED")
                self.assertEqual(first["error"]["message"], i18n.render("RAW_ISO_NOT_ALLOWED", locale="zh"))
                self.assertFalse(second["ok"])
                self.assertEqual(second["error"]["code"], "UNKNOWN_TOOL")
                self.assertEqual(set(second.keys()), {"ok", "tool", "error"})

    def test_rtc_contract_error_does_not_leak_raw_prose(self) -> None:
        with MockRtcServer(lambda _b: (400, {"isError": True, "code": "TIME_AMBIGUOUS", "message": "RAW PROSE SECRET"})) as rtc:
            def llm_handler(_body: dict[str, Any]) -> tuple[str, Any]:
                if len(llm_outer.requests) == 1:
                    args = json.dumps({"title": "开会", "when": "下周"}, ensure_ascii=False)
                    return "sse", tool_call_fragments("c-amb", "rtc_create", args)
                return "sse", [delta_chunk("时间有歧义，请明确日期。")]

            llm_outer = MockLLMServer(llm_handler)
            with llm_outer:
                engine, _m, _db = make_engine(llm_outer.url, rtc.url, self.data, with_memory=False)
                result = engine.run_turn("u1", "c3", "下周提醒开会")
                surf = EventLog(result.log_path).project_surface()
                tool_msg = json.loads(surf["messages"][3]["content"])
                self.assertEqual(tool_msg["error"]["code"], "TIME_AMBIGUOUS")
                self.assertEqual(tool_msg["error"]["message"], i18n.render("TIME_AMBIGUOUS", locale="zh"))
                self.assertNotIn("RAW PROSE SECRET", json.dumps(surf, ensure_ascii=False))

    def test_step_budget_limit(self) -> None:
        with MockRtcServer() as rtc:
            def llm_handler(_body: dict[str, Any]) -> tuple[str, Any]:
                args = json.dumps({"scope": "today"}, ensure_ascii=False)
                return "sse", tool_call_fragments(f"call-{len(llm_outer.requests)}", "rtc_status", args)

            llm_outer = MockLLMServer(llm_handler)
            with llm_outer:
                engine, _m, _db = make_engine(
                    llm_outer.url, rtc.url, self.data,
                    config=EngineConfig(max_steps=2, max_retry_failures=3), with_memory=False,
                )
                result = engine.run_turn("u1", "c4", "查看状态")
                self.assertEqual(result.status, "step_limit")
                self.assertEqual(result.steps, 2)
                self.assertEqual(len(rtc.requests), 2)
                self.assertIn("上限", result.text)

    def test_retry_budget_on_retryable_llm_errors(self) -> None:
        with MockRtcServer() as rtc:
            def llm_handler(_body: dict[str, Any]) -> tuple[str, Any]:
                if len(llm_outer.requests) <= 3:
                    return "json", (429, {"error": {"code": "rate_limit_exceeded"}})
                return "sse", [delta_chunk("恢复成功")]

            llm_outer = MockLLMServer(llm_handler)
            with llm_outer:
                engine, _m, _db = make_engine(
                    llm_outer.url, rtc.url, self.data,
                    config=EngineConfig(max_steps=3, max_retry_failures=2), with_memory=False,
                )
                result = engine.run_turn("u1", "c5", "你好")
                self.assertEqual(result.status, "llm_error")
                self.assertEqual(result.retry_failures, 2)
                self.assertEqual(len(llm_outer.requests), 3)
                self.assertEqual(result.text, _fallback_zh_rate())
                errors = [e for e in result.events if e["type"] == "error"]
                self.assertEqual([e["payload"]["code"] for e in errors], ["RATE_LIMIT", "RATE_LIMIT", "RATE_LIMIT"])

    def test_retry_budget_on_retryable_tool_errors(self) -> None:
        with MockRtcServer(lambda _b: (503, {"isError": True, "code": "RTC_UNREACHABLE", "message": "boom"})) as rtc:
            def llm_handler(_body: dict[str, Any]) -> tuple[str, Any]:
                return "sse", tool_call_fragments(f"call-{len(llm_outer.requests)}", "rtc_status", "{}")

            llm_outer = MockLLMServer(llm_handler)
            with llm_outer:
                engine, _m, _db = make_engine(
                    llm_outer.url, rtc.url, self.data,
                    config=EngineConfig(max_steps=5, max_retry_failures=1), with_memory=False,
                )
                result = engine.run_turn("u1", "c6", "查看状态")
                self.assertEqual(result.status, "retry_budget_exceeded")
                self.assertEqual(result.retry_failures, 2)

    def test_engine_cancel_aborts_turn(self) -> None:
        cancel = threading.Event()
        with MockRtcServer() as rtc:
            with MockLLMServer(lambda _b: ("sse", [delta_chunk("半句"), delta_chunk("后半句")])) as llm:
                engine, _m, _db = make_engine(llm.url, rtc.url, self.data, with_memory=False)
                result = engine.run_turn("u1", "c-cancel", "你好", cancel=cancel, on_delta=lambda _p: cancel.set())
        self.assertEqual(result.status, "aborted")
        self.assertEqual(result.text, "请求已取消。")
        self.assertEqual([e["payload"]["code"] for e in result.events if e["type"] == "error"], ["ABORTED"])

    def test_auth_error_stops_without_retry(self) -> None:
        with MockRtcServer() as rtc:
            with MockLLMServer(lambda _b: ("json", (401, {"error": {"code": "invalid_api_key"}}))) as llm:
                engine, _m, _db = make_engine(llm.url, rtc.url, self.data, with_memory=False)
                result = engine.run_turn("u1", "c7", "你好")
                self.assertEqual(result.status, "llm_error")
                self.assertEqual(result.retry_failures, 0)
                self.assertEqual(len(llm.requests), 1)
                self.assertEqual(result.text, "模型服务鉴权失败，请检查 BYOK 密钥配置。")

    def test_multi_turn_and_conversation_log_isolation(self) -> None:
        with MockRtcServer() as rtc:
            with MockLLMServer(lambda _b: ("sse", [delta_chunk("收到")])) as llm:
                engine, _m, _db = make_engine(llm.url, rtc.url, self.data, with_memory=False)
                r1 = engine.run_turn("u1", "conv-../escape", "第一句", locale="en")
                r2 = engine.run_turn("u1", "conv-../escape", "第二句", locale="en")
                r3 = engine.run_turn("u1", "other", "另一会话", locale="en")
        self.assertNotEqual(r1.log_path, r3.log_path)
        self.assertTrue(Path(r1.log_path).parent.resolve() == (self.data / "logs").resolve())
        self.assertEqual(r1.log_path, r2.log_path)
        surf = EventLog(r1.log_path).project_surface()
        self.assertEqual([m["role"] for m in surf["messages"]], ["system", "user", "assistant", "user", "assistant"])
        self.assertEqual(len(surf["turns"]), 2)
        self.assertEqual(llm.requests[0]["messages"], surf["messages"][:2])
        self.assertEqual(llm.requests[1]["messages"], surf["messages"][:4])

    def test_incremental_projection_with_200_turn_history(self) -> None:
        """200 轮历史后跑一轮：投影与深拷贝次数只与新增事件相关，响应逐字段一致。"""
        def seed_history(rounds: int, path: Path) -> EventLog:
            clock = iter(range(1000, 10000))
            log = EventLog(path, clock=lambda: next(clock))
            log.append_message("system", _system_prompt("zh", ""), source="system+memory")
            for i in range(rounds):
                tid = f"t{i}"
                log.append("turn.start", {"turnId": tid, "userText": f"问题{i}"})
                log.append_message("user", f"问题{i}", source="user", turn_id=tid)
                log.append("assistant.delta", {"turnId": tid, "text": f"回答{i}"})
                log.append_message(
                    "tool", "历史结果" * 100, tool_call_id=f"c{i}", name="rtc_status", source="tool", turn_id=tid
                )
                log.append_message("assistant", f"回答{i}", source="model", turn_id=tid)
                log.append("turn.end", {"turnId": tid, "status": "completed", "text": f"回答{i}"})
            return log

        short = seed_history(2, self.data / "short.jsonl")
        long = seed_history(200, self.data / "long.jsonl")
        with MockRtcServer() as rtc, MockLLMServer(lambda _b: ("sse", [delta_chunk("新增回答")])) as llm:
            tools = ToolRegistry(RtcClient(rtc.url, data_dir=self.data))

            def run_on(log: EventLog) -> tuple[Any, dict[str, Any], int, int]:
                engine = ConversationEngine(tools=tools, llm=make_llm(llm.url), log=log)
                with patch.object(log_mod, "_apply_event", wraps=log_mod._apply_event) as apply_spy, \
                     patch("copy.deepcopy", wraps=copy.deepcopy) as copy_spy:
                    result = engine.run_turn("u1", "c-long", "新消息")
                return result, llm.requests[-1], apply_spy.call_count, copy_spy.call_count

            r_short, req_short, apply_short, copy_short = run_on(short)
            r_long, req_long, apply_long, copy_long = run_on(long)

        self.assertEqual(apply_long, apply_short)
        self.assertEqual(copy_long, copy_short)
        self.assertLessEqual(apply_long, 8)
        self.assertLessEqual(copy_long, 15)
        for field in ("status", "text", "steps", "retry_failures", "usage", "memory_injected"):
            self.assertEqual(getattr(r_long, field), getattr(r_short, field))
        self.assertEqual([e["type"] for e in r_long.events], [e["type"] for e in r_short.events])
        self.assertEqual(
            [e["payload"].get("message") for e in r_long.events if e["type"] == "message.add"],
            [e["payload"].get("message") for e in r_short.events if e["type"] == "message.add"],
        )
        # 模型实际所见与完整日志重放的前缀逐字段一致（model-visible means logged）
        long_replay = project_surface(long.iter_events())["messages"]
        short_replay = project_surface(short.iter_events())["messages"]
        self.assertEqual(req_long["messages"], long_replay[:len(req_long["messages"])])
        self.assertEqual(req_short["messages"], short_replay[:len(req_short["messages"])])

    def test_normalize_tool_result_unexpected_exception_shape(self) -> None:
        out = normalize_tool_result("rtc_ack", {"ok": True, "tool": "rtc_ack", "code": "ACKED", "raw": "secret"})
        self.assertEqual(out["code"], "ACKED")
        self.assertNotIn("raw", out)
        err = normalize_tool_result("rtc_create", None, locale="en")
        self.assertEqual(err, {"ok": False, "tool": "rtc_create", "error": {"code": "RTC_ERROR", "message": i18n.render_error("RTC_ERROR", locale="en")}})

    def test_tool_registry_exception_normalized(self) -> None:
        class BrokenTools:
            def schemas(self) -> list[dict[str, Any]]:
                return [TOOL_SCHEMAS[k] for k in sorted(TOOL_SCHEMAS)]

            def call(self, *args: Any, **kwargs: Any) -> dict[str, Any]:
                raise RuntimeError("SECRET INTERNAL TRACE")

        with MockLLMServer(lambda _b: ("sse", tool_call_fragments("c-exc", "rtc_ack", '{"windowId":"w1"}'))) as llm:
            engine = ConversationEngine(
                tools=BrokenTools(),  # type: ignore[arg-type]
                llm=make_llm(llm.url),
                log_dir=self.data / "logs",
                config=EngineConfig(max_steps=2, max_retry_failures=0),
            )
            result = engine.run_turn("u1", "c-exc", "确认")
        self.assertEqual(result.status, "retry_budget_exceeded")
        surf = EventLog(result.log_path).project_surface()
        tool_msg = json.loads(surf["messages"][3]["content"])
        self.assertEqual(tool_msg, {"ok": False, "tool": "rtc_ack", "error": {"code": "RTC_ERROR", "message": i18n.render_error("RTC_ERROR", locale="zh")}})
        self.assertNotIn("SECRET INTERNAL TRACE", json.dumps(surf, ensure_ascii=False))


def _fallback_zh_rate() -> str:
    return "模型服务请求过于频繁，请稍后再试。"


if __name__ == "__main__":
    unittest.main()
