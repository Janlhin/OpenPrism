"""缝 A 回填第三块测试：journal / analytics / search / IM 持久化（#246 #247 #249 #250）。

端到端走真实 HTTP 网关 + mock 缝 B；固定时间戳保证日期桶断言确定性（铁律 5）。
"""

from __future__ import annotations

import http.cookiejar
import json
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from datetime import datetime, timezone
from pathlib import Path
from typing import Any
from urllib.parse import quote

from gateway.app import GatewayApp
from gateway.config import GatewayConfig
from gateway.db import GatewayDB
from gateway.im.base import DeliveryReceipt, DeliveryState
from gateway.im.persist import (
    BoundedSeenKeyStore,
    DbReceiptLedger,
    PersistentBindingStore,
)
from gateway.routes.growth import _safe_log_name
from gateway.tests.helpers import MockRtcServer

# 2026-12-31T10:00:00Z（mock 缝 B 权威日期 2026-12-31 当天，tz=0 桶内）
FIXED_TS = int(datetime(2026, 12, 31, 10, 0, 0, tzinfo=timezone.utc).timestamp() * 1000)


def _seed_db(path: Path) -> GatewayDB:
    db = GatewayDB(path / "gateway.db")
    db.insert_user("u1", "u1", "s", "h", 0)
    return db


class GrowthEndpointsTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.data = Path(self.tmp.name) / "data"
        self.mock = MockRtcServer()
        self.mock.__enter__()
        self.config = GatewayConfig(
            host="127.0.0.1",
            port=0,
            data_dir=self.data,
            rtc_http_url=self.mock.url,
            session_ttl_seconds=3600,
        )
        self.app = GatewayApp(self.config)
        self.server = self.app.make_server()
        self.port = self.server.server_address[1]
        self.base = f"http://127.0.0.1:{self.port}"
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.jar = http.cookiejar.CookieJar()
        self.opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(self.jar))
        self.req("POST", "/api/auth/register", {"username": "alice", "password": "password123"})

    def tearDown(self) -> None:
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=3)
        self.mock.__exit__(None, None, None)
        self.tmp.cleanup()

    def req(
        self,
        method: str,
        path: str,
        body: dict[str, Any] | None = None,
    ) -> tuple[int, dict[str, Any]]:
        data = json.dumps(body).encode("utf-8") if body is not None else None
        request = urllib.request.Request(
            self.base + path,
            data=data,
            method=method,
            headers={"Content-Type": "application/json"},
        )
        try:
            with self.opener.open(request, timeout=5) as resp:
                return resp.status, json.loads(resp.read().decode("utf-8"))
        except urllib.error.HTTPError as exc:
            with exc:
                return exc.code, json.loads(exc.read().decode("utf-8"))

    def seed_flow(self, category: str = "咖啡", value: Any = 2, ts: int = FIXED_TS) -> None:
        self.app.db.append_ledger(self.uid(), "event", {"category": category, "value": value, "unit": "杯"}, ts=ts)

    def seed_checkin(self, plan_id: str, ts: int = FIXED_TS) -> None:
        self.app.db.upsert_plan(self.uid(), plan_id, {"title": f"计划-{plan_id}"})
        self.app.db.append_ledger(self.uid(), "checkin", {"planId": plan_id, "done": True}, ts=ts)

    def uid(self) -> str:
        return self.req("GET", "/api/auth/me")[1]["uid"]

    def seed_conversation_log(self, cid: str, user_text: str, answer_text: str, ts: int = FIXED_TS) -> None:
        """手工落一份会话 JSONL 日志（与引擎 _log_for 同款文件名映射，只读聚合侧直接扫该目录）。"""
        folder = self.data / "conversations"
        folder.mkdir(parents=True, exist_ok=True)
        lines = [
            {"seq": 1, "ts": ts, "type": "turn.start", "payload": {"turnId": "t1", "userText": user_text}},
            {"seq": 2, "ts": ts, "type": "turn.end", "payload": {"turnId": "t1", "text": answer_text}},
        ]
        path = folder / f"{_safe_log_name(cid)}.jsonl"
        path.write_text("\n".join(json.dumps(line, ensure_ascii=False) for line in lines), encoding="utf-8")

    # ── journal 条目 CRUD + 分页（#73：limit 必须可分页） ────────
    def test_journal_entries_crud_and_pagination(self) -> None:
        for i in range(5):
            status, body = self.req(
                "POST", "/api/journal/entries",
                {"date": "2026-12-31", "content": f"条目{4 - i}", "kind": "note"},
            )
            self.assertEqual(status, 200)
        status, page = self.req("GET", "/api/journal/entries?limit=2&offset=2")
        self.assertEqual(status, 200)
        self.assertEqual(page["total"], 5)
        self.assertEqual(len(page["items"]), 2)
        self.assertEqual(page["limit"], 2)
        self.assertEqual(page["offset"], 2)

        entry_id = page["items"][0]["id"]
        status, body = self.req("PUT", f"/api/journal/entries/{entry_id}", {"title": "改标题", "kind": "highlight"})
        self.assertEqual(status, 200)
        self.assertEqual(body["entry"]["title"], "改标题")
        self.assertEqual(body["entry"]["kind"], "highlight")

        status, body = self.req("DELETE", f"/api/journal/entries/{entry_id}")
        self.assertEqual(status, 200)
        status, body = self.req("GET", "/api/journal/entries?limit=10")
        self.assertEqual(body["total"], 4)
        status, body = self.req("DELETE", f"/api/journal/entries/{entry_id}")
        self.assertEqual(status, 404)
        status, body = self.req("POST", "/api/journal/entries", {"date": "2026-12-31", "content": "x", "kind": "bad"})
        self.assertEqual(status, 400)

    def test_journal_day_aggregates_domain_tables(self) -> None:
        self.seed_flow()
        self.seed_checkin("p1")
        status, day = self.req("GET", "/api/journal/day?date=2026-12-31&tz=0")
        self.assertEqual(status, 200)
        self.assertEqual(day["date"], "2026-12-31")
        self.assertEqual(len(day["flows"]), 1)
        self.assertEqual(day["flows"][0]["category"], "咖啡")
        self.assertEqual(len(day["checkins"]), 1)
        self.assertEqual(day["checkins"][0]["planId"], "p1")
        self.assertEqual(day["photos"], [])
        # 不在该日期桶内的数据不串场
        status, other = self.req("GET", "/api/journal/day?date=2026-12-30&tz=0")
        self.assertEqual(status, 200)
        self.assertEqual(other["flows"], [])
        # 无 date 时回退 RTC 权威「今天」（mock 缝 B = 2026-12-31）
        status, today = self.req("GET", "/api/journal/day?tz=0")
        self.assertEqual(status, 200)
        self.assertEqual(today["date"], "2026-12-31")
        # 非法日期 400
        status, body = self.req("GET", "/api/journal/day?date=bad&tz=0")
        self.assertEqual(status, 400)

    def test_journal_index_paged_and_edition(self) -> None:
        self.seed_flow(ts=FIXED_TS)
        self.seed_flow(ts=FIXED_TS - 31 * 86_400_000)  # 上月，跨月聚合不串场
        self.seed_checkin("p1")
        status, index = self.req("GET", "/api/journal/index?limit=1&tz=0")
        self.assertEqual(status, 200)
        self.assertEqual(len(index["activeDates"]), 1)
        self.assertEqual(index["activeDates"][0]["date"], "2026-12-31")
        self.assertTrue(index["months"])
        self.assertTrue(index["weeks"])

        status, edition = self.req("GET", "/api/journal/edition?kind=month&key=2026-12&tz=0")
        self.assertEqual(status, 200)
        self.assertEqual(edition["startDate"], "2026-12-01")
        self.assertEqual(edition["endDate"], "2026-12-31")
        self.assertEqual(edition["summary"]["flows"], 1)
        self.assertEqual(edition["summary"]["checkins"], 1)
        self.assertEqual(edition["summary"]["totalDays"], 31)
        self.assertEqual(edition["topCategories"][0]["category"], "咖啡")

        status, week = self.req("GET", "/api/journal/edition?kind=week&key=2026-W53&tz=0")
        self.assertEqual(status, 200)
        self.assertEqual(week["startDate"], "2026-12-28")
        self.assertEqual(week["endDate"], "2027-01-03")
        status, body = self.req("GET", "/api/journal/edition?kind=decade&key=2020&tz=0")
        self.assertEqual(status, 400)

    # ── 跨 uid 会话正文隔离（journal 高亮/索引只聚合本人会话） ────
    def test_journal_conversation_events_isolated_by_uid(self) -> None:
        # A 用户（alice）创建会话并落 JSONL
        status, alice_conv = self.req("POST", "/api/conversations", {"title": "alice的会话"})
        self.assertEqual(status, 200)
        self.seed_conversation_log(alice_conv["id"], "ALICE_SECRET_问题", "ALICE_SECRET_回答")

        # B 用户（bob）创建会话并落 JSONL（conversations/ 目录共享，文件按 cid 命名、不含 uid）
        alice_opener = self.opener
        self.opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()))
        status, body = self.req("POST", "/api/auth/register", {"username": "bob", "password": "password123"})
        self.assertEqual(status, 200)
        status, bob_conv = self.req("POST", "/api/conversations", {"title": "bob的会话"})
        self.assertEqual(status, 200)
        self.seed_conversation_log(bob_conv["id"], "BOB_SECRET_问题", "BOB_SECRET_回答")
        self.opener = alice_opener

        # alice 的 journal/day 高亮只含本人会话正文
        status, day = self.req("GET", "/api/journal/day?date=2026-12-31&tz=0")
        self.assertEqual(status, 200)
        self.assertEqual(len(day["highlights"]), 2)  # alice 的 turn.start + turn.end
        self.assertTrue(any("ALICE_SECRET" in h["snippet"] for h in day["highlights"]))
        self.assertFalse(any("BOB_SECRET" in h["snippet"] for h in day["highlights"]))
        self.assertFalse(any(h["convTitle"] == "bob的会话" for h in day["highlights"]))

        # journal/index 的 messages 计数只统计本人 user turn
        status, index = self.req("GET", "/api/journal/index?tz=0")
        self.assertEqual(status, 200)
        messages = {b["date"]: b["messages"] for b in index["activeDates"]}
        self.assertEqual(messages.get("2026-12-31"), 1)

        # 搜索/分析响应整体不含他人会话正文片段
        status, res = self.req("GET", f"/api/search?q={quote('BOB_SECRET')}&tz=0")
        self.assertEqual(status, 200)
        self.assertNotIn("BOB_SECRET", json.dumps(res, ensure_ascii=False))
        status, view = self.req("GET", "/api/analytics?range=week&tz=0")
        self.assertEqual(status, 200)
        self.assertNotIn("BOB_SECRET", json.dumps(view, ensure_ascii=False))

    # ── analytics 成长面板服务端聚合 ─────────────────────────────
    def test_analytics_server_side_aggregation(self) -> None:
        self.seed_flow()
        self.seed_checkin("p1")
        status, view = self.req("GET", "/api/analytics?range=week&tz=0")
        self.assertEqual(status, 200)
        self.assertEqual(view["range"], "week")
        self.assertEqual(view["overview"]["totalFlows"], 1)
        self.assertEqual(view["overview"]["totalCheckins"], 1)
        self.assertEqual(view["overview"]["activeDays"], 1)
        self.assertEqual(len(view["overview"]["calendar90d"]), 90)
        self.assertEqual(len(view["execution"]["weekdayRhythm"]), 7)
        self.assertEqual(len(view["execution"]["weeklyCheckins12w"]), 12)
        cats = view["metrics"]["categories"]
        self.assertEqual(len(cats), 1)
        self.assertEqual(cats[0]["category"], "咖啡")
        self.assertEqual(cats[0]["count"], 1)
        self.assertEqual(cats[0]["latest"], 2)
        self.assertEqual(len(cats[0]["signalSeries"]), 30)
        self.assertTrue(view["overview"]["insights"])

        status, body = self.req("GET", "/api/analytics?range=bad&tz=0")
        self.assertEqual(status, 400)

    # ── search 跨域服务端搜索 ────────────────────────────────────
    def test_search_across_domains_and_error_transparency(self) -> None:
        self.req("POST", "/api/memory/items", {"kind": "fact", "content": "咖啡偏好：拿铁少糖"})
        self.req("POST", "/api/plans", {"title": "咖啡品鉴计划", "scope": "day"})
        self.req("POST", "/api/journal/entries", {"date": "2026-12-31", "title": "咖啡日记", "content": "今天喝了手冲"})
        self.req("POST", "/api/conversations", {"title": "咖啡闲聊"})

        status, res = self.req("GET", f"/api/search?q={quote('咖啡')}&tz=0")
        self.assertEqual(status, 200)
        self.assertEqual(res["query"], "咖啡")
        self.assertTrue(any("拿铁" in m["content"] for m in res["memories"]))
        self.assertTrue(any(p["kind"] == "plan" for p in res["ledger"]))
        self.assertTrue(any("手冲" in j["content"] for j in res["journal"]))
        self.assertTrue(any(c["title"] == "咖啡闲聊" for c in res["conversations"]))

        status, body = self.req("GET", "/api/search?q=&tz=0")
        self.assertEqual(status, 400)
        self.assertEqual(body["code"], "INVALID_ARGUMENT")

    # ── IM 持久化（#247 剩余项① + #158） ─────────────────────────
    def test_im_persistence_injected_and_survives_restart(self) -> None:
        self.assertIsInstance(self.app.im.ledger, DbReceiptLedger)
        self.assertIsInstance(self.app.im.bindings, PersistentBindingStore)

    def test_receipt_ledger_record_update_list(self) -> None:
        db = _seed_db(self.data)
        ledger = DbReceiptLedger(db)
        ledger.record(DeliveryReceipt(channel="qq", uid="u1", state=DeliveryState.SENT, msg_id="m1", chunks=2, ts=123))
        ledger.record(DeliveryReceipt(channel="qq", uid="u1", state=DeliveryState.UNDELIVERED, code="RATE_LIMITED", msg_id="m2", ts=124))
        self.assertEqual(len(ledger.list_receipts(uid="u1")), 2)
        self.assertTrue(ledger.update_state("qq", "m1", DeliveryState.DELIVERED))
        items = ledger.list_receipts(channel="qq")
        self.assertEqual(items[-1]["state"], "delivered")
        self.assertFalse(ledger.update_state("qq", "missing", DeliveryState.DELIVERED))

    def test_binding_store_persists_across_restart(self) -> None:
        db = _seed_db(self.data)
        store = PersistentBindingStore(db)
        record = store.bind("qq", "ext1", "u1", context_token="tok", extra={"nick": "a"})
        self.assertEqual(record.uid, "u1")
        store.refresh_context("qq", "ext1", "tok2")

        restarted = PersistentBindingStore(db)  # 重启回装
        loaded = restarted.get("qq", "ext1")
        self.assertIsNotNone(loaded)
        self.assertEqual(loaded.uid, "u1")
        self.assertEqual(loaded.context_token, "tok2")
        self.assertEqual(loaded.extra, {"nick": "a"})
        # 重绑换 key：旧外部身份行被清理
        restarted.bind("qq", "ext2", "u1", context_token="tok3")
        self.assertIsNone(restarted.get("qq", "ext1"))
        self.assertIsNotNone(restarted.get("qq", "ext2"))
        final = PersistentBindingStore(db)
        self.assertIsNone(final.get("qq", "ext1"))
        self.assertEqual(final.get("qq", "ext2").context_token, "tok3")
        self.assertTrue(final.unbind("qq", "u1"))
        self.assertIsNone(PersistentBindingStore(db).get("qq", "ext2"))

    def test_seen_keys_bounded_and_channel_scoped(self) -> None:
        db = _seed_db(self.data)
        store = BoundedSeenKeyStore(db, channel="qq", max_keys=10)
        for i in range(25):
            store.add(f"message_id:{i}")
        self.assertFalse(store.contains("message_id:0"))  # 旧键被剪枝（#158）
        self.assertTrue(store.contains("message_id:24"))
        store.add("message_id:24")  # 重复 add 不撑爆
        with db.transaction() as conn:
            count = conn.execute("SELECT COUNT(*) FROM gw_im_seen_keys WHERE channel = 'qq'").fetchone()[0]
        self.assertEqual(count, 10)
        # 通道隔离
        other = BoundedSeenKeyStore(db, channel="whatsapp", max_keys=10)
        self.assertFalse(other.contains("message_id:24"))


if __name__ == "__main__":
    unittest.main()
