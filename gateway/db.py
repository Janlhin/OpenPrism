"""网关自有 SQLite 库（gateway.db）。

写权分区：只由网关写；绝不触碰 <workspace>/state/rtc.db。
迁移幂等：PRAGMA user_version + CREATE TABLE IF NOT EXISTS，重复 init 无副作用。
"""

from __future__ import annotations

import json
import sqlite3
import time
import uuid
from contextlib import contextmanager
from pathlib import Path
from typing import Any, Iterator

SCHEMA_VERSION = 3

_MIGRATIONS: dict[int, str] = {
    1: """
    CREATE TABLE IF NOT EXISTS users (
        uid TEXT PRIMARY KEY,
        username TEXT NOT NULL UNIQUE,
        salt TEXT NOT NULL,
        pwd_hash TEXT NOT NULL,
        created_ts INTEGER NOT NULL,
        avatar TEXT,
        emoji TEXT NOT NULL DEFAULT '',
        color TEXT NOT NULL DEFAULT '',
        tz_offset_minutes INTEGER
    );

    CREATE TABLE IF NOT EXISTS sessions (
        token TEXT PRIMARY KEY,
        uid TEXT NOT NULL REFERENCES users(uid) ON DELETE CASCADE,
        issued_ts INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        revoked INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_sessions_uid ON sessions(uid);

    CREATE TABLE IF NOT EXISTS ledger (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        uid TEXT NOT NULL,
        kind TEXT NOT NULL,
        source TEXT NOT NULL DEFAULT 'ui',
        ts INTEGER NOT NULL,
        payload_json TEXT NOT NULL DEFAULT '{}',
        voided INTEGER NOT NULL DEFAULT 0,
        target_seq INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_ledger_uid_seq ON ledger(uid, seq);

    CREATE TABLE IF NOT EXISTS plans (
        plan_id TEXT PRIMARY KEY,
        uid TEXT NOT NULL,
        title TEXT NOT NULL,
        scope TEXT NOT NULL DEFAULT 'day',
        due TEXT,
        status TEXT NOT NULL DEFAULT 'todo',
        done INTEGER NOT NULL DEFAULT 0,
        details TEXT,
        container_id TEXT,
        meta_json TEXT NOT NULL DEFAULT '{}',
        created_ts INTEGER NOT NULL,
        updated_ts INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_plans_uid ON plans(uid);

    CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY,
        uid TEXT NOT NULL,
        title TEXT NOT NULL,
        instruction TEXT NOT NULL DEFAULT '',
        trigger_json TEXT NOT NULL DEFAULT '{}',
        enabled INTEGER NOT NULL DEFAULT 1,
        notify_channel TEXT NOT NULL DEFAULT 'inapp',
        last_run_ts INTEGER,
        created_ts INTEGER NOT NULL,
        updated_ts INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_tasks_uid ON tasks(uid);

    CREATE TABLE IF NOT EXISTS containers (
        container_id TEXT PRIMARY KEY,
        uid TEXT NOT NULL,
        name TEXT NOT NULL,
        created_ts INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_containers_uid ON containers(uid);

    CREATE TABLE IF NOT EXISTS memory_items (
        id TEXT PRIMARY KEY,
        uid TEXT NOT NULL,
        kind TEXT NOT NULL DEFAULT 'fact',
        status TEXT NOT NULL DEFAULT 'active',
        topic TEXT NOT NULL DEFAULT '',
        content TEXT NOT NULL,
        importance INTEGER NOT NULL DEFAULT 0,
        created_ts INTEGER NOT NULL,
        updated_ts INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_memory_uid ON memory_items(uid);

    CREATE TABLE IF NOT EXISTS conversations (
        id TEXT PRIMARY KEY,
        uid TEXT NOT NULL,
        title TEXT NOT NULL DEFAULT '',
        pinned INTEGER NOT NULL DEFAULT 0,
        scene TEXT,
        created_ts INTEGER NOT NULL,
        updated_ts INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_conversations_uid ON conversations(uid);
    """,

    # 2: S6/S7/S8 时区引导（#184）：档案存 IANA 时区名 + 用户是否确认过时区
    2: """
    ALTER TABLE users ADD COLUMN timezone TEXT;
    ALTER TABLE users ADD COLUMN tz_confirmed INTEGER;
    """,

    # 3: #284 缝 A → 缝 B 写幂等/outbox：调用前落键与指纹，成功回填原响应
    3: """
    CREATE TABLE IF NOT EXISTS rtc_outbox (
        uid TEXT NOT NULL,
        command TEXT NOT NULL,
        idempotency_key TEXT NOT NULL,
        fingerprint TEXT NOT NULL,
        response_json TEXT,
        created_ts INTEGER NOT NULL,
        updated_ts INTEGER NOT NULL,
        PRIMARY KEY (uid, command, idempotency_key)
    );
    CREATE INDEX IF NOT EXISTS idx_rtc_outbox_uid ON rtc_outbox(uid);
    """,

    # 4: #284 评审修复：outbox 状态与网关 ledger 回填，避免失败键钉死及重放重复落账
    4: """
    ALTER TABLE rtc_outbox ADD COLUMN status TEXT NOT NULL DEFAULT 'pending';
    ALTER TABLE rtc_outbox ADD COLUMN ledger_seq INTEGER;
    ALTER TABLE rtc_outbox ADD COLUMN ledger_ts INTEGER;
    """,
}

