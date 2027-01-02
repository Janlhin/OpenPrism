"""缝 A 扩展路由与存量数据迁移测试（不依赖 app.py 接线）。"""

from __future__ import annotations

import hashlib
import json
import sqlite3
import tempfile
import unittest
from pathlib import Path
from typing import Any

from gateway.config import GatewayConfig
from gateway.db import GatewayDB
from gateway.migrate_legacy import migrate_legacy
from gateway.routes import ROUTES, dispatch, match_route
from gateway.routes import crypto
from gateway.rtc_client import RtcClient, RtcResponse
from gateway.tests.helpers import MockRtcServer

UID1 = "user_alpha"
UID2 = "user_beta"


class FlakyRtc(RtcClient):
    """模拟缝 B 单点失败，用于验证逐条异常隔离。"""

    def __init__(self, data_dir: Path) -> None:
        super().__init__("http://127.0.0.1:1", data_dir=data_dir)
        self.calls: list[dict[str, Any]] = []

    def call_for_uid(self, uid, command, params=None, *, idempotency_key=None, data_dir=None):
        params = dict(params or {})
        self.calls.append({"uid": uid, "command": command, "params": params, "key": idempotency_key})
        if "BAD" in str(params.get("title") or ""):
            raise RuntimeError("seam B injected failure")
        return RtcResponse("1.0", "2026b", "CREATED", {"planId": params.get("uid"), "date": "2026-12-31"}, 1, 1)


class RoutesBaseTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.data = Path(self.tmp.name) / "data"
        self.data.mkdir(parents=True)
        self.config = GatewayConfig(host="127.0.0.1", port=0, data_dir=self.data)
        self.db = GatewayDB(self.config.db_path)
        self.mock = MockRtcServer()
        self.mock.__enter__()
        self.rtc = RtcClient(self.mock.url, data_dir=self.data)
        self.deps = {"db": self.db, "rtc": self.rtc, "config": self.config, "secret": "unit-test-secret"}
        for uid, name in ((UID1, "alice"), (UID2, "bob")):
            salt = hashlib.sha256(uid.encode()).hexdigest()[:32]
            self.db.insert_user(uid, name, salt, "hash", 1700000000000)

    def tearDown(self) -> None:
        self.mock.__exit__(None, None, None)
        self.tmp.cleanup()

    def call(self, method: str, path: str, body: dict[str, Any] | None = None, *,
             uid: str | None = UID1, query: dict[str, list[str]] | None = None) -> tuple[int, Any]:
        return dispatch(method, path, query or {}, body or {}, uid, self.deps)  # type: ignore[return-value]

    def assert_no_rtc_db_written(self) -> None:
        self.assertEqual(list(self.data.rglob("rtc.db")), [])


