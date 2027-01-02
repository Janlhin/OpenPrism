"""导出端点测试：/api/export/data.md 与 /api/memory/export（2026-09-30 SDD 数据导出的 Python 移植）。

不依赖 app.py 接线，走 registry.dispatch；下载响应以 handlers.Download 形态返回，
覆盖：路由存在、active 口径渲染、时区归日、仅本人数据、无密钥泄漏、下载头与格式。
"""

from __future__ import annotations

import json
import os
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from datetime import datetime, timezone
from http.server import ThreadingHTTPServer
from pathlib import Path
from typing import Any

from gateway import auth
from gateway.app import GatewayApp
from gateway.config import GatewayConfig
from gateway.conversation.engine import ConversationEngine
from gateway.conversation.log import EventLog, log_path_for, stream_events
from gateway.db import GatewayDB
from gateway.routes import dispatch, match_route
from gateway.routes.handlers import Download

UID1 = "user_export_a"
UID2 = "user_export_b"


def _ts(day: int, hour: int, minute: int = 0) -> int:
    return int(datetime(2026, 12, day, hour, minute, tzinfo=timezone.utc).timestamp() * 1000)


class ExportBaseTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.data = Path(self.tmp.name) / "data"
        self.data.mkdir(parents=True)
        self.config = GatewayConfig(host="127.0.0.1", port=0, data_dir=self.data)
        self.db = GatewayDB(self.config.db_path)
        self.deps = {"db": self.db, "rtc": None, "config": self.config, "secret": "unit-test-secret"}
        for uid in (UID1, UID2):
            self.db.insert_user(uid, uid, "salt", "hash", 1700000000000)
        self.log_dir = self.data / "conversations"

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def call(self, method: str, path: str, *, uid: str | None = UID1, body: dict | None = None):
        return dispatch(method, path, {}, body or {}, uid, self.deps)

    def seed_ledger(self, uid: str, *, category: str = "餐饮") -> None:
        self.db.append_ledger(uid, "plan", {"planId": "plan-1", "title": "早睡", "scope": "day"}, ts=_ts(30, 8))
        self.db.append_ledger(uid, "checkin", {"planId": "plan-1", "done": True}, ts=_ts(30, 22))
        self.db.append_ledger(uid, "event", {"category": category, "value": 32.5, "unit": "元", "note": "午饭"}, ts=_ts(31, 12))
        voided = self.db.append_ledger(uid, "event", {"category": "误记"}, ts=_ts(31, 13))
        self.db.void_ledger(uid, voided["seq"])

    def seed_conversation(self, uid: str, cid: str, title: str) -> None:
        self.db.insert_conversation(uid, cid, title)
        log = EventLog(log_path_for(self.log_dir, cid))
        log.append_message("system", "SYSTEM-SECRET-PROMPT")
        log.append_message("user", f"{uid} 的问题")
        log.append_message("assistant", "今天是晴天")
        log.append_message("tool", json.dumps({"ok": True}), tool_call_id="t1")

    def export_md(self, uid: str = UID1) -> Download:
        result = self.call("GET", "/api/export/data.md", uid=uid)
        assert isinstance(result, Download)
        return result


class RouteRegistrationTest(ExportBaseTest):
    def test_export_routes_registered(self) -> None:
        md = match_route("GET", "/api/export/data.md")
        memory = match_route("GET", "/api/memory/export")
        assert md is not None and memory is not None
        self.assertEqual(md[0].name, "export.dataMd")
        self.assertEqual(memory[0].name, "memory.export")

    def test_unauthenticated(self) -> None:
        for path in ("/api/export/data.md", "/api/memory/export"):
            result = self.call("GET", path, uid=None)
            self.assertIsInstance(result, tuple)
            status, body = result
            self.assertEqual(status, 401)
            self.assertEqual(body["code"], "UNAUTHORIZED")


