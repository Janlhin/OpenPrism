"""list_containers 容器计划数索引命中与字段一致性回归测试（#365）。"""

from __future__ import annotations

import sqlite3
import tempfile
import unittest
from pathlib import Path
from typing import Any, Callable

from gateway.db import GatewayDB, SCHEMA_VERSION
from gateway.routes.store import RouteStore

UID1 = "user_alpha"
UID2 = "user_beta"


class ContainerPlanIndexTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.path = Path(self.tmp.name) / "gateway.db"
        self.db = GatewayDB(self.path)
        with self.db.transaction() as conn:
            for uid in (UID1, UID2):
                conn.execute(
                    "INSERT INTO users (uid, username, salt, pwd_hash, created_ts) VALUES (?, ?, ?, ?, 1)",
                    (uid, uid, "salt", "hash"),
                )
                for i in range(3):
                    conn.execute(
                        "INSERT INTO containers (container_id, uid, name, created_ts) VALUES (?, ?, ?, ?)",
                        (f"{uid}-c{i}", uid, f"容器{i}", i),
                    )
            for j in range(3):
                conn.execute(
                    "INSERT INTO plans (plan_id, uid, title, container_id, created_ts, updated_ts) "
                    "VALUES (?, ?, ?, ?, 1, 1)",
                    (f"p1-{j}", UID1, "计划", f"{UID1}-c0"),
                )
            # 无容器计划、跨用户同 container_id 计划各一条，验证计数不被污染
            conn.execute(
                "INSERT INTO plans (plan_id, uid, title, container_id, created_ts, updated_ts) "
                "VALUES ('p1-orphan', ?, '无容器计划', NULL, 1, 1)",
                (UID1,),
            )
            conn.execute(
                "INSERT INTO plans (plan_id, uid, title, container_id, created_ts, updated_ts) "
                "VALUES ('p2-foreign', ?, '乙的计划', ?, 1, 1)",
                (UID2, f"{UID1}-c0"),
            )

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def _trace(self, call: Callable[[], Any]) -> list[str]:
        statements: list[str] = []
        original = self.db.connect

        def traced() -> sqlite3.Connection:
            conn = original()
            conn.set_trace_callback(statements.append)
            return conn

        self.db.connect = traced  # type: ignore[method-assign]
        try:
            call()
        finally:
            self.db.connect = original
        return statements

    def _plan(self, sql: str) -> list[str]:
        # trace callback 拿到的是已展开字面量的 SQL，可直接 EXPLAIN
        with self.db.transaction() as conn:
            return [r[3] for r in conn.execute("EXPLAIN QUERY PLAN " + sql)]

    def _assert_index_only_scan(self, plan: list[str]) -> None:
        self.assertNotIn("SCAN p", plan, plan)
        self.assertFalse(
            any(line.startswith("SCAN plans") and "INDEX" not in line for line in plan), plan
        )
        self.assertTrue(any("idx_plans_uid_container" in line for line in plan), plan)

    def test_migration_adds_plans_container_index_idempotently(self) -> None:
        with self.db.transaction() as conn:
            self.assertEqual(int(conn.execute("PRAGMA user_version").fetchone()[0]), SCHEMA_VERSION)
            indexes = {r[1] for r in conn.execute("PRAGMA index_list(plans)")}
            self.assertIn("idx_plans_uid_container", indexes)
            cols = [r[2] for r in conn.execute("PRAGMA index_info(idx_plans_uid_container)")]
            self.assertEqual(cols, ["uid", "container_id"])
            # 模拟从 v2 存量库升级：旧库无该索引
            conn.execute("DROP INDEX idx_plans_uid_container")
            conn.execute("PRAGMA user_version = 2")
        GatewayDB(self.path)
        with self.db.transaction() as conn:
            self.assertEqual(int(conn.execute("PRAGMA user_version").fetchone()[0]), SCHEMA_VERSION)
            self.assertIn(
                "idx_plans_uid_container", {r[1] for r in conn.execute("PRAGMA index_list(plans)")}
            )

    def test_list_containers_uses_index_and_keeps_fields(self) -> None:
        statements = self._trace(lambda: self.db.list_containers(UID1))
        sql = next(s for s in statements if s.lstrip().upper().startswith("SELECT C."))
        self._assert_index_only_scan(self._plan(sql))
        self.assertEqual(
            self.db.list_containers(UID1),
            [
                {"containerId": f"{UID1}-c0", "name": "容器0", "planCount": 3},
                {"containerId": f"{UID1}-c1", "name": "容器1", "planCount": 0},
                {"containerId": f"{UID1}-c2", "name": "容器2", "planCount": 0},
            ],
        )

    def test_delete_container_update_uses_index(self) -> None:
        statements = self._trace(lambda: RouteStore(self.db).delete_container(UID1, f"{UID1}-c0"))
        sql = next(s for s in statements if s.lstrip().upper().startswith("UPDATE PLANS"))
        self._assert_index_only_scan(self._plan(sql))
        with self.db.transaction() as conn:
            self.assertEqual(
                conn.execute("SELECT COUNT(*) FROM plans WHERE uid = ? AND container_id IS NULL", (UID1,)).fetchone()[0],
                4,
            )
            self.assertEqual(
                conn.execute("SELECT container_id FROM plans WHERE plan_id = 'p2-foreign'").fetchone()[0],
                f"{UID1}-c0",
            )
