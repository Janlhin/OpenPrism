"""缝 A 扩展路由的网关侧持久化（全部落在 gateway.db，绝不触碰 rtc.db）。

由于 gateway/db.py 的基础 schema 固定，这里以 CREATE TABLE IF NOT EXISTS 幂等扩展
仅网关写入的表；不修改旧表结构，重复调用无副作用。
"""

from __future__ import annotations

import json
import re
import sqlite3
import threading
import uuid
from contextlib import contextmanager
from pathlib import Path
from typing import Any, Iterator

from ..db import GatewayDB, now_ms

_INITIALIZED: set[str] = set()
_INIT_LOCK = threading.Lock()

# #272 审查修复：running 行超过该阈值仍未收尾即判 stale（进程在 begin 与 finish 之间
# 崩溃的遗留行）。调度 tick 30s、单源抓取超时 10s，正常运行远小于 30 分钟。
MAX_SCAN_ROWS = 20_000
MAX_SEARCH_SCAN = 2_000

STALE_RUNNING_MS = 30 * 60 * 1000
# PR #272 评审发现：jobId 直接参与目录名与 SQL 键，必须限定为安全字符集。
_SAFE_JOB_ID = re.compile(r"[A-Za-z0-9_-]+")

_EXTENSION_SCHEMA = """
CREATE TABLE IF NOT EXISTS gw_model_providers (
    id TEXT PRIMARY KEY,
    uid TEXT NOT NULL,
    base_url TEXT NOT NULL,
    api_key_enc TEXT NOT NULL DEFAULT '',
    model TEXT NOT NULL,
    context_window INTEGER,
    platform TEXT,
    kind TEXT NOT NULL DEFAULT 'chat',
    multimodal INTEGER NOT NULL DEFAULT 0,
    created_ts INTEGER NOT NULL,
    updated_ts INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_gw_models_uid ON gw_model_providers(uid);

CREATE TABLE IF NOT EXISTS gw_active_model (
    uid TEXT PRIMARY KEY,
    provider_id TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS gw_widgets (
    id TEXT PRIMARY KEY,
    uid TEXT NOT NULL,
    kind TEXT NOT NULL,
    title TEXT NOT NULL,
    payload_json TEXT NOT NULL DEFAULT '{}',
    sort INTEGER NOT NULL DEFAULT 0,
    created_ts INTEGER NOT NULL,
    updated_ts INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_gw_widgets_uid ON gw_widgets(uid);

CREATE TABLE IF NOT EXISTS gw_agents (
    id TEXT PRIMARY KEY,
    uid TEXT NOT NULL,
    name TEXT NOT NULL,
    persona TEXT NOT NULL DEFAULT '',
    identity_json TEXT NOT NULL DEFAULT '{}',
    binding_json TEXT NOT NULL DEFAULT '{}',
    created_ts INTEGER NOT NULL,
    updated_ts INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_gw_agents_uid ON gw_agents(uid);

CREATE TABLE IF NOT EXISTS gw_notifications (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    uid TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'info',
    code TEXT NOT NULL DEFAULT 'NOTIFICATION',
    params_json TEXT NOT NULL DEFAULT '{}',
    read INTEGER NOT NULL DEFAULT 0,
    created_ts INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_gw_notifications_uid ON gw_notifications(uid, read);

CREATE TABLE IF NOT EXISTS gw_settings (
    uid TEXT NOT NULL,
    key TEXT NOT NULL,
    value_json TEXT NOT NULL DEFAULT '{}',
    PRIMARY KEY (uid, key)
);

-- 缝 A 回填：任务/定时任务自管域（RTC 缝 B 无此能力，OpenPrism#246/#248）
CREATE TABLE IF NOT EXISTS gw_task_meta (
    id TEXT PRIMARY KEY,
    uid TEXT NOT NULL,
    agent_id TEXT,
    tz_offset_minutes INTEGER NOT NULL DEFAULT 0,
    builtin TEXT,
    customized INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_gw_task_meta_uid ON gw_task_meta(uid);

CREATE TABLE IF NOT EXISTS gw_task_runs (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    uid TEXT NOT NULL,
    task_id TEXT NOT NULL,
    ts INTEGER NOT NULL,
    status TEXT NOT NULL,
    detail TEXT
);
CREATE INDEX IF NOT EXISTS idx_gw_task_runs_uid ON gw_task_runs(uid, task_id, seq);

CREATE TABLE IF NOT EXISTS gw_jobs (
    job_id TEXT PRIMARY KEY,
    uid TEXT NOT NULL,
    title TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    routine_id TEXT,
    prompt_template TEXT NOT NULL DEFAULT '',
    tool_allowlist_json TEXT NOT NULL DEFAULT '[]',
    output_dir TEXT NOT NULL DEFAULT '',
    require_review INTEGER NOT NULL DEFAULT 0,
    cron TEXT,
    created_ts INTEGER NOT NULL,
    updated_ts INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_gw_jobs_uid ON gw_jobs(uid);

CREATE TABLE IF NOT EXISTS gw_job_sources (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    uid TEXT NOT NULL,
    job_id TEXT NOT NULL,
    url TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS idx_gw_job_sources_job ON gw_job_sources(uid, job_id);

CREATE TABLE IF NOT EXISTS gw_job_runs (
    run_id TEXT PRIMARY KEY,
    uid TEXT NOT NULL,
    job_id TEXT NOT NULL,
    run_date TEXT NOT NULL,
    started_ts INTEGER NOT NULL,
    finished_ts INTEGER,
    status TEXT NOT NULL DEFAULT 'running',
    error_code TEXT,
    output_path TEXT,
    model TEXT,
    tool_calls INTEGER NOT NULL DEFAULT 0,
    tokens INTEGER NOT NULL DEFAULT 0,
    notes TEXT
);
CREATE INDEX IF NOT EXISTS idx_gw_job_runs_uid ON gw_job_runs(uid, job_id, run_date);
-- PR #272 评审发现：同 (uid, job_id, run_date) 只允许一条 running 行，由唯一索引
-- 兜底并发抢占，避免 DEFERRED 事务下 SELECT-then-INSERT 的 TOCTOU。
CREATE UNIQUE INDEX IF NOT EXISTS uq_gw_job_runs_running
ON gw_job_runs(uid, job_id, run_date) WHERE status = 'running';

CREATE TABLE IF NOT EXISTS gw_journal_entries (
    id TEXT PRIMARY KEY,
    uid TEXT NOT NULL,
    date TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'note',
    title TEXT NOT NULL DEFAULT '',
    content TEXT NOT NULL DEFAULT '',
    payload_json TEXT NOT NULL DEFAULT '{}',
    created_ts INTEGER NOT NULL,
    updated_ts INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_gw_journal_uid_date ON gw_journal_entries(uid, date);

-- #273：分析/索引/搜索按 (uid, 时间范围) 过滤，避免单请求全表扫 10 万行
CREATE INDEX IF NOT EXISTS idx_ledger_uid_kind_ts ON ledger(uid, kind, ts);
CREATE INDEX IF NOT EXISTS idx_ledger_uid_ts ON ledger(uid, ts);
CREATE INDEX IF NOT EXISTS idx_memory_uid_created ON memory_items(uid, created_ts);
CREATE INDEX IF NOT EXISTS idx_conversations_uid_created ON conversations(uid, created_ts);
CREATE INDEX IF NOT EXISTS idx_gw_notifications_uid_created ON gw_notifications(uid, created_ts);
-- #366：list_memory / list_notifications 的 ORDER BY 走索引，消除 TEMP B-TREE FOR ORDER BY
CREATE INDEX IF NOT EXISTS idx_memory_uid_updated ON memory_items(uid, updated_ts DESC, created_ts);
CREATE INDEX IF NOT EXISTS idx_gw_notifications_uid_seq ON gw_notifications(uid, seq DESC, created_ts);

-- 缝 A 回填（技能/MCP/设备同步）：仅网关写入的域表，全部带 uid 归属
CREATE TABLE IF NOT EXISTS gw_skills (
    id TEXT PRIMARY KEY,
    uid TEXT NOT NULL,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    when_to_use TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'ready',
    version TEXT,
    enabled INTEGER NOT NULL DEFAULT 1,
    image_tag TEXT,
    install_mode TEXT NOT NULL DEFAULT 'local',
    install_error TEXT,
    body TEXT NOT NULL DEFAULT '',
    created_ts INTEGER NOT NULL,
    updated_ts INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_gw_skills_uid ON gw_skills(uid);

CREATE TABLE IF NOT EXISTS gw_mcps (
    id TEXT PRIMARY KEY,
    uid TEXT NOT NULL,
    name TEXT NOT NULL,
    url TEXT NOT NULL,
    created_ts INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_gw_mcps_uid ON gw_mcps(uid);

CREATE TABLE IF NOT EXISTS gw_sync_settings (
    uid TEXT PRIMARY KEY,
    repo_dir TEXT NOT NULL DEFAULT '',
    branch TEXT NOT NULL DEFAULT 'main',
    author_name TEXT NOT NULL DEFAULT '',
    author_email TEXT NOT NULL DEFAULT '',
    enabled INTEGER NOT NULL DEFAULT 0,
    last_sync_ts INTEGER,
    updated_ts INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS gw_sync_remotes (
    id TEXT PRIMARY KEY,
    uid TEXT NOT NULL,
    name TEXT NOT NULL,
    url TEXT NOT NULL DEFAULT '',
    branch TEXT NOT NULL DEFAULT '',
    auth_user TEXT NOT NULL DEFAULT '',
    token_enc TEXT NOT NULL DEFAULT '',
    enabled INTEGER NOT NULL DEFAULT 1,
    platform TEXT NOT NULL DEFAULT 'github',
    repo_type TEXT NOT NULL DEFAULT '',
    last_ok INTEGER,
    last_ts INTEGER,
    last_error TEXT,
    created_ts INTEGER NOT NULL,
    updated_ts INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_gw_sync_remotes_uid ON gw_sync_remotes(uid);

CREATE TABLE IF NOT EXISTS gw_sync_plans (
    uid TEXT NOT NULL,
    plan_id TEXT NOT NULL,
    title TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'todo',
    payload_json TEXT NOT NULL DEFAULT '{}',
    updated_ts INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (uid, plan_id)
);

"""