class ExportDataMdTest(ExportBaseTest):
    def test_timeline_format_active_only(self) -> None:
        self.seed_ledger(UID1)
        self.seed_conversation(UID1, "conv-a", "我的会话")
        download = self.export_md()
        self.assertEqual(download.status, 200)
        self.assertEqual(download.content_type, "text/markdown; charset=utf-8")
        self.assertRegex(download.filename, r"^openprism-export-\d{8}\.md$")
        text = download.text
        self.assertIn("# OpenPrism 数据导出", text)
        # active 口径：生活记录按日分组，作废行不出现
        self.assertIn("### 2026-12-30 周", text)
        self.assertIn("- 08:00 建计划：早睡（今日）", text)
        self.assertIn("- 22:00 打卡 ✓ 早睡", text)
        self.assertIn("### 2026-12-31 周", text)
        self.assertIn("- 12:00 餐饮 32.5元｜午饭", text)
        self.assertNotIn("误记", text)
        # 对话只收录 user/assistant 文本轮次，system/tool 与日志内部内容不出现
        self.assertIn("## 对话记录", text)
        created_ts = self.db.list_conversations(UID1)[0]["createdTs"]
        created_date = datetime.fromtimestamp(created_ts / 1000, tz=timezone.utc).strftime("%Y-%m-%d")
        self.assertIn(f"### 我的会话（创建于 {created_date}", text)
        self.assertIn("**用户** · ", text)
        self.assertIn(f"{UID1} 的问题", text)
        self.assertIn("**助手** · ", text)
        self.assertIn("今天是晴天", text)
        self.assertNotIn("SYSTEM-SECRET-PROMPT", text)
        self.assertNotIn("tool", text)

    def test_plan_title_pass_filters_kind_in_sql(self) -> None:
        # #337：第一遍取计划标题必须带 kind="plan"，不再全量解析账本
        from unittest import mock

        self.seed_ledger(UID1)
        calls: list[dict[str, Any]] = []
        orig = self.db.iter_ledger

        def traced(uid: str, **kwargs: Any):
            calls.append(kwargs)
            return orig(uid, **kwargs)

        with mock.patch.object(self.db, "iter_ledger", traced):
            text = self.export_md().text
        self.assertEqual(len(calls), 2)
        self.assertEqual(calls[0].get("kind"), "plan")
        self.assertNotEqual(calls[1].get("kind"), "plan")
        self.assertIn("- 22:00 打卡 ✓ 早睡", text)

    def test_groups_by_user_timezone(self) -> None:
        self.db.update_user_profile(UID1, {"tz_offset_minutes": 480})
        self.db.append_ledger(UID1, "event", {"category": "夜宵"}, ts=_ts(30, 20))  # 本地 12-31 04:00
        text = self.export_md().text
        self.assertIn("（UTC+8）", text)
        self.assertIn("### 2026-12-31 周", text)
        self.assertIn("- 04:00 夜宵", text)
        self.assertNotIn("### 2026-12-30", text)

    def test_only_own_data(self) -> None:
        self.seed_ledger(UID1, category="运动")
        self.seed_conversation(UID1, "conv-a", "甲的会话")
        self.seed_ledger(UID2, category="工作")
        self.seed_conversation(UID2, "conv-b", "乙的会话")
        own = self.export_md(UID1).text
        self.assertIn("运动", own)
        self.assertIn("甲的会话", own)
        self.assertNotIn("工作", own)
        self.assertNotIn("乙的会话", own)
        other = self.export_md(UID2).text
        self.assertIn("工作", other)
        self.assertNotIn("运动", other)
        self.assertNotIn("甲的会话", other)

    def test_empty_export_placeholder(self) -> None:
        text = self.export_md().text
        self.assertNotIn("## 生活记录", text)
        self.assertNotIn("## 对话记录", text)
        self.assertIn("（还没有可导出的记录）", text)

    def test_no_model_secrets_leak(self) -> None:
        status, _ = self.call("POST", "/api/models", body={"baseURL": "https://api.example.com", "model": "m", "apiKey": "sk-export-secret"})
        self.assertEqual(status, 200)
        self.seed_ledger(UID1)
        self.seed_conversation(UID1, "conv-a", "我的会话")
        self.assertNotIn("sk-export-secret", self.export_md().text)

    def test_corrupt_log_tail_does_not_break_export(self) -> None:
        self.db.insert_conversation(UID1, "conv-a", "我的会话")
        path = log_path_for(self.log_dir, "conv-a")
        EventLog(path).append_message("user", "好问题")
        with path.open("ab") as handle:
            handle.write(b'{"broken": \n')
        self.seed_ledger(UID1)
        text = self.export_md().text
        self.assertIn("好问题", text)