class RouteDispatchTest(RoutesBaseTest):
    def test_registry_unmatched_and_unauthenticated(self) -> None:
        self.assertIsNone(match_route("GET", "/api/health"))
        self.assertIsNone(dispatch("GET", "/api/unknown", {}, {}, UID1, self.deps))
        status, body = self.call("GET", "/api/models", uid=None)
        self.assertEqual(status, 401)
        self.assertEqual(body["code"], "UNAUTHORIZED")
        self.assertGreaterEqual(len(ROUTES), 40)

    def test_flows_validation_void_and_ownership(self) -> None:
        status, body = self.call("POST", "/api/flows", {"category": ""})
        self.assertEqual(status, 400)
        status, body = self.call("POST", "/api/flows", {"category": "餐饮", "value": "oops"})
        self.assertEqual(status, 400)
        status, flow = self.call("POST", "/api/flows", {"category": "餐饮", "value": 32.5, "note": "午饭"})
        self.assertEqual(status, 200)
        self.assertGreater(flow["seq"], 0)
        # 他人不能作废本用户流水
        status, _ = self.call("POST", "/api/void", {"seq": flow["seq"]}, uid=UID2)
        self.assertEqual(status, 404)
        status, _ = self.call("POST", "/api/void", {"seq": flow["seq"]})
        self.assertEqual(status, 200)
        status, _ = self.call("POST", "/api/void", {"seq": flow["seq"]})
        self.assertEqual(status, 404)

    def test_panels_read_merge_archive_and_rtc_authority(self) -> None:
        self.call("POST", "/api/flows", {"category": "餐饮", "value": 10})
        self.call("POST", "/api/flows", {"category": "交通", "value": 5})
        status, panels = self.call("GET", "/api/panels")
        self.assertEqual(status, 200)
        self.assertEqual({c["category"] for c in panels["categories"]}, {"餐饮", "交通"})
        status, overview = self.call("GET", "/api/panels/overview", query={"period": ["today"], "tz": ["480"]})
        self.assertEqual(status, 200)
        self.assertEqual(overview["rtc"]["params"]["date"], "2026-12-31")
        self.assertEqual(overview["count"], 2)
        status, _ = self.call("GET", "/api/panels/overview", query={"period": ["century"]})
        self.assertEqual(status, 400)
        status, cat = self.call("GET", "/api/panels/category/餐饮", query={"period": ["today"]})
        self.assertEqual(status, 200)
        self.assertEqual(cat["count"], 1)
        status, merged = self.call("POST", "/api/panels/merge", {"from": "交通", "to": "餐饮"})
        self.assertEqual(status, 200)
        self.assertEqual(merged["moved"], 1)
        status, panels = self.call("GET", "/api/panels")
        self.assertEqual([c["category"] for c in panels["categories"]], ["餐饮"])
        status, _ = self.call("POST", "/api/panels/archive", {"name": "餐饮"})
        self.assertEqual(status, 200)
        status, progress = self.call("GET", "/api/panels/progress")
        self.assertEqual(status, 200)
        self.assertEqual(progress["voidedFlows"], 1)
        status, _ = self.call("POST", "/api/panels/unarchive", {"name": "餐饮"})
        self.assertEqual(status, 200)

    def test_notifications_ownership_and_read(self) -> None:
        from gateway.routes.store import RouteStore
        store = RouteStore(self.db)
        own = store.add_notification(UID1, "REMINDER", {"planId": "p1"})
        other = store.add_notification(UID2, "REMINDER", {"planId": "p2"})
        status, items = self.call("GET", "/api/notifications", query={"unread": ["1"]})
        self.assertEqual(status, 200)
        self.assertEqual([i["seq"] for i in items], [own["seq"]])
        status, _ = self.call("POST", "/api/notifications/read", {"seq": other["seq"]})
        self.assertEqual(status, 200)
        status, items = self.call("GET", "/api/notifications", query={"unread": ["1"]})
        self.assertEqual(len(items), 1)  # 他人通知不受影响
        status, _ = self.call("POST", "/api/notifications/read", {"all": True})
        self.assertEqual(status, 200)
        status, items = self.call("GET", "/api/notifications", query={"unread": ["1"]})
        self.assertEqual(items, [])

    def test_models_byok_encryption_and_no_plaintext(self) -> None:
        status, created = self.call("POST", "/api/models", {
            "baseURL": "https://api.example.com/v1", "apiKey": "sk-super-secret-123",
            "model": "gpt-4o", "multimodal": True,
        })
        self.assertEqual(status, 200)
        mid = created["id"]
        status, listing = self.call("GET", "/api/models")
        self.assertEqual(status, 200)
        self.assertEqual(len(listing["providers"]), 1)
        self.assertTrue(listing["providers"][0]["hasApiKey"])
        self.assertNotIn("apiKey", json.dumps(listing, ensure_ascii=False))
        self.assertNotIn("sk-super-secret-123", json.dumps(listing, ensure_ascii=False))
        with self.db.transaction() as conn:
            enc = conn.execute("SELECT api_key_enc FROM gw_model_providers WHERE id = ?", (mid,)).fetchone()[0]
        self.assertNotIn("sk-super-secret-123", enc)
        self.assertEqual(crypto.decrypt(enc, crypto.master_key(self.data, "unit-test-secret")), "sk-super-secret-123")
        status, _ = self.call("PUT", f"/api/models/{mid}/active")
        self.assertEqual(status, 200)
        status, listing = self.call("GET", "/api/models")
        self.assertEqual(listing["activeId"], mid)
        # 他人不可见/不可改
        status, _ = self.call("PUT", f"/api/models/{mid}", {"model": "hacked"}, uid=UID2)
        self.assertEqual(status, 404)
        status, _ = self.call("DELETE", f"/api/models/{mid}", uid=UID2)
        self.assertEqual(status, 404)
        status, _ = self.call("DELETE", f"/api/models/{mid}")
        self.assertEqual(status, 200)

    def test_models_validation_and_test_draft(self) -> None:
        status, _ = self.call("POST", "/api/models", {"baseURL": "ftp://bad", "model": "m"})
        self.assertEqual(status, 400)
        status, _ = self.call("POST", "/api/models", {"baseURL": "https://ok", "model": ""})
        self.assertEqual(status, 400)
        status, _ = self.call("POST", "/api/models", {"baseURL": "https://ok", "model": "m", "kind": "unknown"})
        self.assertEqual(status, 400)
        status, result = self.call("POST", "/api/models/test", {"baseURL": "https://ok", "model": "m"})
        self.assertEqual(status, 200)
        self.assertEqual(result["error"], "API_KEY_MISSING")
        status, result = self.call("POST", "/api/models/test", {
            "baseURL": "https://ok", "model": "m", "apiKey": "sk-draft"
        })
        self.assertEqual(status, 200)
        self.assertTrue(result["ok"])

    def test_widgets_crud_and_ownership(self) -> None:
        status, widget = self.call("POST", "/api/widgets", {
            "kind": "note", "title": "备忘", "payload": {"text": "hello"}
        })
        self.assertEqual(status, 200)
        wid = widget["id"]
        status, widgets = self.call("GET", "/api/widgets", query={"tz": ["480"]})
        self.assertEqual(status, 200)
        self.assertEqual(len(widgets), 1)
        self.assertEqual(widgets[0]["payload"]["text"], "hello")
        status, _ = self.call("PUT", f"/api/widgets/{wid}", {"title": "新标题"}, uid=UID2)
        self.assertEqual(status, 404)
        status, updated = self.call("PUT", f"/api/widgets/{wid}", {"title": "新标题"})
        self.assertEqual(updated["title"], "新标题")
        status, _ = self.call("DELETE", f"/api/widgets/{wid}", uid=UID2)
        self.assertEqual(status, 404)
        status, _ = self.call("DELETE", f"/api/widgets/{wid}")
        self.assertEqual(status, 200)

    def test_memory_items_crud_confirm_reject_and_clear(self) -> None:
        status, created = self.call("POST", "/api/memory/items", {
            "kind": "fact", "content": "喜欢咖啡", "importance": 3, "topic": "偏好"
        })
        self.assertEqual(status, 200)
        mid = created["item"]["id"]
        status, _ = self.call("POST", "/api/memory/items", {"kind": "invalid", "content": "x"})
        self.assertEqual(status, 400)
        status, items = self.call("GET", "/api/memory/items", query={"kind": ["fact"], "limit": ["10"]})
        self.assertEqual(items["items"][0]["content"], "喜欢咖啡")
        status, _ = self.call("POST", f"/api/memory/items/{mid}/reject", uid=UID2)
        self.assertEqual(status, 404)
        status, _ = self.call("POST", f"/api/memory/items/{mid}/reject")
        self.assertEqual(status, 200)
        status, items = self.call("GET", "/api/memory/items", query={"status": ["rejected"]})
        self.assertEqual(len(items["items"]), 1)
        status, _ = self.call("POST", f"/api/memory/items/{mid}/confirm")
        self.assertEqual(status, 200)
        status, _ = self.call("DELETE", "/api/memory/items", {"confirm": "wrong"})
        self.assertEqual(status, 400)
        status, cleared = self.call("DELETE", "/api/memory/items", {"confirm": "clear"})
        self.assertEqual(cleared["removed"], 1)

    def test_agents_crud_and_ownership(self) -> None:
        status, agent = self.call("POST", "/api/agents", {
            "name": "小棱镜", "persona": "温柔", "identity": {"emoji": "✨"}, "binding": {"tools": []}
        })
        self.assertEqual(status, 200)
        aid = agent["id"]
        status, detail = self.call("GET", f"/api/agents/{aid}")
        self.assertEqual(detail["persona"], "温柔")
        status, _ = self.call("GET", f"/api/agents/{aid}", uid=UID2)
        self.assertEqual(status, 404)
        status, _ = self.call("PUT", f"/api/agents/{aid}/identity", {"name": "棱镜"}, uid=UID2)
        self.assertEqual(status, 404)
        status, renamed = self.call("PUT", f"/api/agents/{aid}/identity", {"name": "棱镜"})
        self.assertEqual(renamed["name"], "棱镜")
        status, _ = self.call("PUT", f"/api/agents/{aid}/persona", {"markdown": "新设定"})
        self.assertEqual(status, 200)
        status, _ = self.call("PUT", f"/api/agents/{aid}/binding", {"binding": {"channels": ["inapp"]}})
        self.assertEqual(status, 200)
        status, agents = self.call("GET", "/api/agents")
        self.assertEqual(len(agents), 1)
        status, _ = self.call("DELETE", f"/api/agents/{aid}")
        self.assertEqual(status, 200)

    def test_plans_status_times_container_go_through_seam_b(self) -> None:
        self.db.upsert_plan(UID1, "plan-1", {"title": "交报表", "scope": "day"})
        self.db.insert_container(UID1, "c1", "工作")
        before = len(self.mock.requests)
        status, _ = self.call("PUT", "/api/plans/plan-1/times", {"deadline": "2026-12-31T18:00", "reminders": "PT30M", "expectedRev": 1})
        self.assertEqual(status, 200)
        # 前置读 rev + 一次写命令
        self.assertEqual(len(self.mock.requests), before + 2)
        req = self.mock.last_body
        self.assertIn(req["command"], ("edit", "add-window"))
        self.assertEqual(req["expectedRev"], 1)
        self.assertTrue(req["idempotencyKey"])
        self.assertEqual(Path(req["workspace"]).resolve(), (self.data / "rtc" / UID1).resolve())
        # 网关不落时间业务字段
        plan = self.db.get_plan(UID1, "plan-1")
        self.assertIsNone(plan["due"])
        self.assertIn("timesEditKey", plan["meta"])
        status, _ = self.call("PUT", "/api/plans/plan-1/status", {"status": "done", "expectedRev": 1})
        self.assertEqual(status, 200)
        self.assertEqual(self.mock.last_body["command"], "ack")
        self.assertTrue(self.mock.last_body["idempotencyKey"])
        status, _ = self.call("PUT", "/api/plans/plan-1/status", {"status": "dropped", "dropReason": "取消", "expectedRev": 1})
        self.assertEqual(status, 200)
        self.assertEqual(self.mock.last_body["command"], "cancel")
        status, _ = self.call("POST", "/api/plans/plan-1/container", {"containerId": "c1"})
        self.assertEqual(status, 200)
        self.assertEqual(self.db.get_plan(UID1, "plan-1")["containerId"], "c1")
        # 他人不可改
        status, _ = self.call("PUT", "/api/plans/plan-1/times", {"deadline": "2026-12-31", "expectedRev": 1}, uid=UID2)
        self.assertEqual(status, 404)
        status, _ = self.call("PUT", "/api/plans/plan-1/times", {"badField": 1, "expectedRev": 1})
        self.assertEqual(status, 400)
        status, body = self.call("PUT", "/api/plans/plan-1/times", {"deadline": "2026-12-31"})
        self.assertEqual(status, 400)
        self.assertEqual(body["code"], "INVALID_ARGUMENT")
        self.assert_no_rtc_db_written()

    def test_plans_gantt_delegates_dates_to_rtc(self) -> None:
        self.db.upsert_plan(UID1, "plan-g", {"title": "甘特项", "scope": "day"})
        status, view = self.call("GET", "/api/plans/gantt", query={"tz": ["480"], "offset": ["0"], "weeks": ["4"]})
        self.assertEqual(status, 200)
        self.assertEqual(view["date"], "2026-12-31")
        self.assertEqual(view["plans"][0]["title"], "甘特项")
        # 日期权威来自 RTC now（不再向 schedule 传不支持的 days/tz/offset）
        self.assertEqual(self.mock.last_body["command"], "now")
        self.assertEqual(self.mock.last_body["params"], {})
        status, _ = self.call("GET", "/api/plans/gantt", query={"weeks": ["999"]})
        self.assertEqual(status, 400)

    def test_gantt_panels_widgets_degrade_when_rtc_rejects_read_anchor(self) -> None:
        """真实 RTC 的 status 不返回 date，schedule/history 参数不匹配时整页不得 502。"""
        from gateway.tests.helpers import MockRtcServer

        def handler(body):
            return 404, {"isError": True, "code": "E_NO_MATCH", "message": "unsupported"}

        with MockRtcServer(handler) as mock:
            deps = dict(self.deps, rtc=RtcClient(mock.url, data_dir=self.data / "rtc"))
            self.db.upsert_plan(UID1, "plan-g", {"title": "甘特项", "scope": "day"})
            for path in ("/api/plans/gantt", "/api/panels/overview", "/api/widgets"):
                status, _ = dispatch("GET", path, {}, None, UID1, deps)
                self.assertEqual(status, 200, path)

    def test_rtc_date_reads_now_data_date(self) -> None:
        from gateway.routes import handlers as H

        self.assertEqual(
            H._rtc_date({"params": {"data": {"date": "2026-12-31"}}}), "2026-12-31"
        )
        self.assertEqual(H._rtc_date({"params": {"date": "2027-01-01"}}), "2027-01-01")
        self.assertEqual(H._rtc_date(None), "")

    def test_export_data_json_only_own_data_and_no_secrets(self) -> None:
        self.call("POST", "/api/flows", {"category": "餐饮", "value": 12})
        self.call("POST", "/api/models", {"baseURL": "https://api.example.com", "apiKey": "sk-export-secret", "model": "m"})
        self.call("POST", "/api/memory/items", {"kind": "fact", "content": "仅本人"})
        self.call("POST", "/api/flows", {"category": "他人"}, uid=UID2)
        status, exported = self.call("GET", "/api/export/data.json")
        self.assertEqual(status, 200)
        raw = json.dumps(exported, ensure_ascii=False)
        self.assertEqual(exported["uid"], UID1)
        self.assertIn("仅本人", raw)
        self.assertNotIn("他人", raw)
        self.assertNotIn("sk-export-secret", raw)
        self.assertNotIn("pwd_hash", raw)
        self.assertNotIn("api_key_enc", raw)
        self.assertEqual(exported["rtc"]["code"], "STATUS")


