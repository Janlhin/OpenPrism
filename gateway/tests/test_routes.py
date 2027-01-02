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

    def test_task_and_job_lists_avoid_n_plus_one(self) -> None:
        # #332：列表接口用聚合 map 取最近运行，SQL 条数不随任务/job 数量增长
        from unittest import mock
        from gateway.routes.store import RouteStore

        store = RouteStore(self.db)
        task_ids: list[str] = []
        for i in range(100):
            task = self.db.insert_task(UID1, f"任务{i}", "提醒", {"kind": "daily", "time": "09:00"})
            task_ids.append(task["id"])
        store.insert_task_run(UID1, task_ids[0], "ok", "one", ts=1000)
        store.insert_task_run(UID1, task_ids[0], "failed", "two", ts=2000)
        for i in range(50):
            store.insert_job(
                UID1, f"job-{i}",
                {"title": f"简报{i}", "outputDir": str(self.data / "jobs"), "cron": "30 8 * * *"},
            )
        store.insert_skipped_job_run(UID1, "job-0", "2026-12-30", 5000, "skipped")
        store.insert_skipped_job_run(UID1, "job-0", "2026-12-31", 9000, "skipped")
        self.call("GET", "/api/tasks")  # 预热 ensure_schema，避免把首次建表 SQL 计入
        self.call("GET", "/api/jobs")

        wired = self.db.connect
        statements: list[str] = []

        def traced_connect() -> sqlite3.Connection:
            conn = wired()
            conn.set_trace_callback(statements.append)
            return conn

        with mock.patch.object(self.db, "connect", traced_connect):
            status, tasks_body = self.call("GET", "/api/tasks")
            task_sql = [s for s in statements if s.lstrip().upper().startswith("SELECT")]
            statements.clear()
            status_j, jobs_body = self.call("GET", "/api/jobs")
            job_sql = [s for s in statements if s.lstrip().upper().startswith("SELECT")]
        self.assertEqual((status, status_j), (200, 200))
        self.assertEqual(len(tasks_body), 100)
        self.assertEqual(len(jobs_body), 50)
        first = next(t for t in tasks_body if t["id"] == task_ids[0])
        self.assertEqual(first["lastRun"], {"ts": 2000, "status": "failed", "detail": "two"})
        self.assertNotIn("lastRun", next(t for t in tasks_body if t["id"] == task_ids[1]))
        self.assertEqual(len(task_sql), 2, task_sql)
        self.assertEqual(len(job_sql), 3, job_sql)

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

    def test_memory_items_offset_pagination(self) -> None:
        for n in range(5):
            status, _ = self.call("POST", "/api/memory/items", {"kind": "fact", "content": f"记忆{n}"})
            self.assertEqual(status, 200)
        status, first = self.call("GET", "/api/memory/items", query={"limit": ["2"], "offset": ["0"]})
        self.assertEqual(status, 200)
        status, second = self.call("GET", "/api/memory/items", query={"limit": ["2"], "offset": ["2"]})
        self.assertEqual(status, 200)
        status, third = self.call("GET", "/api/memory/items", query={"limit": ["2"], "offset": ["4"]})
        self.assertEqual(status, 200)
        pages = [first["items"], second["items"], third["items"]]
        self.assertEqual([len(p) for p in pages], [2, 2, 1])
        all_ids = [item["id"] for p in pages for item in p]
        self.assertEqual(len(set(all_ids)), 5)
        self.assertNotIn(first["items"][0]["id"], [item["id"] for item in second["items"] + third["items"]])
        status, bad = self.call("GET", "/api/memory/items", query={"offset": ["-1"]})
        self.assertEqual(status, 400)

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
        status, _ = self.call("PUT", "/api/plans/plan-1/times", {"deadline": "2026-12-31T18:00", "reminders": "PT30M"})
        self.assertEqual(status, 200)
        self.assertEqual(len(self.mock.requests), before + 1)
        req = self.mock.last_body
        self.assertIn(req["command"], ("edit", "add-window"))
        self.assertTrue(req["idempotencyKey"])
        self.assertEqual(Path(req["workspace"]).resolve(), (self.data / "rtc" / UID1).resolve())
        # 网关不落时间业务字段
        plan = self.db.get_plan(UID1, "plan-1")
        self.assertIsNone(plan["due"])
        self.assertIn("timesEditKey", plan["meta"])
        status, _ = self.call("PUT", "/api/plans/plan-1/status", {"status": "done"})
        self.assertEqual(status, 200)
        self.assertEqual(self.mock.last_body["command"], "ack")
        self.assertTrue(self.mock.last_body["idempotencyKey"])
        status, _ = self.call("PUT", "/api/plans/plan-1/status", {"status": "dropped", "dropReason": "取消"})
        self.assertEqual(status, 200)
        self.assertEqual(self.mock.last_body["command"], "cancel")
        status, _ = self.call("POST", "/api/plans/plan-1/container", {"containerId": "c1"})
        self.assertEqual(status, 200)
        self.assertEqual(self.db.get_plan(UID1, "plan-1")["containerId"], "c1")
        # 他人不可改
        status, _ = self.call("PUT", "/api/plans/plan-1/times", {"deadline": "2026-12-31"}, uid=UID2)
        self.assertEqual(status, 404)
        status, _ = self.call("PUT", "/api/plans/plan-1/times", {"badField": 1})
        self.assertEqual(status, 400)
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


class SearchScanBudgetTest(RoutesBaseTest):
    def test_search_source_bounds_scanned_rows(self) -> None:
        # #355：扫描预算外的最旧行不再被冷门词全分区 LIKE 扫到
        from gateway.routes.store import RouteStore

        store = RouteStore(self.db)
        with self.db.transaction() as conn:
            conn.executemany(
                "INSERT INTO ledger (uid, kind, source, ts, payload_json) VALUES (?, 'event', 'ui', ?, ?)",
                [
                    (UID1, 1000 + i, json.dumps({"category": "冷门标记" if i == 0 else f"普通{i}"}, ensure_ascii=False))
                    for i in range(500)
                ],
            )
        self.assertEqual(store.search_source(UID1, "ledger", "冷门标记", limit=50, scan_budget=50), [])
        self.assertEqual(len(store.search_source(UID1, "ledger", "冷门标记", limit=50, scan_budget=500)), 1)
        self.assertEqual(len(store.search_source(UID1, "ledger", "普通499", limit=50, scan_budget=50)), 1)


if __name__ == "__main__":
    unittest.main()