# 悬挂 pending 行的过期时间：超时崩溃后最多钉死同键 5 分钟，之后允许重新占坑
RTC_OUTBOX_PENDING_TTL_MS = 5 * 60 * 1000


class IdempotencyConflict(Exception):
    """同一幂等键被复用于不同请求参数。"""


def now_ms() -> int:
    """仅用于审计/排序时间戳；不用于任何日期、时区或提醒判定。"""
    return int(time.time() * 1000)


class GatewayDB:
    def __init__(self, path: Path | str) -> None:
        self.path = Path(path)
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self.init_schema()

    def connect(self) -> sqlite3.Connection:
        conn = sqlite3.connect(str(self.path), timeout=15.0)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA foreign_keys = ON")
        return conn

    @contextmanager
    def transaction(self) -> Iterator[sqlite3.Connection]:
        conn = self.connect()
        try:
            with conn:
                yield conn
        finally:
            conn.close()

    @contextmanager
    def write_transaction(self) -> Iterator[sqlite3.Connection]:
        """BEGIN IMMEDIATE：先拿写锁再判重，避免 DEFERRED 事务读后升级写锁的 SQLITE_BUSY 竞态。

        对 Windows/WAL 下多连接同时抢占写锁时偶发的 SQLITE_READONLY/SQLITE_BUSY
        做有界退避重试（不改变事务语义，仍保证同一时刻只有一个写者）。
        """
        for attempt in range(10):
            conn = self.connect()
            try:
                try:
                    conn.execute("BEGIN IMMEDIATE")
                except sqlite3.OperationalError as exc:
                    msg = str(exc).lower()
                    transient = "locked" in msg or "busy" in msg or "readonly" in msg
                    if transient and attempt < 9:
                        time.sleep(0.02 * (attempt + 1))
                        continue
                    raise
                try:
                    yield conn
                except BaseException:
                    conn.rollback()
                    raise
                else:
                    conn.commit()
                return
            finally:
                conn.close()

    def init_schema(self) -> None:
        with self.transaction() as conn:
            # WAL 是库级持久设置：只在初始化时设置一次，避免每次连接抢占写锁
            conn.execute("PRAGMA journal_mode = WAL")
            current = int(conn.execute("PRAGMA user_version").fetchone()[0])
            for version in sorted(_MIGRATIONS):
                if version > current:
                    conn.executescript(_MIGRATIONS[version])
                    conn.execute(f"PRAGMA user_version = {version}")

    # ── users ────────────────────────────────────────────────
    def insert_user(
        self, uid: str, username: str, salt: str, pwd_hash: str, created_ts: int
    ) -> None:
        with self.transaction() as conn:
            conn.execute(
                "INSERT INTO users (uid, username, salt, pwd_hash, created_ts) VALUES (?, ?, ?, ?, ?)",
                (uid, username, salt, pwd_hash, created_ts),
            )

    def get_user_by_name(self, username: str) -> sqlite3.Row | None:
        with self.transaction() as conn:
            return conn.execute("SELECT * FROM users WHERE username = ?", (username,)).fetchone()

    def get_user_by_uid(self, uid: str) -> sqlite3.Row | None:
        with self.transaction() as conn:
            return conn.execute("SELECT * FROM users WHERE uid = ?", (uid,)).fetchone()

    def update_user_profile(self, uid: str, patch: dict[str, Any]) -> sqlite3.Row | None:
        allowed = {"avatar", "emoji", "color", "tz_offset_minutes", "timezone", "tz_confirmed"}
        fields = [k for k in patch if k in allowed]
        if not fields:
            return self.get_user_by_uid(uid)
        assignments = ", ".join(f"{k} = ?" for k in fields)
        with self.transaction() as conn:
            conn.execute(
                f"UPDATE users SET {assignments} WHERE uid = ?",
                (*(patch[k] for k in fields), uid),
            )
            return conn.execute("SELECT * FROM users WHERE uid = ?", (uid,)).fetchone()

    # ── sessions ─────────────────────────────────────────────
    def insert_session(self, token: str, uid: str, issued_ts: int, expires_at: int) -> None:
        with self.transaction() as conn:
            conn.execute(
                "INSERT INTO sessions (token, uid, issued_ts, expires_at) VALUES (?, ?, ?, ?)",
                (token, uid, issued_ts, expires_at),
            )
            conn.execute("DELETE FROM sessions WHERE expires_at <= ?", (issued_ts,))

    def session_uid(self, token: str, now: int) -> str | None:
        with self.transaction() as conn:
            row = conn.execute(
                "SELECT uid FROM sessions WHERE token = ? AND revoked = 0 AND expires_at > ?",
                (token, now),
            ).fetchone()
            return row["uid"] if row else None

    def revoke_session(self, token: str) -> None:
        with self.transaction() as conn:
            conn.execute("UPDATE sessions SET revoked = 1 WHERE token = ?", (token,))

    # ── ledger（只追加；void 用 voided/target_seq 表达） ───────
    def append_ledger(
        self,
        uid: str,
        kind: str,
        payload: dict[str, Any] | None = None,
        *,
        source: str = "ui",
        ts: int | None = None,
        target_seq: int | None = None,
    ) -> dict[str, Any]:
        record_ts = now_ms() if ts is None else ts
        with self.transaction() as conn:
            cur = conn.execute(
                "INSERT INTO ledger (uid, kind, source, ts, payload_json, target_seq) VALUES (?, ?, ?, ?, ?, ?)",
                (uid, kind, source, record_ts, json.dumps(payload or {}, ensure_ascii=False), target_seq),
            )
            seq = int(cur.lastrowid)
        return {"seq": seq, "uid": uid, "kind": kind, "source": source, "ts": record_ts, "payload": payload or {}}

    def void_ledger(self, uid: str, target_seq: int) -> bool:
        with self.transaction() as conn:
            row = conn.execute(
                "SELECT seq FROM ledger WHERE seq = ? AND uid = ? AND voided = 0",
                (target_seq, uid),
            ).fetchone()
            if row is None:
                return False
            conn.execute("UPDATE ledger SET voided = 1 WHERE seq = ?", (target_seq,))
            return True

    @staticmethod
    def _ledger_row(r: sqlite3.Row) -> dict[str, Any]:
        return {
            "seq": r["seq"],
            "kind": r["kind"],
            "source": r["source"],
            "ts": r["ts"],
            "voided": bool(r["voided"]),
            "targetSeq": r["target_seq"],
            "payload": json.loads(r["payload_json"]),
        }

    def iter_ledger(
        self,
        uid: str,
        *,
        limit: int = 200,
        kind: str | None = None,
        ts_from: int | None = None,
        ts_to: int | None = None,
    ) -> Iterator[dict[str, Any]]:
        """逐行流式产出账本（导出等大体量只读场景使用，避免 100k 行一次性驻留内存）。"""
        sql = "SELECT * FROM ledger WHERE uid = ?"
        args: list[Any] = [uid]
        if kind is not None:
            sql += " AND kind = ?"
            args.append(kind)
        if ts_from is not None:
            sql += " AND ts >= ?"
            args.append(ts_from)
        if ts_to is not None:
            sql += " AND ts < ?"
            args.append(ts_to)
        sql += " ORDER BY seq DESC LIMIT ?"
        args.append(limit)
        with self.transaction() as conn:
            cursor = conn.execute(sql, args)
            for r in cursor:
                yield self._ledger_row(r)

    def list_ledger(
        self,
        uid: str,
        *,
        limit: int = 200,
        kind: str | None = None,
        ts_from: int | None = None,
        ts_to: int | None = None,
    ) -> list[dict[str, Any]]:
        return list(self.iter_ledger(uid, limit=limit, kind=kind, ts_from=ts_from, ts_to=ts_to))

    # ── plans（任务图结构；提醒窗口真相在 RTC） ───────────────
    def upsert_plan(self, uid: str, plan_id: str, fields: dict[str, Any]) -> dict[str, Any]:
        ts = now_ms()
        with self.transaction() as conn:
            row = conn.execute("SELECT * FROM plans WHERE plan_id = ? AND uid = ?", (plan_id, uid)).fetchone()
            if row is None:
                conn.execute(
                    """INSERT INTO plans
                       (plan_id, uid, title, scope, due, status, done, details, container_id, meta_json, created_ts, updated_ts)
                       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                    (
                        plan_id,
                        uid,
                        fields.get("title", ""),
                        fields.get("scope", "day"),
                        fields.get("due"),
                        fields.get("status", "todo"),
                        1 if fields.get("done") else 0,
                        fields.get("details"),
                        fields.get("container_id"),
                        json.dumps(fields.get("meta", {}), ensure_ascii=False),
                        ts,
                        ts,
                    ),
                )
            else:
                merged = {
                    "title": row["title"],
                    "scope": row["scope"],
                    "due": row["due"],
                    "status": row["status"],
                    "done": row["done"],
                    "details": row["details"],
                    "container_id": row["container_id"],
                    "meta": json.loads(row["meta_json"]),
                }
                merged.update(fields)
                conn.execute(
                    """UPDATE plans SET title=?, scope=?, due=?, status=?, done=?, details=?,
                       container_id=?, meta_json=?, updated_ts=? WHERE plan_id=? AND uid=?""",
                    (
                        merged["title"],
                        merged["scope"],
                        merged["due"],
                        merged["status"],
                        1 if merged["done"] else 0,
                        merged["details"],
                        merged["container_id"],
                        json.dumps(merged.get("meta", {}), ensure_ascii=False),
                        ts,
                        plan_id,
                        uid,
                    ),
                )
        return self.get_plan(uid, plan_id)  # type: ignore[return-value]

    def get_plan(self, uid: str, plan_id: str) -> dict[str, Any] | None:
        with self.transaction() as conn:
            row = conn.execute("SELECT * FROM plans WHERE plan_id = ? AND uid = ?", (plan_id, uid)).fetchone()
        return self._plan_view(row) if row else None

    def list_plans(self, uid: str) -> list[dict[str, Any]]:
        with self.transaction() as conn:
            rows = conn.execute(
                "SELECT * FROM plans WHERE uid = ? ORDER BY created_ts, plan_id", (uid,)
            ).fetchall()
        return [self._plan_view(r) for r in rows]

    @staticmethod
    def _plan_view(r: sqlite3.Row) -> dict[str, Any]:
        return {
            "planId": r["plan_id"],
            "title": r["title"],
            "scope": r["scope"],
            "due": r["due"],
            "done": bool(r["done"]),
            "status": r["status"],
            "details": r["details"],
            "containerId": r["container_id"],
            "checkinTs": r["updated_ts"] if r["done"] else None,
            "meta": json.loads(r["meta_json"]),
        }

    # ── containers / tasks / memory_items / conversations ─────
    def insert_container(self, uid: str, container_id: str, name: str) -> None:
        with self.transaction() as conn:
            conn.execute(
                "INSERT INTO containers (container_id, uid, name, created_ts) VALUES (?, ?, ?, ?)",
                (container_id, uid, name, now_ms()),
            )

    def list_containers(self, uid: str) -> list[dict[str, Any]]:
        with self.transaction() as conn:
            rows = conn.execute(
                "SELECT c.*, (SELECT COUNT(*) FROM plans p WHERE p.container_id = c.container_id) AS plan_count "
                "FROM containers c WHERE c.uid = ? ORDER BY c.created_ts",
                (uid,),
            ).fetchall()
        return [{"containerId": r["container_id"], "name": r["name"], "planCount": r["plan_count"]} for r in rows]

    def insert_conversation(self, uid: str, cid: str, title: str) -> dict[str, Any]:
        ts = now_ms()
        with self.transaction() as conn:
            conn.execute(
                "INSERT INTO conversations (id, uid, title, created_ts, updated_ts) VALUES (?, ?, ?, ?, ?)",
                (cid, uid, title, ts, ts),
            )
        return {"id": cid, "title": title, "pinned": False, "createdTs": ts, "scene": None}

    def list_conversations(self, uid: str) -> list[dict[str, Any]]:
        with self.transaction() as conn:
            rows = conn.execute(
                "SELECT * FROM conversations WHERE uid = ? ORDER BY updated_ts DESC", (uid,)
            ).fetchall()
        return [
            {
                "id": r["id"],
                "title": r["title"],
                "pinned": bool(r["pinned"]),
                "createdTs": r["created_ts"],
                "scene": r["scene"],
            }
            for r in rows
        ]

    def insert_task(self, uid: str, title: str, instruction: str, trigger: dict[str, Any]) -> dict[str, Any]:
        tid = uuid.uuid4().hex
        ts = now_ms()
        with self.transaction() as conn:
            conn.execute(
                """INSERT INTO tasks (id, uid, title, instruction, trigger_json, created_ts, updated_ts)
                   VALUES (?, ?, ?, ?, ?, ?, ?)""",
                (tid, uid, title, instruction, json.dumps(trigger, ensure_ascii=False), ts, ts),
            )
        return {
            "id": tid,
            "title": title,
            "instruction": instruction,
            "trigger": trigger,
            "enabled": True,
            "createdTs": ts,
        }

    def list_tasks(self, uid: str) -> list[dict[str, Any]]:
        with self.transaction() as conn:
            rows = conn.execute("SELECT * FROM tasks WHERE uid = ? ORDER BY created_ts", (uid,)).fetchall()
        return [
            {
                "id": r["id"],
                "title": r["title"],
                "instruction": r["instruction"],
                "trigger": json.loads(r["trigger_json"]),
                "enabled": bool(r["enabled"]),
                "createdTs": r["created_ts"],
            }
            for r in rows
        ]

    def insert_memory_item(self, uid: str, kind: str, content: str, topic: str = "", importance: int = 0) -> dict[str, Any]:
        mid = uuid.uuid4().hex
        ts = now_ms()
        with self.transaction() as conn:
            conn.execute(
                """INSERT INTO memory_items (id, uid, kind, content, topic, importance, created_ts, updated_ts)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?)""",
                (mid, uid, kind, content, topic, importance, ts, ts),
            )
        return {
            "id": mid,
            "kind": kind,
            "status": "active",
            "topic": topic,
            "content": content,
            "importance": importance,
            "createdTs": ts,
        }

    def list_memory_items(self, uid: str, *, limit: int = 200) -> list[dict[str, Any]]:
        with self.transaction() as conn:
            rows = conn.execute(
                "SELECT * FROM memory_items WHERE uid = ? ORDER BY updated_ts DESC LIMIT ?", (uid, limit)
            ).fetchall()
        return [
            {
                "id": r["id"],
                "kind": r["kind"],
                "status": r["status"],
                "topic": r["topic"],
                "content": r["content"],
                "importance": r["importance"],
                "createdTs": r["created_ts"],
            }
            for r in rows
        ]

    # ── rtc_outbox（#284 写 RTC 幂等/outbox，不碰 rtc.db） ────
    def claim_rtc_write(self, uid: str, command: str, key: str, fingerprint: str) -> sqlite3.Row | None:
        """调用缝 B 前原子登记 (uid, command, key, fingerprint)；命中已完成行返回整行原响应。"""
        ts = now_ms()
        with self.write_transaction() as conn:
            conn.execute(
                "DELETE FROM rtc_outbox WHERE status = 'pending' AND updated_ts < ?",
                (ts - RTC_OUTBOX_PENDING_TTL_MS,),
            )
            row = conn.execute(
                "SELECT * FROM rtc_outbox "
                "WHERE uid = ? AND command = ? AND idempotency_key = ?",
                (uid, command, key),
            ).fetchone()
            if row is not None:
                if row["status"] != "failed" and row["fingerprint"] != fingerprint:
                    raise IdempotencyConflict("幂等键已用于不同的请求参数")
                if row["status"] == "done" and row["response_json"] is not None:
                    return row
                # 已确认失败的键或过期悬挂的 pending 行：释放键供同键重试
                conn.execute(
                    "DELETE FROM rtc_outbox WHERE uid = ? AND command = ? AND idempotency_key = ?",
                    (uid, command, key),
                )
            conn.execute(
                "INSERT INTO rtc_outbox "
                "(uid, command, idempotency_key, fingerprint, status, response_json, created_ts, updated_ts) "
                "VALUES (?, ?, ?, ?, 'pending', NULL, ?, ?)",
                (uid, command, key, fingerprint, ts, ts),
            )
            return None

    def finish_rtc_write(self, uid: str, command: str, key: str, response: dict[str, Any]) -> None:
        """回填缝 B 成功响应；仅写 pending 行，避免并发重放覆盖先到结果。"""
        with self.write_transaction() as conn:
            conn.execute(
                "UPDATE rtc_outbox SET response_json = ?, status = 'done', updated_ts = ? "
                "WHERE uid = ? AND command = ? AND idempotency_key = ? AND status = 'pending'",
                (json.dumps(response, ensure_ascii=False), now_ms(), uid, command, key),
            )

    def fail_rtc_write(self, uid: str, command: str, key: str) -> None:
        """缝 B 明确拒绝（未落账）时标 failed，后续同键重试可释放该键。"""
        with self.write_transaction() as conn:
            conn.execute(
                "UPDATE rtc_outbox SET status = 'failed', updated_ts = ? "
                "WHERE uid = ? AND command = ? AND idempotency_key = ? AND status = 'pending'",
                (now_ms(), uid, command, key),
            )

    def record_rtc_write_ledger(self, uid: str, command: str, key: str, seq: int, ts: int) -> None:
        """登记该 outbox 键对应的网关 ledger 流水位置，重放时复用而不重复落账。"""
        with self.write_transaction() as conn:
            conn.execute(
                "UPDATE rtc_outbox SET ledger_seq = ?, ledger_ts = ? "
                "WHERE uid = ? AND command = ? AND idempotency_key = ?",
                (seq, ts, uid, command, key),
            )