def _make_legacy_db(path: Path) -> None:
    conn = sqlite3.connect(str(path))
    conn.executescript("""
        CREATE TABLE users (uid TEXT PRIMARY KEY, username TEXT, salt TEXT, pwd_hash TEXT, created_ts INTEGER);
        CREATE TABLE ledger_entries (
            seq INTEGER PRIMARY KEY, uid TEXT, kind TEXT, ts INTEGER, payload_json TEXT,
            voided INTEGER DEFAULT 0, target_seq INTEGER, category TEXT, note TEXT,
            value REAL, unit TEXT, plan_id TEXT, title TEXT, scope TEXT, due TEXT, done INTEGER
        );
        CREATE TABLE plan_containers (container_id TEXT PRIMARY KEY, uid TEXT, name TEXT, created_ts INTEGER);
        CREATE TABLE memory_items (id TEXT PRIMARY KEY, uid TEXT, kind TEXT, status TEXT, topic TEXT,
            content TEXT, importance INTEGER, created_ts INTEGER, updated_ts INTEGER);
    """)
    conn.executemany(
        "INSERT INTO users VALUES (?, ?, ?, ?, ?)",
        [(UID1, "alice", "salt1", "hash1", 1700000000000), (UID2, "bob", "salt2", "hash2", 1700000000001)],
    )
    conn.executemany(
        "INSERT INTO plan_containers VALUES (?, ?, ?, ?)",
        [("c-legacy", UID1, "旧清单", 1700000000000)],
    )
    conn.executemany(
        "INSERT INTO ledger_entries (seq, uid, kind, ts, payload_json, category, note, value, unit, plan_id, title, scope, due, done) "
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        [
            (1, UID1, "event", 1700000001000, "{}", "餐饮", "午饭", 25.0, "元", None, None, None, None, None),
            (2, UID1, "plan", 1700000002000, "{}", None, None, None, None, "p-legacy", "交月报", "deadline", "2026-12-31", 0),
            (3, UID1, "checkin", 1700000003000, "{}", None, None, None, None, "p-legacy", None, None, None, 1),
            (4, UID2, "event", 1700000004000, "{}", "交通", "地铁", 3.0, "元", None, None, None, None, None),
        ],
    )
    conn.execute(
        "INSERT INTO memory_items VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        ("m-legacy", UID1, "fact", "active", "偏好", "喜欢茶", 2, 1700000000000, 1700000000000),
    )
    conn.commit()
    conn.close()


class MigrationTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.data = self.root / "data"
        self.data.mkdir()
        self.legacy = self.root / "openprism.db"
        _make_legacy_db(self.legacy)
        self.db = GatewayDB(self.data / "gateway.db")
        self.rtc = FlakyRtc(self.data)

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def test_dry_run_writes_nothing_and_keeps_legacy_intact(self) -> None:
        before = self.legacy.read_bytes()
        report = migrate_legacy(self.legacy, self.db, self.rtc, data_dir=self.data, dry_run=True)
        self.assertTrue(report["dryRun"])
        self.assertEqual(report["imported"]["users"], 2)
        self.assertEqual(report["imported"]["plans"], 1)
        self.assertEqual(self.rtc.calls, [])
        self.assertEqual(list(self.data.rglob("rtc.db")), [])
        with self.db.transaction() as conn:
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM users").fetchone()[0], 0)
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM ledger").fetchone()[0], 0)
        self.assertEqual(self.legacy.read_bytes(), before)

    def test_migration_idempotent_and_read_only_legacy(self) -> None:
        before = self.legacy.read_bytes()
        first = migrate_legacy(self.legacy, self.db, self.rtc, data_dir=self.data)
        self.assertEqual(first["errors"], [])
        self.assertEqual(first["imported"], {
            "users": 2, "containers": 1, "ledger": 4, "plans": 1, "memory": 1
        })
        self.assertEqual(first["rtc"]["reminders"], 1)
        self.assertEqual(first["rtc"]["checkins"], 1)
        self.assertEqual(first["rtc"]["workspaces"], 2)
        calls_first = len(self.rtc.calls)
        self.assertEqual(self.legacy.read_bytes(), before)
        # 已有数据不被覆盖
        with self.db.transaction() as conn:
            conn.execute("UPDATE plans SET title = ? WHERE plan_id = ?", ("已修改", "p-legacy"))
        second = migrate_legacy(self.legacy, self.db, self.rtc, data_dir=self.data)
        self.assertEqual(second["imported"], {k: 0 for k in first["imported"]})
        self.assertEqual(second["skipped"]["users"], 2)
        self.assertEqual(len(self.rtc.calls), calls_first)
        with self.db.transaction() as conn:
            self.assertEqual(conn.execute("SELECT title FROM plans WHERE plan_id = 'p-legacy'").fetchone()[0], "已修改")
        self.assertEqual(self.legacy.read_bytes(), before)
        self.assertEqual(list(self.data.rglob("rtc.db")), [])

    def test_failure_isolation_per_reminder(self) -> None:
        conn = sqlite3.connect(str(self.legacy))
        try:
            conn.execute("INSERT INTO ledger_entries (seq, uid, kind, ts, payload_json, plan_id, title, scope, due) "
                         "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                         (5, UID1, "plan", 1700000005000, "{}", "p-bad", "BAD 计划", "deadline", "2026-12-31"))
            conn.commit()
        finally:
            conn.close()
        report = migrate_legacy(self.legacy, self.db, self.rtc, data_dir=self.data)
        self.assertEqual(report["imported"]["plans"], 2)
        self.assertEqual(report["rtc"]["reminders"], 1)
        self.assertEqual(len(report["errors"]), 1)
        self.assertEqual(report["errors"][0]["id"], "p-bad")
        with self.db.transaction() as conn:
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM plans").fetchone()[0], 2)
        self.assertEqual(list(self.data.rglob("rtc.db")), [])


class StatefulRtcServer:
    """有状态缝 B 假服务：rev 随写递增、status 回当前快照，模拟宿主 CLI/模型工具外部改写。"""

    def __init__(self) -> None:
        self.rev = 1
        self.windows: dict[str, dict[str, Any]] = {}
        self.writes: list[dict[str, Any]] = []

    def handler(self, body: dict[str, Any]) -> tuple[int, dict[str, Any]]:
        cmd = body.get("command")
        params = dict(body.get("params") or {})
        if cmd == "status":
            return 200, self._ok("STATUS", {"windows": self.windows, "date": "2026-12-31"})
        if cmd in ("add-window", "edit", "create", "ack", "cancel", "postpone"):
            self.writes.append(body)
            self.rev += 1
            key = str(params.get("window_id") or params.get("uid") or params.get("window") or "plan-1")
            if cmd == "add-window":
                self.windows[key] = {k: v for k, v in params.items() if k != "window_id"}
            elif cmd == "edit":
                self.windows.setdefault(key, {}).update(
                    {k: v for k, v in params.items() if k in ("start", "end", "deadline", "rrule")}
                )
            return 200, self._ok("WINDOW_ADDED", {"windows": self.windows})
        return 200, self._ok("STATUS", {"windows": self.windows})

    def _ok(self, code: str, params: dict[str, Any]) -> dict[str, Any]:
        return {
            "contractVersion": "1.0",
            "tzdbVersion": "2026b",
            "code": code,
            "params": params,
            "rev": self.rev,
            "seq": self.rev,
        }


class PlanRevConflictTest(RoutesBaseTest):
    def setUp(self) -> None:
        super().setUp()
        self.mock.__exit__(None, None, None)
        self.state = StatefulRtcServer()
        self.mock = MockRtcServer(self.state.handler)
        self.mock.__enter__()
        self.rtc = RtcClient(self.mock.url, data_dir=self.data)
        self.deps = {"db": self.db, "rtc": self.rtc, "config": self.config, "secret": "unit-test-secret"}
        self.db.upsert_plan(UID1, "plan-1", {"title": "交报表", "scope": "day"})

    def test_gui_stale_save_conflicts_with_external_write(self) -> None:
        """GUI 打开时间面板 → 外部改同一窗口 → GUI 保存 409 且值保持外部改后的值。"""
        status, view = self.call("GET", "/api/plans/gantt")
        self.assertEqual(status, 200)
        self.assertEqual(view["rev"], 1)
        self.assertEqual(view["plans"][0]["rev"], 1)
        # 宿主 CLI / 模型工具直接经缝 B 改写同一窗口（不走缝 A，故 gateway.db meta.rtcRev 仍是旧值）
        self.rtc.call_for_uid(
            UID1, "add-window",
            {"window_id": "plan-1", "update": True, "start": "2027-01-03T10:00"},
            idempotency_key="external-cli-write",
        )
        self.assertEqual(self.state.rev, 2)
        before = len(self.state.writes)
        status, body = self.call(
            "PUT", "/api/plans/plan-1/times",
            {"start": "2027-01-04T10:00", "expectedRev": 1},
        )
        self.assertEqual(status, 409)
        self.assertEqual(body["code"], "E_REV_CONFLICT")
        self.assertEqual(body["rev"], 2)
        self.assertEqual(body["expectedRev"], 1)
        self.assertIn("snapshot", body)
        self.assertEqual(len(self.state.writes), before)  # 未重试、未覆盖
        self.assertEqual(self.state.windows["plan-1"]["start"], "2027-01-03T10:00")
        # GUI 刷新后按最新 rev 确认再保存才成功
        status, view = self.call("GET", "/api/plans/gantt")
        self.assertEqual(view["rev"], 2)
        status, body = self.call(
            "PUT", "/api/plans/plan-1/times",
            {"start": "2027-01-05T10:00", "expectedRev": 2},
        )
        self.assertEqual(status, 200)
        self.assertEqual(body["rev"], 3)
        self.assertEqual(self.state.windows["plan-1"]["start"], "2027-01-05T10:00")

    def test_concurrent_writes_conflict(self) -> None:
        """两端并发持同一 expectedRev 写：仅一成功，另一结构化 409。"""
        import threading

        results: list[tuple[int, Any]] = []
        lock = threading.Lock()

        def write() -> None:
            res = self.call(
                "PUT", "/api/plans/plan-1/times",
                {"start": "2027-01-06T10:00", "expectedRev": 1},
            )
            with lock:
                results.append(res)

        threads = [threading.Thread(target=write) for _ in range(2)]
        for t in threads:
            t.start()
        for t in threads:
            t.join(timeout=10)
        self.assertEqual(len(results), 2)
        statuses = sorted(s for s, _ in results)
        self.assertEqual(statuses, [200, 409])
        conflicts = [b for s, b in results if s == 409]
        self.assertEqual(conflicts[0]["code"], "E_REV_CONFLICT")
        self.assertEqual(conflicts[0]["rev"], 2)
        self.assertEqual(len(self.state.writes), 1)

    def test_status_write_conflicts_and_does_not_change_plan(self) -> None:
        self.rtc.call_for_uid(
            UID1, "add-window",
            {"window_id": "plan-1", "update": True, "start": "2027-01-03T10:00"},
            idempotency_key="external-cli-write",
        )
        status, body = self.call("PUT", "/api/plans/plan-1/status", {"status": "done", "expectedRev": 1})
        self.assertEqual(status, 409)
        self.assertEqual(body["code"], "E_REV_CONFLICT")
        self.assertEqual(body["rev"], 2)
        self.assertEqual(self.db.get_plan(UID1, "plan-1")["status"], "todo")
        status, body = self.call("PUT", "/api/plans/plan-1/status", {"status": "done", "expectedRev": 2})
        self.assertEqual(status, 200)
        self.assertEqual(body["rev"], 3)
        self.assertEqual(self.db.get_plan(UID1, "plan-1")["status"], "done")


if __name__ == "__main__":
    unittest.main()