class MemoryExportTest(ExportBaseTest):
    def test_memory_export_format_and_ownership(self) -> None:
        mine = self.db.insert_memory_item(UID1, "fact", "生产库是 X", topic="环境", importance=60)
        theirs = self.db.insert_memory_item(UID2, "note", "乙的私事")
        result = self.call("GET", "/api/memory/export")
        self.assertIsInstance(result, Download)
        download = result
        self.assertEqual(download.status, 200)
        self.assertEqual(download.content_type, "application/json; charset=utf-8")
        self.assertEqual(download.filename, "openprism-memory.json")
        body = json.loads(download.text)
        self.assertRegex(body["exportedAt"], r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$")
        self.assertEqual([i["id"] for i in body["items"]], [mine["id"]])
        item = body["items"][0]
        for key in ("id", "kind", "status", "topic", "content", "importance", "createdTs"):
            self.assertEqual(item[key], mine[key])
        self.assertNotIn(theirs["content"], download.text)

    def test_no_model_secrets_leak(self) -> None:
        status, _ = self.call("POST", "/api/models", body={"baseURL": "https://api.example.com", "model": "m", "apiKey": "sk-memory-secret"})
        self.assertEqual(status, 200)
        result = self.call("GET", "/api/memory/export")
        assert isinstance(result, Download)
        self.assertNotIn("sk-memory-secret", result.text)
        self.assertNotIn("api_key_enc", result.text)


class DownloadHttpTest(ExportBaseTest):
    """真实 HTTP 入口：_route 对 Download 的透传与 _send_download 的头/UTF-8 字节长度。"""

    def setUp(self) -> None:
        super().setUp()
        self.app = GatewayApp(self.config)
        self.server: ThreadingHTTPServer = self.app.make_server()
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        # addCleanup 按 LIFO 执行：先 shutdown，再 close，最后 join
        self.addCleanup(self.thread.join, 3)
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)
        self.base = f"http://127.0.0.1:{self.server.server_address[1]}"
        self.cookie = f"{auth.COOKIE_NAME}={self.app.sessions.issue(UID1)}"

    def get(self, path: str, *, with_cookie: bool = True) -> tuple[int, dict[str, str], bytes]:
        headers = {"Cookie": self.cookie} if with_cookie else {}
        req = urllib.request.Request(self.base + path, headers=headers)
        try:
            with urllib.request.urlopen(req, timeout=5) as resp:
                return resp.status, dict(resp.headers), resp.read()
        except urllib.error.HTTPError as exc:
            with exc:
                return exc.code, dict(exc.headers), exc.read()

    def test_send_download_headers_and_utf8_byte_length(self) -> None:
        self.seed_ledger(UID1, category="中文餐饮")
        self.seed_conversation(UID1, "conv-a", "我的中文会话")
        status, headers, raw = self.get("/api/export/data.md")
        self.assertEqual(status, 200)
        self.assertEqual(headers.get("Content-Type"), "text/markdown; charset=utf-8")
        self.assertRegex(headers.get("Content-Disposition", ""), r'^attachment; filename="openprism-export-\d{8}\.md"$')
        self.assertEqual(headers.get("Cache-Control"), "no-store")
        # Content-Length 必须是 UTF-8 字节数而非字符数，否则中文附件会被截断
        self.assertEqual(int(headers.get("Content-Length", "-1")), len(raw))
        self.assertGreater(len(raw), len(raw.decode("utf-8")))
        text = raw.decode("utf-8")
        self.assertIn("中文餐饮", text)
        self.assertIn("我的中文会话", text)
        self.assertTrue(text.endswith("\n"))

    def test_memory_download_headers_and_utf8_byte_length(self) -> None:
        self.db.insert_memory_item(UID1, "fact", "中文长期记忆条目", topic="环境", importance=60)
        status, headers, raw = self.get("/api/memory/export")
        self.assertEqual(status, 200)
        self.assertEqual(headers.get("Content-Type"), "application/json; charset=utf-8")
        self.assertEqual(headers.get("Content-Disposition"), 'attachment; filename="openprism-memory.json"')
        self.assertEqual(headers.get("Cache-Control"), "no-store")
        self.assertEqual(int(headers.get("Content-Length", "-1")), len(raw))
        self.assertGreater(len(raw), len(raw.decode("utf-8")))
        body = json.loads(raw.decode("utf-8"))
        self.assertEqual(body["items"][0]["content"], "中文长期记忆条目")

    def test_route_passes_download_and_rejects_unauthenticated(self) -> None:
        status, headers, raw = self.get("/api/export/data.md", with_cookie=False)
        self.assertEqual(status, 401)
        self.assertEqual(headers.get("Content-Type"), "application/json; charset=utf-8")
        self.assertEqual(json.loads(raw.decode("utf-8"))["code"], "UNAUTHORIZED")
        status, headers, raw = self.get("/api/memory/export")
        self.assertEqual(status, 200)
        self.assertIn("attachment", headers.get("Content-Disposition", ""))
        self.assertEqual(int(headers.get("Content-Length", "-1")), len(raw))