_RUNNING_UNIQUE_INDEX = (
    "CREATE UNIQUE INDEX IF NOT EXISTS uq_gw_job_runs_running "
    "ON gw_job_runs(uid, job_id, run_date) WHERE status = 'running'"
)

# 清理旧库可能残留的同键重复 running 行，保证唯一索引可幂等建立。
_RESOLVE_DUP_RUNNING_SQL = """
UPDATE gw_job_runs
SET status = 'failed', error_code = 'STALE_RUNNING_TIMEOUT',
    finished_ts = ?, notes = '同键重复 running 行，迁移时判定为遗留并转 failed'
WHERE status = 'running' AND run_id IN (
    SELECT run_id FROM (
        SELECT run_id, ROW_NUMBER() OVER (
            PARTITION BY uid, job_id, run_date ORDER BY started_ts DESC, rowid DESC
        ) AS rn FROM gw_job_runs WHERE status = 'running'
    ) WHERE rn > 1
)
"""


def ensure_schema(db: GatewayDB | Path | str) -> None:
    gateway = db if isinstance(db, GatewayDB) else GatewayDB(db)
    marker = str(gateway.path.resolve())
    with _INIT_LOCK:
        if marker not in _INITIALIZED:
            with gateway.transaction() as conn:
                conn.executescript(_EXTENSION_SCHEMA)
            _INITIALIZED.add(marker)
        # 幂等补建唯一索引（覆盖在索引引入前已初始化的旧库）
        with gateway.write_transaction() as conn:
            conn.execute(_RESOLVE_DUP_RUNNING_SQL, (now_ms(),))
            conn.execute(_RUNNING_UNIQUE_INDEX)


