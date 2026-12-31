"""导出端点测试：/api/export/data.md 与 /api/memory/export（2026-09-30 SDD 数据导出的 Python 移植）。

不依赖 app.py 接线，走 registry.dispatch；下载响应以 handlers.Download 形态返回，
覆盖：路由存在、active 口径渲染、时区归日、仅本人数据、无密钥泄漏、下载头与格式。
"""

from __future__ import annotations

import json
import tempfile
import unittest
from datetime import datetime, timezone
from pathlib import Path

from gateway.config import GatewayConfig
from gateway.conversation.log import EventLog, log_path_for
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
        self.assertIn("### 我的会话（创建于 2026-12-", text)
        self.assertIn("**用户** · ", text)
        self.assertIn(f"{UID1} 的问题", text)
        self.assertIn("**助手** · ", text)
        self.assertIn("今天是晴天", text)
        self.assertNotIn("SYSTEM-SECRET-PROMPT", text)
        self.assertNotIn("tool", text)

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


if __name__ == "__main__":
    unittest.main()