class LogPathAndStreamingTest(ExportBaseTest):
    """引擎 _log_for 与导出侧 log_path_for 映射一致；流式读取与损坏容忍。"""

    def test_engine_log_for_matches_export_log_path_for(self) -> None:
        engine = ConversationEngine(tools=None, llm=None, log_dir=self.log_dir)
        cids = ("conv-a", "../evil", "中文会话/测试", "x" * 80)
        for cid in cids:
            expected = log_path_for(self.log_dir, cid)
            log = engine._log_for(cid)
            # Windows CI 的 temp 目录可能是 8.3 短路径（RUNNER~1），engine 构造时 resolve()
            # 会得到长路径；这里验证文件名映射一致且两者指向同一文件，而非路径字符串全等。
            self.assertEqual(log.path.name, expected.name)
            log.append_message("user", f"引擎写入-{cid}")
            self.assertTrue(os.path.samefile(log.path, expected))
        self.db.insert_conversation(UID1, cids[0], "引擎会话")
        self.db.insert_conversation(UID1, cids[2], "特殊字符会话")
        text = self.export_md().text
        self.assertIn("引擎写入-conv-a", text)
        self.assertIn("引擎写入-中文会话/测试", text)

    def test_stream_events_and_iter_ledger_are_consistent(self) -> None:
        self.seed_ledger(UID1)
        self.assertEqual(list(self.db.iter_ledger(UID1, limit=100_000)), self.db.list_ledger(UID1, limit=100_000))
        cid = "conv-stream"
        self.db.insert_conversation(UID1, cid, "流式会话")
        path = log_path_for(self.log_dir, cid)
        log = EventLog(path)
        log.append_message("user", "第一条")
        log.append_message("assistant", "第二条")
        with path.open("ab") as handle:
            handle.write(b'{"broken": \n')
        events = list(stream_events(path))
        self.assertEqual([e["seq"] for e in events], [1, 2])
        self.assertEqual(list(stream_events(path, limit=1)), events[:1])
        self.assertEqual(list(stream_events(self.log_dir / "missing.jsonl")), [])


if __name__ == "__main__":
    unittest.main()