def dumps(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


def loads(raw: str | None, default: Any = None) -> Any:
    if not raw:
        return default if default is not None else {}
    try:
        return json.loads(raw)
    except (ValueError, TypeError):
        return default if default is not None else {}


_SEARCH_SOURCES: dict[str, tuple[str, tuple[str, ...], str, str]] = {
    # source -> (table, like columns, order column, extra where)
    "memory": ("memory_items", ("content", "topic"), "created_ts", ""),
    "journal": ("gw_journal_entries", ("content", "title"), "created_ts", ""),
    "ledger": ("ledger", ("payload_json",), "seq", "AND voided = 0"),
    "conversations": ("conversations", ("title",), "created_ts", ""),
    "notifications": ("gw_notifications", ("params_json", "code", "kind"), "seq", ""),
}


# #366：journal/index 按用户时区分桶计数，子查询先按既有加载口径裁剪到 MAX_SCAN_ROWS，
# 再在 SQL 层过滤并 GROUP BY 日期，结果行数与活跃日期数同量级（参数：tz_ms, uid, limit）。
_JOURNAL_DATE_COUNT_SQL: dict[str, str] = {
    "flows": (
        "SELECT date((ts + ?) / 1000.0, 'unixepoch') AS d, COUNT(*) FROM ("
        "SELECT ts, voided, payload_json FROM ledger "
        "WHERE uid = ? AND kind = 'event' ORDER BY seq DESC LIMIT ?"
        ") WHERE voided = 0 AND COALESCE(json_extract(payload_json, '$.category'), '') != '' "
        "AND json_extract(payload_json, '$.category') != 0 GROUP BY d"
    ),
    "checkins": (
        "SELECT date((ts + ?) / 1000.0, 'unixepoch') AS d, COUNT(*) FROM ("
        "SELECT ts, voided, payload_json FROM ledger "
        "WHERE uid = ? AND kind = 'checkin' ORDER BY seq DESC LIMIT ?"
        ") WHERE voided = 0 AND COALESCE(json_type(payload_json, '$.done'), '') != 'false' GROUP BY d"
    ),
    "memories": (
        "SELECT date((created_ts + ?) / 1000.0, 'unixepoch') AS d, COUNT(*) FROM ("
        "SELECT created_ts FROM memory_items WHERE uid = ? ORDER BY updated_ts DESC LIMIT ?"
        ") GROUP BY d"
    ),
    "notifications": (
        "SELECT date((created_ts + ?) / 1000.0, 'unixepoch') AS d, COUNT(*) FROM ("
        "SELECT created_ts FROM gw_notifications WHERE uid = ? ORDER BY seq DESC LIMIT ?"
        ") GROUP BY d"
    ),
}


def _like_pattern(needle: str) -> str:
    escaped = needle.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
    return f"%{escaped}%"


class RouteStore:
    """所有 SQL 均强制带 uid 归属条件，避免跨用户串读/串写。"""

    def __init__(self, db: GatewayDB) -> None:
        ensure_schema(db)
        self.db = db

    @contextmanager
    def transaction(self) -> Iterator[sqlite3.Connection]:
        with self.db.transaction() as conn:
            yield conn

    @contextmanager
    def write_transaction(self) -> Iterator[sqlite3.Connection]:
        """先拿写锁的事务，供「先判后写」路径使用。"""
        with self.db.write_transaction() as conn:
            yield conn

    # ── 通用设置 ────────────────────────────────────────────
    def get_setting(self, uid: str, key: str, default: Any = None) -> Any:
        with self.transaction() as conn:
            row = conn.execute(
                "SELECT value_json FROM gw_settings WHERE uid = ? AND key = ?", (uid, key)
            ).fetchone()
        return loads(row["value_json"], default) if row else default

    def set_setting(self, uid: str, key: str, value: Any) -> None:
        with self.transaction() as conn:
            conn.execute(
                "INSERT INTO gw_settings (uid, key, value_json) VALUES (?, ?, ?) "
                "ON CONFLICT(uid, key) DO UPDATE SET value_json = excluded.value_json",
                (uid, key, dumps(value)),
            )

    # ── 事件流水 ────────────────────────────────────────────
    def list_events(
        self, uid: str, *, limit: int = 500, ts_from: int | None = None, ts_to: int | None = None
    ) -> list[dict[str, Any]]:
        return self.list_events_with_truncation(
            uid, limit=limit, ts_from=ts_from, ts_to=ts_to
        )[0]

    def rewrite_event_category(self, uid: str, source: str, target: str) -> int:
        """作废旧流水并追加等价新流水：账本只追加，不原地改行。"""
        events = self.list_events(uid)
        moved = 0
        for entry in events:
            payload = entry["payload"]
            if entry["voided"] or payload.get("category") != source:
                continue
            self.db.void_ledger(uid, entry["seq"])
            new_payload = dict(payload)
            new_payload["category"] = target
            self.db.append_ledger(uid, "event", new_payload, ts=entry["ts"])
            moved += 1
        return moved

    # ── 通知 ────────────────────────────────────────────────
    def add_notification(
        self, uid: str, code: str, params: dict[str, Any] | None = None, kind: str = "info"
    ) -> dict[str, Any]:
        ts = now_ms()
        with self.transaction() as conn:
            cur = conn.execute(
                "INSERT INTO gw_notifications (uid, kind, code, params_json, read, created_ts) "
                "VALUES (?, ?, ?, ?, 0, ?)",
                (uid, kind, code, dumps(params or {}), ts),
            )
            seq = int(cur.lastrowid)
        return {
            "seq": seq,
            "kind": kind,
            "code": code,
            "params": params or {},
            "read": False,
            "createdTs": ts,
        }

    def list_notifications(
        self,
        uid: str,
        *,
        unread_only: bool = False,
        limit: int | None = None,
        ts_from: int | None = None,
        ts_to: int | None = None,
    ) -> list[dict[str, Any]]:
        sql = "SELECT * FROM gw_notifications WHERE uid = ?"
        args: list[Any] = [uid]
        if unread_only:
            sql += " AND read = 0"
        if ts_from is not None:
            sql += " AND created_ts >= ?"
            args.append(ts_from)
        if ts_to is not None:
            sql += " AND created_ts < ?"
            args.append(ts_to)
        sql += " ORDER BY seq DESC"
        if limit is not None:
            sql += " LIMIT ?"
            args.append(limit)
        with self.transaction() as conn:
            rows = conn.execute(sql, args).fetchall()
        return [
            {
                "seq": r["seq"],
                "kind": r["kind"],
                "code": r["code"],
                "params": loads(r["params_json"]),
                "read": bool(r["read"]),
                "createdTs": r["created_ts"],
            }
            for r in rows
        ]

    def mark_notifications_read(self, uid: str, seq: int | None = None, *, all_read: bool = False) -> int:
        if not all_read and seq is None:
            return 0
        sql = "UPDATE gw_notifications SET read = 1 WHERE uid = ?"
        args: list[Any] = [uid]
        if not all_read:
            sql += " AND seq = ?"
            args.append(seq)
        with self.transaction() as conn:
            return conn.execute(sql, args).rowcount

    # ── 模型供应商（Key 只以密文落库） ───────────────────────
    def insert_model(self, uid: str, record: dict[str, Any]) -> None:
        with self.transaction() as conn:
            conn.execute(
                """INSERT INTO gw_model_providers
                   (id, uid, base_url, api_key_enc, model, context_window, platform, kind, multimodal, created_ts, updated_ts)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                (
                    record["id"], uid, record["baseURL"], record["apiKeyEnc"], record["model"],
                    record.get("contextWindow"), record.get("platform"), record.get("kind", "chat"),
                    1 if record.get("multimodal") else 0, now_ms(), now_ms(),
                ),
            )

    def get_model(self, uid: str, model_id: str) -> dict[str, Any] | None:
        with self.transaction() as conn:
            row = conn.execute(
                "SELECT * FROM gw_model_providers WHERE id = ? AND uid = ?", (model_id, uid)
            ).fetchone()
        return dict(row) if row else None

    def list_models(self, uid: str) -> list[dict[str, Any]]:
        with self.transaction() as conn:
            rows = conn.execute(
                "SELECT * FROM gw_model_providers WHERE uid = ? ORDER BY created_ts, id", (uid,)
            ).fetchall()
        return [dict(r) for r in rows]

    def update_model(self, uid: str, model_id: str, patch: dict[str, Any]) -> bool:
        cols: dict[str, Any] = {}
        mapping = {
            "baseURL": "base_url",
            "apiKeyEnc": "api_key_enc",
            "model": "model",
            "contextWindow": "context_window",
            "platform": "platform",
            "kind": "kind",
        }
        for key, col in mapping.items():
            if key in patch:
                cols[col] = patch[key]
        if "multimodal" in patch:
            cols["multimodal"] = 1 if patch["multimodal"] else 0
        if not cols:
            return True
        cols["updated_ts"] = now_ms()
        assignments = ", ".join(f"{k} = ?" for k in cols)
        with self.transaction() as conn:
            cur = conn.execute(
                f"UPDATE gw_model_providers SET {assignments} WHERE id = ? AND uid = ?",
                (*cols.values(), model_id, uid),
            )
        return cur.rowcount > 0

    def delete_model(self, uid: str, model_id: str) -> bool:
        with self.transaction() as conn:
            cur = conn.execute("DELETE FROM gw_model_providers WHERE id = ? AND uid = ?", (model_id, uid))
            conn.execute("DELETE FROM gw_active_model WHERE uid = ? AND provider_id = ?", (uid, model_id))
        return cur.rowcount > 0

    def get_active_model(self, uid: str) -> str | None:
        with self.transaction() as conn:
            row = conn.execute("SELECT provider_id FROM gw_active_model WHERE uid = ?", (uid,)).fetchone()
        return row["provider_id"] if row else None

    def set_active_model(self, uid: str, provider_id: str | None) -> None:
        with self.transaction() as conn:
            if provider_id is None:
                conn.execute("DELETE FROM gw_active_model WHERE uid = ?", (uid,))
            else:
                conn.execute(
                    "INSERT INTO gw_active_model (uid, provider_id) VALUES (?, ?) "
                    "ON CONFLICT(uid) DO UPDATE SET provider_id = excluded.provider_id",
                    (uid, provider_id),
                )

    # ── 小组件 ──────────────────────────────────────────────
    def insert_widget(self, uid: str, widget_id: str, kind: str, title: str, payload: Any, sort: int) -> dict[str, Any]:
        ts = now_ms()
        with self.transaction() as conn:
            conn.execute(
                """INSERT INTO gw_widgets (id, uid, kind, title, payload_json, sort, created_ts, updated_ts)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?)""",
                (widget_id, uid, kind, title, dumps(payload), sort, ts, ts),
            )
        return {
            "id": widget_id, "kind": kind, "title": title, "payload": payload,
            "sort": sort, "createdTs": ts,
        }

    def get_widget(self, uid: str, widget_id: str) -> dict[str, Any] | None:
        with self.transaction() as conn:
            row = conn.execute(
                "SELECT * FROM gw_widgets WHERE id = ? AND uid = ?", (widget_id, uid)
            ).fetchone()
        return self._widget_view(row) if row else None

    def list_widgets(self, uid: str) -> list[dict[str, Any]]:
        with self.transaction() as conn:
            rows = conn.execute(
                "SELECT * FROM gw_widgets WHERE uid = ? ORDER BY sort, created_ts, id", (uid,)
            ).fetchall()
        return [self._widget_view(r) for r in rows]

    def update_widget(self, uid: str, widget_id: str, patch: dict[str, Any]) -> bool:
        cols: dict[str, Any] = {}
        if "title" in patch:
            cols["title"] = patch["title"]
        if "payload" in patch:
            cols["payload_json"] = dumps(patch["payload"])
        if "sort" in patch:
            cols["sort"] = patch["sort"]
        if not cols:
            return True
        cols["updated_ts"] = now_ms()
        assignments = ", ".join(f"{k} = ?" for k in cols)
        with self.transaction() as conn:
            cur = conn.execute(
                f"UPDATE gw_widgets SET {assignments} WHERE id = ? AND uid = ?",
                (*cols.values(), widget_id, uid),
            )
        return cur.rowcount > 0

    def delete_widget(self, uid: str, widget_id: str) -> bool:
        with self.transaction() as conn:
            cur = conn.execute("DELETE FROM gw_widgets WHERE id = ? AND uid = ?", (widget_id, uid))
        return cur.rowcount > 0

    @staticmethod
    def _widget_view(row: sqlite3.Row) -> dict[str, Any]:
        return {
            "id": row["id"],
            "kind": row["kind"],
            "title": row["title"],
            "payload": loads(row["payload_json"]),
            "sort": row["sort"],
            "createdTs": row["created_ts"],
        }

    # ── 伙伴配置 ────────────────────────────────────────────
    def insert_agent(
        self, uid: str, agent_id: str, name: str, persona: str, identity: dict[str, Any], binding: dict[str, Any]
    ) -> dict[str, Any]:
        ts = now_ms()
        with self.transaction() as conn:
            conn.execute(
                """INSERT INTO gw_agents (id, uid, name, persona, identity_json, binding_json, created_ts, updated_ts)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?)""",
                (agent_id, uid, name, persona, dumps(identity), dumps(binding), ts, ts),
            )
        return self._agent_view(
            {"id": agent_id, "name": name, "persona": persona, "identity_json": dumps(identity),
             "binding_json": dumps(binding), "created_ts": ts, "updated_ts": ts},
            with_persona=True,
        )

    def get_agent(self, uid: str, agent_id: str) -> dict[str, Any] | None:
        with self.transaction() as conn:
            row = conn.execute(
                "SELECT * FROM gw_agents WHERE id = ? AND uid = ?", (agent_id, uid)
            ).fetchone()
        return self._agent_view(dict(row), with_persona=True) if row else None

    def list_agents(self, uid: str) -> list[dict[str, Any]]:
        with self.transaction() as conn:
            rows = conn.execute(
                "SELECT * FROM gw_agents WHERE uid = ? ORDER BY created_ts, id", (uid,)
            ).fetchall()
        return [self._agent_view(dict(r)) for r in rows]

    def update_agent(self, uid: str, agent_id: str, patch: dict[str, Any]) -> bool:
        cols: dict[str, Any] = {}
        if "name" in patch:
            cols["name"] = patch["name"]
        if "persona" in patch:
            cols["persona"] = patch["persona"]
        if "identity" in patch:
            cols["identity_json"] = dumps(patch["identity"])
        if "binding" in patch:
            cols["binding_json"] = dumps(patch["binding"])
        if not cols:
            return True
        cols["updated_ts"] = now_ms()
        assignments = ", ".join(f"{k} = ?" for k in cols)
        with self.transaction() as conn:
            cur = conn.execute(
                f"UPDATE gw_agents SET {assignments} WHERE id = ? AND uid = ?",
                (*cols.values(), agent_id, uid),
            )
        return cur.rowcount > 0

    def delete_agent(self, uid: str, agent_id: str) -> bool:
        with self.transaction() as conn:
            cur = conn.execute("DELETE FROM gw_agents WHERE id = ? AND uid = ?", (agent_id, uid))
        return cur.rowcount > 0

    @staticmethod
    def _agent_view(row: dict[str, Any], *, with_persona: bool = False) -> dict[str, Any]:
        view: dict[str, Any] = {
            "id": row["id"],
            "name": row["name"],
            "identity": loads(row["identity_json"]),
            "binding": loads(row["binding_json"]),
            "createdTs": row["created_ts"],
        }
        if with_persona:
            view["persona"] = row["persona"]
        return view

    # ── 记忆条目（沿用基础表） ────────────────────────────────
    def insert_memory(
        self, uid: str, item_id: str, kind: str, status: str, topic: str, content: str, importance: int
    ) -> dict[str, Any]:
        ts = now_ms()
        with self.transaction() as conn:
            conn.execute(
                """INSERT INTO memory_items (id, uid, kind, status, topic, content, importance, created_ts, updated_ts)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                (item_id, uid, kind, status, topic, content, importance, ts, ts),
            )
        return {
            "id": item_id, "kind": kind, "status": status, "topic": topic,
            "content": content, "importance": importance, "createdTs": ts,
        }

    def get_memory(self, uid: str, item_id: str) -> dict[str, Any] | None:
        with self.transaction() as conn:
            row = conn.execute(
                "SELECT * FROM memory_items WHERE id = ? AND uid = ?", (item_id, uid)
            ).fetchone()
        return self._memory_view(row) if row else None

    def list_memory(
        self,
        uid: str,
        *,
        kind: str | None = None,
        status: str | None = None,
        limit: int = 200,
        ts_from: int | None = None,
        ts_to: int | None = None,
    ) -> list[dict[str, Any]]:
        sql = "SELECT * FROM memory_items WHERE uid = ?"
        args: list[Any] = [uid]
        if kind is not None:
            sql += " AND kind = ?"
            args.append(kind)
        if status is not None:
            sql += " AND status = ?"
            args.append(status)
        if ts_from is not None:
            sql += " AND created_ts >= ?"
            args.append(ts_from)
        if ts_to is not None:
            sql += " AND created_ts < ?"
            args.append(ts_to)
        sql += " ORDER BY updated_ts DESC LIMIT ?"
        args.append(limit)
        with self.transaction() as conn:
            rows = conn.execute(sql, args).fetchall()
        return [self._memory_view(r) for r in rows]

    def update_memory(self, uid: str, item_id: str, patch: dict[str, Any]) -> bool:
        cols: dict[str, Any] = {}
        for key in ("content", "importance", "topic", "status", "kind"):
            if key in patch:
                cols[key] = patch[key]
        if not cols:
            return True
        cols["updated_ts"] = now_ms()
        assignments = ", ".join(f"{k} = ?" for k in cols)
        with self.transaction() as conn:
            cur = conn.execute(
                f"UPDATE memory_items SET {assignments} WHERE id = ? AND uid = ?",
                (*cols.values(), item_id, uid),
            )
        return cur.rowcount > 0

    def delete_memory(self, uid: str, item_id: str) -> bool:
        with self.transaction() as conn:
            cur = conn.execute("DELETE FROM memory_items WHERE id = ? AND uid = ?", (item_id, uid))
        return cur.rowcount > 0

    def clear_memory(self, uid: str) -> int:
        with self.transaction() as conn:
            cur = conn.execute("DELETE FROM memory_items WHERE uid = ?", (uid,))
        return cur.rowcount

    @staticmethod
    def _memory_view(row: sqlite3.Row) -> dict[str, Any]:
        return {
            "id": row["id"],
            "kind": row["kind"],
            "status": row["status"],
            "topic": row["topic"],
            "content": row["content"],
            "importance": row["importance"],
            "createdTs": row["created_ts"],
        }

    # ── 计划 / 容器（沿用基础表） ─────────────────────────────
    def get_plan(self, uid: str, plan_id: str) -> dict[str, Any] | None:
        return self.db.get_plan(uid, plan_id)

    def get_container(self, uid: str, container_id: str) -> dict[str, Any] | None:
        with self.transaction() as conn:
            row = conn.execute(
                "SELECT container_id, name FROM containers WHERE container_id = ? AND uid = ?",
                (container_id, uid),
            ).fetchone()
        return {"containerId": row["container_id"], "name": row["name"]} if row else None

    def update_container(self, uid: str, container_id: str, name: str) -> bool:
        with self.transaction() as conn:
            cur = conn.execute(
                "UPDATE containers SET name = ? WHERE container_id = ? AND uid = ?",
                (name, container_id, uid),
            )
        return cur.rowcount > 0

    def delete_container(self, uid: str, container_id: str) -> bool:
        with self.transaction() as conn:
            cur = conn.execute(
                "UPDATE plans SET container_id = NULL WHERE uid = ? AND container_id = ?", (uid, container_id)
            )
            cur = conn.execute(
                "DELETE FROM containers WHERE container_id = ? AND uid = ?", (container_id, uid)
            )
        return cur.rowcount > 0

    # ── 任务（tasks 基础表 + gw_task_meta 扩展） ──────────────
    def get_task_full(self, uid: str, task_id: str) -> dict[str, Any] | None:
        """基础 tasks 行 + gw_task_meta 扩展列（均按 uid 归属过滤）。"""
        with self.transaction() as conn:
            row = conn.execute(
                "SELECT t.*, m.agent_id, m.tz_offset_minutes, m.builtin, m.customized "
                "FROM tasks t LEFT JOIN gw_task_meta m ON m.id = t.id "
                "WHERE t.id = ? AND t.uid = ?",
                (task_id, uid),
            ).fetchone()
        return dict(row) if row else None

    def list_tasks_full(self, uid: str) -> list[dict[str, Any]]:
        with self.transaction() as conn:
            rows = conn.execute(
                "SELECT t.*, m.agent_id, m.tz_offset_minutes, m.builtin, m.customized "
                "FROM tasks t LEFT JOIN gw_task_meta m ON m.id = t.id "
                "WHERE t.uid = ? ORDER BY t.created_ts, t.id",
                (uid,),
            ).fetchall()
        return [dict(r) for r in rows]

    def list_enabled_tasks(self) -> list[dict[str, Any]]:
        """调度器全量扫描用：跨 uid 的启用任务（含扩展列）。"""
        with self.transaction() as conn:
            rows = conn.execute(
                "SELECT t.*, m.agent_id, m.tz_offset_minutes, m.builtin, m.customized, u.tz_offset_minutes AS user_tz "
                "FROM tasks t LEFT JOIN gw_task_meta m ON m.id = t.id "
                "LEFT JOIN users u ON u.uid = t.uid "
                "WHERE t.enabled = 1"
            ).fetchall()
        return [dict(r) for r in rows]

    def update_task(self, uid: str, task_id: str, patch: dict[str, Any]) -> bool:
        cols: dict[str, Any] = {}
        for key in ("title", "instruction", "notify_channel"):
            if key in patch:
                cols[key] = patch[key]
        if "trigger" in patch:
            cols["trigger_json"] = dumps(patch["trigger"])
        if "enabled" in patch:
            cols["enabled"] = 1 if patch["enabled"] else 0
        if "last_run_ts" in patch:
            cols["last_run_ts"] = patch["last_run_ts"]
        if not cols:
            return True
        cols["updated_ts"] = now_ms()
        assignments = ", ".join(f"{k} = ?" for k in cols)
        with self.transaction() as conn:
            cur = conn.execute(
                f"UPDATE tasks SET {assignments} WHERE id = ? AND uid = ?",
                (*cols.values(), task_id, uid),
            )
        return cur.rowcount > 0

    def delete_task(self, uid: str, task_id: str) -> bool:
        with self.transaction() as conn:
            cur = conn.execute("DELETE FROM tasks WHERE id = ? AND uid = ?", (task_id, uid))
            conn.execute("DELETE FROM gw_task_meta WHERE id = ? AND uid = ?", (task_id, uid))
            conn.execute("DELETE FROM gw_task_runs WHERE task_id = ? AND uid = ?", (task_id, uid))
        return cur.rowcount > 0

    def put_task_meta(
        self,
        uid: str,
        task_id: str,
        *,
        agent_id: str | None = None,
        tz_offset_minutes: int = 0,
        builtin: str | None = None,
        customized: bool = False,
    ) -> None:
        with self.transaction() as conn:
            conn.execute(
                """INSERT INTO gw_task_meta (id, uid, agent_id, tz_offset_minutes, builtin, customized)
                   VALUES (?, ?, ?, ?, ?, ?)
                   ON CONFLICT(id) DO UPDATE SET
                     agent_id = COALESCE(excluded.agent_id, gw_task_meta.agent_id),
                     tz_offset_minutes = excluded.tz_offset_minutes,
                     builtin = COALESCE(excluded.builtin, gw_task_meta.builtin),
                     customized = excluded.customized""",
                (task_id, uid, agent_id, tz_offset_minutes, builtin, 1 if customized else 0),
            )

    def insert_task_run(
        self, uid: str, task_id: str, status: str, detail: str | None = None, *, ts: int | None = None
    ) -> dict[str, Any]:
        ts = now_ms() if ts is None else ts
        with self.transaction() as conn:
            cur = conn.execute(
                "INSERT INTO gw_task_runs (uid, task_id, ts, status, detail) VALUES (?, ?, ?, ?, ?)",
                (uid, task_id, ts, status, detail),
            )
            seq = int(cur.lastrowid)
        return {"seq": seq, "ts": ts, "status": status, "detail": detail}

    def list_task_runs(self, uid: str, task_id: str, *, limit: int = 100) -> list[dict[str, Any]]:
        with self.transaction() as conn:
            rows = conn.execute(
                "SELECT * FROM gw_task_runs WHERE uid = ? AND task_id = ? ORDER BY seq ASC LIMIT ?",
                (uid, task_id, limit),
            ).fetchall()
        return [
            {"ts": r["ts"], "status": r["status"], "detail": r["detail"]}
            for r in rows
        ]

    def last_task_run(self, uid: str, task_id: str) -> dict[str, Any] | None:
        with self.transaction() as conn:
            row = conn.execute(
                "SELECT * FROM gw_task_runs WHERE uid = ? AND task_id = ? ORDER BY seq DESC LIMIT 1",
                (uid, task_id),
            ).fetchone()
        return {"ts": row["ts"], "status": row["status"], "detail": row["detail"]} if row else None

    # ── 定时简报（jobs 自管域） ──────────────────────────────
    def insert_job(self, uid: str, job_id: str, record: dict[str, Any]) -> dict[str, Any]:
        if not _SAFE_JOB_ID.fullmatch(job_id):
            raise ValueError("jobId 仅允许字母、数字、下划线与连字符")
        ts = now_ms()
        with self.transaction() as conn:
            conn.execute(
                """INSERT INTO gw_jobs (job_id, uid, title, enabled, routine_id, prompt_template,
                   tool_allowlist_json, output_dir, require_review, cron, created_ts, updated_ts)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                (
                    job_id, uid, record["title"], 1 if record.get("enabled", True) else 0,
                    record.get("routineId"), record.get("promptTemplate", ""),
                    dumps(record.get("toolAllowlist", [])), record.get("outputDir", ""),
                    1 if record.get("requireReview") else 0, record.get("cron"), ts, ts,
                ),
            )
        for src in record.get("sources", []):
            self.insert_job_source(uid, job_id, src)
        return self.get_job(uid, job_id)  # type: ignore[return-value]

    def get_job(self, uid: str, job_id: str) -> dict[str, Any] | None:
        with self.transaction() as conn:
            row = conn.execute(
                "SELECT * FROM gw_jobs WHERE job_id = ? AND uid = ?", (job_id, uid)
            ).fetchone()
        return self._job_view(dict(row)) if row else None

    def list_jobs(self, uid: str) -> list[dict[str, Any]]:
        with self.transaction() as conn:
            rows = conn.execute(
                "SELECT * FROM gw_jobs WHERE uid = ? ORDER BY created_ts, job_id", (uid,)
            ).fetchall()
        return [self._job_view(dict(r)) for r in rows]

    def list_enabled_jobs(self) -> list[dict[str, Any]]:
        with self.transaction() as conn:
            rows = conn.execute(
                "SELECT j.*, u.tz_offset_minutes AS user_tz FROM gw_jobs j "
                "LEFT JOIN users u ON u.uid = j.uid WHERE j.enabled = 1"
            ).fetchall()
        return [dict(r) for r in rows]

    def update_job(self, uid: str, job_id: str, patch: dict[str, Any]) -> bool:
        cols: dict[str, Any] = {}
        mapping = {
            "title": "title",
            "routineId": "routine_id",
            "promptTemplate": "prompt_template",
            "outputDir": "output_dir",
            "cron": "cron",
        }
        for key, col in mapping.items():
            if key in patch:
                cols[col] = patch[key]
        if "enabled" in patch:
            cols["enabled"] = 1 if patch["enabled"] else 0
        if "requireReview" in patch:
            cols["require_review"] = 1 if patch["requireReview"] else 0
        if "toolAllowlist" in patch:
            cols["tool_allowlist_json"] = dumps(patch["toolAllowlist"])
        if not cols:
            return True
        cols["updated_ts"] = now_ms()
        assignments = ", ".join(f"{k} = ?" for k in cols)
        with self.transaction() as conn:
            cur = conn.execute(
                f"UPDATE gw_jobs SET {assignments} WHERE job_id = ? AND uid = ?",
                (*cols.values(), job_id, uid),
            )
        return cur.rowcount > 0

    def delete_job(self, uid: str, job_id: str) -> bool:
        with self.transaction() as conn:
            cur = conn.execute("DELETE FROM gw_jobs WHERE job_id = ? AND uid = ?", (job_id, uid))
            conn.execute("DELETE FROM gw_job_sources WHERE job_id = ? AND uid = ?", (job_id, uid))
            conn.execute("DELETE FROM gw_job_runs WHERE job_id = ? AND uid = ?", (job_id, uid))
        return cur.rowcount > 0

    @staticmethod
    def _job_view(row: dict[str, Any]) -> dict[str, Any]:
        return {
            "jobId": row["job_id"],
            "uid": row["uid"],
            "title": row["title"],
            "enabled": bool(row["enabled"]),
            "routineId": row["routine_id"],
            "promptTemplate": row["prompt_template"],
            "toolAllowlist": loads(row["tool_allowlist_json"], []),
            "outputDir": row["output_dir"],
            "requireReview": bool(row["require_review"]),
            "cron": row["cron"],
            "createdTs": row["created_ts"],
            "updatedTs": row["updated_ts"],
        }

    def insert_job_source(self, uid: str, job_id: str, url: str, *, enabled: bool = True) -> None:
        if not _SAFE_JOB_ID.fullmatch(job_id):
            raise ValueError("jobId 仅允许字母、数字、下划线与连字符")
        with self.transaction() as conn:
            conn.execute(
                "INSERT INTO gw_job_sources (uid, job_id, url, enabled) VALUES (?, ?, ?, ?)",
                (uid, job_id, url, 1 if enabled else 0),
            )

    def list_job_sources(self, uid: str, job_id: str, *, enabled_only: bool = False) -> list[dict[str, Any]]:
        sql = "SELECT * FROM gw_job_sources WHERE uid = ? AND job_id = ?"
        if enabled_only:
            sql += " AND enabled = 1"  # #113：禁用源不进入抓取，也不计入 partial 判定
        sql += " ORDER BY seq"
        with self.transaction() as conn:
            rows = conn.execute(sql, (uid, job_id)).fetchall()
        return [dict(r) for r in rows]

    def begin_job_run(self, uid: str, job_id: str, run_date: str, run_id: str, started_ts: int) -> str:
        """#109：同一 (job_id, run_date) 处于 running 时拒绝并发执行，返回 'conflict'。

        #272 审查修复：running 行超过 STALE_RUNNING_MS 仍未收尾（进程崩溃遗留）按
        stale 处理——转 failed 留痕并放行新 run，避免该 (job, run_date) 永久
        conflict、调度器每 30s tick 无限重试。
        """
        # PR #272 评审发现：DEFERRED 事务下 SELECT-then-INSERT 并发会升级写锁失败
        # （SQLITE_BUSY/500）或重复执行；改 BEGIN IMMEDIATE 串行化，并由部分唯一
        # 索引 uq_gw_job_runs_running 兜底冲突。
        with self.write_transaction() as conn:
            existing = conn.execute(
                "SELECT run_id, status, started_ts FROM gw_job_runs WHERE uid = ? AND job_id = ? AND run_date = ? ORDER BY started_ts DESC LIMIT 1",
                (uid, job_id, run_date),
            ).fetchone()
            if existing is not None and existing["status"] == "running":
                if now_ms() - existing["started_ts"] <= STALE_RUNNING_MS:
                    return "conflict"
                conn.execute(
                    "UPDATE gw_job_runs SET status = 'failed', error_code = 'STALE_RUNNING_TIMEOUT', "
                    "finished_ts = ?, notes = ? WHERE run_id = ? AND uid = ?",
                    (
                        now_ms(),
                        "running 行超时未收尾，判定为进程中断遗留，自动转 failed（PR #272 评审发现）",
                        existing["run_id"], uid,
                    ),
                )
            try:
                conn.execute(
                    """INSERT INTO gw_job_runs (run_id, uid, job_id, run_date, started_ts, status)
                       VALUES (?, ?, ?, ?, ?, 'running')""",
                    (run_id, uid, job_id, run_date, started_ts),
                )
            except sqlite3.IntegrityError:
                return "conflict"
        return "created"

    def finish_job_run(self, uid: str, run_id: str, patch: dict[str, Any]) -> dict[str, Any] | None:
        with self.transaction() as conn:
            row = conn.execute(
                "SELECT * FROM gw_job_runs WHERE run_id = ? AND uid = ?", (run_id, uid)
            ).fetchone()
            if row is None:
                return None
            merged = dict(row)
            for key, col in (
                ("status", "status"), ("errorCode", "error_code"), ("outputPath", "output_path"),
                ("model", "model"), ("toolCalls", "tool_calls"), ("tokens", "tokens"), ("notes", "notes"),
            ):
                if key in patch:
                    merged[col] = patch[key]
            merged["finished_ts"] = patch.get("finishedTs", now_ms())
            conn.execute(
                """UPDATE gw_job_runs SET finished_ts = ?, status = ?, error_code = ?, output_path = ?,
                   model = ?, tool_calls = ?, tokens = ?, notes = ? WHERE run_id = ? AND uid = ?""",
                (
                    merged["finished_ts"], merged["status"], merged["error_code"], merged["output_path"],
                    merged["model"], merged["tool_calls"], merged["tokens"], merged["notes"], run_id, uid,
                ),
            )
        return self.get_job_run(uid, run_id)

    def get_job_run(self, uid: str, run_id: str) -> dict[str, Any] | None:
        with self.transaction() as conn:
            row = conn.execute(
                "SELECT * FROM gw_job_runs WHERE run_id = ? AND uid = ?", (run_id, uid)
            ).fetchone()
        return self._job_run_view(dict(row)) if row else None

    def list_job_runs(self, uid: str, job_id: str, *, limit: int = 50) -> list[dict[str, Any]]:
        with self.transaction() as conn:
            rows = conn.execute(
                "SELECT * FROM gw_job_runs WHERE uid = ? AND job_id = ? ORDER BY started_ts ASC LIMIT ?",
                (uid, job_id, limit),
            ).fetchall()
        return [self._job_run_view(dict(r)) for r in rows]

    def insert_skipped_job_run(
        self, uid: str, job_id: str, run_date: str, now: int, notes: str
    ) -> None:
        """补跑窗口外错过的一次触发：只留 skipped 记录，不写产出文件。"""
        with self.write_transaction() as conn:
            conn.execute(
                """INSERT INTO gw_job_runs
                   (run_id, uid, job_id, run_date, started_ts, finished_ts, status, notes)
                   VALUES (?, ?, ?, ?, ?, ?, 'skipped', ?)""",
                (uuid.uuid4().hex, uid, job_id, run_date, now, now, notes),
            )

    def last_job_run_ts(self, uid: str, job_id: str) -> int | None:
        with self.transaction() as conn:
            row = conn.execute(
                "SELECT MAX(started_ts) AS ts FROM gw_job_runs WHERE uid = ? AND job_id = ?", (uid, job_id)
            ).fetchone()
        return row["ts"] if row is not None and row["ts"] is not None else None

    @staticmethod
    def _job_run_view(row: dict[str, Any]) -> dict[str, Any]:
        return {
            "runId": row["run_id"],
            "jobId": row["job_id"],
            "runDate": row["run_date"],
            "startedTs": row["started_ts"],
            "finishedTs": row["finished_ts"],
            "status": row["status"],
            "errorCode": row["error_code"],
            "outputPath": row["output_path"],
            "model": row["model"],
            "toolCalls": row["tool_calls"],
            "tokens": row["tokens"],
        }

    def list_events_with_truncation(
        self, uid: str, *, limit: int = 500, ts_from: int | None = None, ts_to: int | None = None
    ) -> tuple[list[dict[str, Any]], bool]:
        """取窗口内最新 limit 条流水并按 seq 升序返回，同时报告是否触及扫描上限。

        与 list_ledger 保持同一「保留近期数据」口径：超预算时按 seq DESC 截断，
        再回正为 seq 升序以兼容既有按时间正序处理的调用方；uid 归属仍在 SQL 层强制。
        """
        sql = "SELECT * FROM ledger WHERE uid = ? AND kind = 'event'"
        args: list[Any] = [uid]
        if ts_from is not None:
            sql += " AND ts >= ?"
            args.append(ts_from)
        if ts_to is not None:
            sql += " AND ts < ?"
            args.append(ts_to)
        sql += " ORDER BY seq DESC LIMIT ?"
        args.append(limit + 1)
        with self.transaction() as conn:
            rows = conn.execute(sql, args).fetchall()
        truncated = len(rows) > limit
        if truncated:
            rows = rows[:limit]
        events = [
            {
                "seq": r["seq"],
                "ts": r["ts"],
                "voided": bool(r["voided"]),
                "payload": loads(r["payload_json"]),
            }
            for r in rows
        ]
        events.reverse()
        return events, truncated
    def list_journal(
        self,
        uid: str,
        *,
        date: str | None = None,
        date_from: str | None = None,
        date_to: str | None = None,
        kind: str | None = None,
        limit: int = 50,
        offset: int = 0,
    ) -> tuple[list[dict[str, Any]], int]:
        where = "WHERE uid = ?"
        args: list[Any] = [uid]
        if date is not None:
            where += " AND date = ?"
            args.append(date)
        if date_from is not None:
            where += " AND date >= ?"
            args.append(date_from)
        if date_to is not None:
            where += " AND date <= ?"
            args.append(date_to)
        if kind is not None:
            where += " AND kind = ?"
            args.append(kind)
        with self.transaction() as conn:
            total = int(conn.execute(f"SELECT COUNT(*) FROM gw_journal_entries {where}", args).fetchone()[0])
            rows = conn.execute(
                f"SELECT * FROM gw_journal_entries {where} ORDER BY date DESC, created_ts DESC, id LIMIT ? OFFSET ?",
                (*args, limit, offset),
            ).fetchall()
        return [self._journal_view(r) for r in rows], total
    def count_journal_by_date(self, uid: str, *, limit: int = MAX_SCAN_ROWS) -> list[tuple[str, int]]:
        """索引页专用：只传输 (date, count)，不把 10 万行正文读进内存。"""
        with self.transaction() as conn:
            rows = conn.execute(
                "SELECT date, COUNT(*) AS n FROM gw_journal_entries WHERE uid = ? "
                "GROUP BY date ORDER BY date DESC LIMIT ?",
                (uid, limit),
            ).fetchall()
        return [(str(r["date"]), int(r["n"])) for r in rows]

    def count_journal_sources_by_date(
        self, uid: str, tz_minutes: int, *, limit: int = MAX_SCAN_ROWS
    ) -> dict[str, list[tuple[str, int]]]:
        """索引页专用：四张域表在 SQL 层按用户时区聚合成按日计数，只返回活跃日期行。"""
        tz_ms = tz_minutes * 60_000
        with self.transaction() as conn:
            return {
                source: [
                    (str(r[0]), int(r[1]))
                    for r in conn.execute(sql, (tz_ms, uid, limit)).fetchall()
                ]
                for source, sql in _JOURNAL_DATE_COUNT_SQL.items()
            }

    def search_source(
        self, uid: str, source: str, needle: str, *, limit: int = MAX_SEARCH_SCAN
    ) -> list[dict[str, Any]]:
        """SQL LIKE 预筛（强制 uid 归属 + 扫描上限），再由调用方做精确匹配。"""
        spec = _SEARCH_SOURCES.get(source)
        if spec is None:
            raise ValueError(f"unknown search source: {source}")
        table, cols, order_col, extra_where = spec
        pattern = _like_pattern(needle)
        like_sql = " OR ".join(f"{col} LIKE ? ESCAPE '\\'" for col in cols)
        sql = (
            f"SELECT * FROM {table} WHERE uid = ? AND ({like_sql}) {extra_where} "
            f"ORDER BY {order_col} DESC LIMIT ?"
        )
        args: list[Any] = [uid, *([pattern] * len(cols)), limit]
        with self.transaction() as conn:
            rows = conn.execute(sql, args).fetchall()
        if source == "memory":
            return [self._memory_view(r) for r in rows]
        if source == "journal":
            return [self._journal_view(r) for r in rows]
        if source == "ledger":
            return [
                {"seq": r["seq"], "kind": r["kind"], "ts": r["ts"], "payload": loads(r["payload_json"])}
                for r in rows
            ]
        if source == "conversations":
            return [{"id": r["id"], "title": r["title"], "createdTs": r["created_ts"]} for r in rows]
        return [
            {"seq": r["seq"], "kind": r["kind"], "code": r["code"], "params": loads(r["params_json"]),
             "createdTs": r["created_ts"]}
            for r in rows
        ]
    def insert_journal(
        self, uid: str, entry_id: str, date: str, kind: str, title: str, content: str, payload: dict[str, Any]
    ) -> dict[str, Any]:
        ts = now_ms()
        with self.transaction() as conn:
            conn.execute(
                """INSERT INTO gw_journal_entries (id, uid, date, kind, title, content, payload_json, created_ts, updated_ts)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                (entry_id, uid, date, kind, title, content, dumps(payload), ts, ts),
            )
        return self._journal_view(
            {"id": entry_id, "date": date, "kind": kind, "title": title, "content": content,
             "payload_json": dumps(payload), "created_ts": ts, "updated_ts": ts}
        )
    def get_journal(self, uid: str, entry_id: str) -> dict[str, Any] | None:
        with self.transaction() as conn:
            row = conn.execute(
                "SELECT * FROM gw_journal_entries WHERE id = ? AND uid = ?", (entry_id, uid)
            ).fetchone()
        return self._journal_view(row) if row else None
    def update_journal(self, uid: str, entry_id: str, patch: dict[str, Any]) -> bool:
        cols: dict[str, Any] = {}
        for key in ("date", "kind", "title", "content"):
            if key in patch:
                cols[key] = patch[key]
        if "payload" in patch:
            cols["payload_json"] = dumps(patch["payload"])
        if not cols:
            return True
        cols["updated_ts"] = now_ms()
        assignments = ", ".join(f"{k} = ?" for k in cols)
        with self.transaction() as conn:
            cur = conn.execute(
                f"UPDATE gw_journal_entries SET {assignments} WHERE id = ? AND uid = ?",
                (*cols.values(), entry_id, uid),
            )
        return cur.rowcount > 0
    def delete_journal(self, uid: str, entry_id: str) -> bool:
        with self.transaction() as conn:
            cur = conn.execute("DELETE FROM gw_journal_entries WHERE id = ? AND uid = ?", (entry_id, uid))
        return cur.rowcount > 0

    @staticmethod
    def _journal_view(row: sqlite3.Row) -> dict[str, Any]:
        return {
            "id": row["id"],
            "date": row["date"],
            "kind": row["kind"],
            "title": row["title"],
            "content": row["content"],
            "payload": loads(row["payload_json"]),
            "createdTs": row["created_ts"],
            "updatedTs": row["updated_ts"],
        }
