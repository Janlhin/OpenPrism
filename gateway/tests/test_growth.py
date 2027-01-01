"""缝 A 回填第三块测试：journal / analytics / search / IM 持久化（#246 #247 #249 #250）。

端到端走真实 HTTP 网关 + mock 缝 B；固定时间戳保证日期桶断言确定性（铁律 5）。
"""

from __future__ import annotations

import http.cookiejar
import json
import os
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from datetime import datetime, timezone
from pathlib import Path
from typing import Any
from unittest.mock import patch
from urllib.parse import quote

from gateway.app import GatewayApp
from gateway.config import GatewayConfig
from gateway.conversation.engine import ConversationEngine
from gateway.db import GatewayDB
from gateway.im.base import SEEN_MEM_LIMIT, DeliveryReceipt, DeliveryState
from gateway.im.persist import (
    BoundedSeenKeyStore,
    DbReceiptLedger,
    PersistentBindingStore,
)
from gateway.im.registry import ImRegistry
from gateway.routes import growth as G
from gateway.routes import handlers as H
from gateway.routes import store as route_store
from gateway.routes.growth import _safe_log_name
from gateway.rtc_client import RtcClient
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

    # ── #366：SQL 按日聚合与全量加载口径逐字段一致（确定性固定时间戳） ──
    def test_journal_index_sql_aggregation_matches_full_load(self) -> None:
        uid = self.uid()
        day = 86_400_000
        with self.app.db.transaction() as conn:
            conn.executemany(
                "INSERT INTO ledger (uid, kind, ts, payload_json, voided) VALUES (?,?,?,?,?)",
                [(uid, "event", FIXED_TS - (i % 9) * day + (i % 4) * 3_600_000,
                  json.dumps({"category": ("咖啡", "", None, "运动")[i % 4], "value": i}, ensure_ascii=False),
                  1 if i % 7 == 0 else 0) for i in range(36)]
                + [("other", "event", FIXED_TS, json.dumps({"category": "他人"}), 0)],
            )
            conn.executemany(
                "INSERT INTO ledger (uid, kind, ts, payload_json, voided) VALUES (?,?,?,?,?)",
                [(uid, "checkin", FIXED_TS - (i % 6) * day,
                  json.dumps({"planId": "p1", "done": i % 5 != 0}),
                  1 if i % 11 == 0 else 0) for i in range(18)],
            )
            conn.executemany(
                "INSERT INTO memory_items (id, uid, kind, status, content, created_ts, updated_ts) "
                "VALUES (?,?,?,?,?,?,?)",
                [(f"m{i}", uid, "fact", "active", f"记忆{i}",
                  FIXED_TS - (i % 7) * day, FIXED_TS - (i % 3) * day) for i in range(21)],
            )
        store = self.app.route_store
        for i in range(15):
            n = store.add_notification(uid, "code", {"text": f"通知{i}"})
            with self.app.db.transaction() as conn:
                conn.execute(
                    "UPDATE gw_notifications SET created_ts = ? WHERE seq = ?",
                    (FIXED_TS - (i % 5) * day, n["seq"]),
                )
        self.req("POST", "/api/journal/entries", {"date": "2026-12-29", "content": "条目"})
        conv = self.req("POST", "/api/conversations", {"title": "会话"})[1]
        self.seed_conversation_log(conv["id"], "用户问题", "助手回答")

        deps = H.Deps(db=self.app.db, rtc=self.app.rtc, config=self.app.config)
        for tz in (0, 480, -300):
            ctx = H.Context(
                uid=uid, method="GET", path="/api/journal/index", params={},
                query={"tz": [str(tz)]}, body={}, deps=deps, store=store,
            )
            counts: dict[str, dict[str, int]] = {}

            def bucket(d: str) -> dict[str, int]:
                return counts.setdefault(
                    d, {"date": d, "flows": 0, "checkins": 0, "messages": 0, "photos": 0, "entries": 0}
                )

            # 与改造前 get_journal_index 相同口径逐行归桶，作为对照基准
            for f in G._load_flows(ctx, tz):
                bucket(f["date"])["flows"] += 1
            for c in G._load_checkins(ctx, tz):
                bucket(c["date"])["checkins"] += 1
            for m in G._load_memories(ctx, tz=tz):
                bucket(G._bucket_date(m["createdTs"], tz))
            for n in G._load_notifications(ctx, tz=tz):
                bucket(G._bucket_date(n["createdTs"], tz))
            for e in G._conversation_events(ctx, tz):
                if e["role"] == "user":
                    bucket(e["date"])["messages"] += 1
            for entry_date, count in store.count_journal_by_date(uid):
                bucket(entry_date)["entries"] += count

            ordered = sorted(counts.values(), key=lambda b: b["date"], reverse=True)
            status, index = self.req("GET", f"/api/journal/index?tz={tz}&limit=366")
            self.assertEqual(status, 200)
            self.assertEqual(index["activeDates"], ordered)
            self.assertEqual(index["weeks"], sorted({G._week_key(b["date"]) for b in ordered[:60]}, reverse=True))
            self.assertEqual(index["months"], sorted({b["date"][:7] for b in ordered[:60]}, reverse=True))

    # ── #366：执行计划无排序临时 B-TREE，5 万行 ledger 只回传活跃日期行 ──
    def test_journal_index_date_aggregation_plan_and_scan_bound(self) -> None:
        uid = self.uid()
        cap = route_store.MAX_SCAN_ROWS
        plans = [
            (sql, (0, uid, cap)) for sql in route_store._JOURNAL_DATE_COUNT_SQL.values()
        ] + [
            ("SELECT * FROM memory_items WHERE uid = ? ORDER BY updated_ts DESC LIMIT ?", (uid, cap)),
            ("SELECT * FROM gw_notifications WHERE uid = ? ORDER BY seq DESC LIMIT ?", (uid, cap)),
        ]
        with self.app.db.transaction() as conn:
            for sql, args in plans:
                details = [r[3] for r in conn.execute("EXPLAIN QUERY PLAN " + sql, args).fetchall()]
                self.assertNotIn("USE TEMP B-TREE FOR ORDER BY", details, sql)
                # GROUP BY 的临时排序仅作用于不超过活跃日期数的分组键，不排序明细行
                for detail in details:
                    if "TEMP B-TREE" in detail:
                        self.assertIn("FOR GROUP BY", detail)

        day = 86_400_000
        with self.app.db.transaction() as conn:
            conn.executemany(
                "INSERT INTO ledger (uid, kind, ts, payload_json) VALUES (?, 'event', ?, ?)",
                [(uid, FIXED_TS - (i // 500) * day, json.dumps({"category": "聚合测试", "value": i}))
                 for i in range(50_000)],
            )
        by_date = self.app.route_store.count_journal_sources_by_date(uid, 0)
        self.assertEqual(len(by_date["flows"]), cap // 500)
        self.assertLessEqual(sum(len(v) for v in by_date.values()), 366)
        status, index = self.req("GET", "/api/journal/index?tz=0&limit=366")
        self.assertEqual(status, 200)
        self.assertEqual(len(index["activeDates"]), cap // 500)
        self.assertTrue(all(b["flows"] == 500 for b in index["activeDates"]))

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

    # ── P0-5：RTC 不可达时 analytics 降级为空窗口，不伪造日期 ──
    def test_analytics_degrades_when_rtc_unreachable(self) -> None:
        self.seed_flow()
        self.app.rtc = RtcClient("http://127.0.0.1:1", timeout=0.5, data_dir=self.data)
        status, view = self.req("GET", "/api/analytics?range=week&tz=0")
        self.assertEqual(status, 200)
        self.assertEqual(view["overview"]["calendar90d"], [])
        self.assertEqual(view["overview"]["activeDays"], 0)
        self.assertEqual(view["metrics"]["categories"], [])
        self.assertIn("RTC 缝 B 不可达", view["overview"]["insights"][0])
        # 不伪造日期桶（mock 缝 B 的权威日期不得出现在降级响应中）
        self.assertNotIn("2026-12-31", json.dumps(view, ensure_ascii=False))

    # ── 非法 edition key / 日历日期一律 400，不得 500 ──────────
    def test_invalid_edition_keys_and_calendar_dates_return_400(self) -> None:
        for kind, key in (
            ("month", "2026-00"), ("month", "2026-13"), ("month", "2026-1"),
            ("week", "2026-W00"), ("week", "2026-W54"), ("month", "bad"),
        ):
            status, body = self.req("GET", f"/api/journal/edition?kind={kind}&key={key}&tz=0")
            self.assertEqual(status, 400, (kind, key, body))
            self.assertEqual(body["code"], "INVALID_ARGUMENT")
        # 注：2021-W53 在 %G-W%V 下随 Python 版本有差异（有的 200、有的 400），不纳入跨版本断言
        for path, body in (
            ("/api/journal/day?date=2026-02-30&tz=0", None),
        ):
            status, _ = self.req("GET", path, body)
            self.assertEqual(status, 400)
        status, _ = self.req("POST", "/api/journal/entries", {"date": "2026-02-30", "content": "x"})
        self.assertEqual(status, 400)
        entry_id = self.req("POST", "/api/journal/entries", {"date": "2026-12-31", "content": "x"})[1]["entry"]["id"]
        status, _ = self.req("PUT", f"/api/journal/entries/{entry_id}", {"date": "2026-13-01"})
        self.assertEqual(status, 400)

    # ── 全量加载上限与搜索 LIKE 扫描预算 ────────────────────────
    def test_scan_budget_caps_and_sql_like_search(self) -> None:
        uid = self.uid()
        cap = route_store.MAX_SCAN_ROWS
        # 直接批量写入超过单请求扫描上限的流水，验证分析不会加载全部行
        with self.app.db.transaction() as conn:
            conn.executemany(
                "INSERT INTO ledger (uid, kind, ts, payload_json) VALUES (?, 'event', ?, ?)",
                [(uid, FIXED_TS, json.dumps({"category": "预算测试", "value": i}, ensure_ascii=False))
                 for i in range(cap + 50)],
            )
        status, view = self.req("GET", "/api/analytics?range=week&tz=0")
        self.assertEqual(status, 200)
        self.assertLessEqual(view["overview"]["totalFlows"], cap)
        self.assertEqual(view["overview"]["totalFlows"], cap)
        status, res = self.req("GET", "/api/search?q=%E9%A2%84%E7%AE%97%E6%B5%8B%E8%AF%95&limit=5&tz=0")
        self.assertEqual(status, 200)
        self.assertEqual(len(res["ledger"]), 5)
        # LIKE 通配符按字面量处理，不放大匹配面
        status, res = self.req("GET", "/api/search?q=%25&tz=0")
        self.assertEqual(status, 200)
        self.assertEqual(res["ledger"], [])
        for sec in ("memories", "journal", "conversations", "notifications"):
            self.assertLessEqual(len(res[sec]), 20)

    # ── 273-1：超扫描预算时保留窗口内近期流水并显式上报截断 ──────
    def test_analytics_keeps_recent_flows_under_scan_budget(self) -> None:
        uid = self.uid()
        cap = 60  # 注入较小上限，避免写入 2 万行拖慢测试（生产上限 20000）
        recent_ts = FIXED_TS                         # 2026-12-31
        old_ts = FIXED_TS - 10 * 86_400_000           # 2026-12-21，仍在 90 天日历窗口内
        with patch.object(route_store, "MAX_SCAN_ROWS", cap), patch(
            "gateway.routes.growth.MAX_SCAN_ROWS", cap
        ):
            # 他人更晚的流水必须被 uid 归属条件挡住，不挤占本人预算
            self.app.db.insert_user("u_other", "u_other", "s", "h", 0)
            with self.app.db.transaction() as conn:
                conn.executemany(
                    "INSERT INTO ledger (uid, kind, ts, payload_json) VALUES (?, 'event', ?, ?)",
                    [(uid, old_ts, json.dumps({"category": "旧流水", "value": 1}, ensure_ascii=False))
                     for _ in range(cap + 20)],
                )
                conn.executemany(
                    "INSERT INTO ledger (uid, kind, ts, payload_json) VALUES (?, 'event', ?, ?)",
                    [(uid, recent_ts, json.dumps({"category": "近期流水", "value": 3}, ensure_ascii=False))
                     for _ in range(5)],
                )
                conn.executemany(
                    "INSERT INTO ledger (uid, kind, ts, payload_json) VALUES ('u_other', 'event', ?, ?)",
                    [(recent_ts, json.dumps({"category": "他人流水", "value": 9}, ensure_ascii=False))
                     for _ in range(10)],
                )

            store = route_store.RouteStore(self.app.db)
            events, truncated = store.list_events_with_truncation(
                uid, limit=cap, ts_from=FIXED_TS - 90 * 86_400_000, ts_to=FIXED_TS + 86_400_000
            )
            self.assertTrue(truncated)
            self.assertEqual(len(events), cap)
            self.assertEqual([e["seq"] for e in events], sorted(e["seq"] for e in events))
            categories = [e["payload"]["category"] for e in events]
            self.assertEqual(categories[-5:], ["近期流水"] * 5)
            self.assertNotIn("他人流水", categories)

            status, view = self.req("GET", "/api/analytics?range=30d&tz=0")
            self.assertEqual(status, 200)
            self.assertTrue(view["overview"]["truncated"])
            self.assertEqual(view["overview"]["totalFlows"], cap)
            cats = {c["category"]: c["count"] for c in view["metrics"]["categories"]}
            self.assertEqual(cats.get("近期流水"), 5)
            self.assertEqual(cats.get("旧流水"), cap - 5)
            self.assertNotIn("他人流水", cats)
            cal = {b["date"]: b["flows"] for b in view["overview"]["calendar90d"]}
            self.assertEqual(cal["2026-12-31"], 5)
            self.assertEqual(cal["2026-12-21"], cap - 5)
            self.assertTrue(any("扫描上限" in s for s in view["overview"]["insights"]))

    # ── P0-4：适配器 seen_store 公开注入 + 内存硬上限 + 重启去重 ──
    def test_adapter_seen_store_injection_memory_bound_and_restart(self) -> None:
        # 真实 GatewayApp 通过 register_default(seen_store=...) 注入，不写私有属性
        with patch.dict(os.environ, {"OP_IM_CHANNELS": "qq"}):
            app2 = GatewayApp(self.config)
        adapter = app2.im.get("qq")
        self.assertIsInstance(adapter._seen_store, BoundedSeenKeyStore)
        self.assertEqual(adapter._seen_store.channel, "qq")
        keys = [f"message_id:{i}" for i in range(SEEN_MEM_LIMIT + 200)]
        adapter._seen_remember(keys)
        self.assertLessEqual(len(adapter._seen_order), SEEN_MEM_LIMIT)
        self.assertTrue(adapter._seen_has(keys[-1]))
        self.assertTrue(adapter._seen_store.contains(keys[-1]))

        # 适配器 drain_inbound → _seen_has/_seen_remember → DB，重启后重复消息不重投
        class _Resp:
            status = 200

            def __init__(self, body: bytes) -> None:
                self._body = body

            def read(self) -> bytes:
                return self._body

            def __enter__(self) -> "_Resp":
                return self

            def __exit__(self, *args: object) -> bool:
                return False

        update = {
            "update_id": 777,
            "message": {"message_id": 1, "chat": {"id": 1}, "from": {"id": 99},
                        "text": "重启去重", "date": 1767160000},
        }
        payload = json.dumps({"ok": True, "result": [update]}, ensure_ascii=False).encode("utf-8")

        def build_adapter() -> Any:
            reg = ImRegistry()
            store = BoundedSeenKeyStore(self.app.db, channel="telegram", max_keys=10)
            a = reg.register_default(
                "telegram", token="123456:ABC-def", seen_store=store,
                urlopen=lambda req, timeout=10.0: _Resp(payload),
            )
            reg.bind("telegram", "1", "u-t")
            return a

        handled: list[str] = []
        first = build_adapter()
        self.assertEqual(first.drain_inbound(lambda m: handled.append(m.msg_id)), 1)
        self.assertEqual(handled, ["777"])
        restarted = build_adapter()
        self.assertEqual(restarted.drain_inbound(lambda m: handled.append(m.msg_id)), 0)
        self.assertEqual(handled, ["777"])
        self.assertTrue(restarted._seen_store.contains("update_id:777"))

    # ── P1：_safe_log_name 与引擎 _log_for 文件名映射一致 ─────────
    def test_safe_log_name_matches_engine_log_for(self) -> None:
        engine = ConversationEngine(tools=self.app.tools, llm=None, log_dir=self.data / "conversations")
        for cid in ("simple-cid", "中文/会话?001", "a" * 80):
            self.assertEqual(_safe_log_name(cid), engine._log_for(cid).path.name[: -len(".jsonl")])


if __name__ == "__main__":
    unittest.main()
