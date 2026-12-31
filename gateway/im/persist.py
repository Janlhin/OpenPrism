"""IM 持久化落库（#247 剩余项①）：三态回执账 / 绑定存储 / 入站去重，全部落 gateway.db。

旧况（#258/#259）：ReceiptLedger 与 BindingStore 只有接口/内存实现，网关重启即丢；
旧教训 #158：内存去重集合无上限。本模块一并消除：

- DbReceiptLedger：三态回执追加账（gw_im_receipts），支持平台异步状态升级；
- PersistentBindingStore：BindingStore 的写穿持久化子类（gw_im_bindings），启动时全量回装；
- BoundedSeenKeyStore：按通道持久化的入站去重键（gw_im_seen_keys），有硬上限、超限剪枝。

绑定码 / 频控仍是短生命周期内存态（10 分钟 TTL，无需跨重启）。
"""

from __future__ import annotations

import json
from typing import Any, Iterable

from ..db import GatewayDB, now_ms
from .base import BindingRecord, BindingStore, DeliveryReceipt, DeliveryState

SEEN_MAX_KEYS = 5000

_IM_SCHEMA = """
CREATE TABLE IF NOT EXISTS gw_im_receipts (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    channel TEXT NOT NULL,
    uid TEXT NOT NULL DEFAULT '',
    state TEXT NOT NULL,
    code TEXT NOT NULL DEFAULT 'OK',
    msg_id TEXT,
    chunks INTEGER NOT NULL DEFAULT 0,
    error TEXT NOT NULL DEFAULT '',
    ts INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_gw_im_receipts_uid ON gw_im_receipts(uid, seq);
CREATE INDEX IF NOT EXISTS idx_gw_im_receipts_msg ON gw_im_receipts(channel, msg_id);

CREATE TABLE IF NOT EXISTS gw_im_bindings (
    channel TEXT NOT NULL,
    bind_key TEXT NOT NULL,
    uid TEXT NOT NULL,
    context_token TEXT NOT NULL DEFAULT '',
    last_msg_ts INTEGER,
    bound_ts INTEGER NOT NULL DEFAULT 0,
    state TEXT NOT NULL DEFAULT 'active',
    extra_json TEXT NOT NULL DEFAULT '{}',
    PRIMARY KEY (channel, bind_key)
);
CREATE INDEX IF NOT EXISTS idx_gw_im_bindings_uid ON gw_im_bindings(channel, uid);

CREATE TABLE IF NOT EXISTS gw_im_seen_keys (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    channel TEXT NOT NULL,
    msg_key TEXT NOT NULL,
    ts INTEGER NOT NULL,
    UNIQUE (channel, msg_key)
);
"""

_INITIALIZED: set[str] = set()


def ensure_im_schema(db: GatewayDB) -> None:
    marker = str(db.path.resolve())
    if marker in _INITIALIZED:
        return
    with db.transaction() as conn:
        conn.executescript(_IM_SCHEMA)
    _INITIALIZED.add(marker)


def _dumps(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


def _loads(raw: str | None) -> dict[str, Any]:
    if not raw:
        return {}
    try:
        parsed = json.loads(raw)
    except (ValueError, TypeError):
        return {}
    return parsed if isinstance(parsed, dict) else {}


class DbReceiptLedger:
    """ReceiptLedger 的 SQLite 落库实现（只追加 + 平台状态升级）。"""

    def __init__(self, db: GatewayDB) -> None:
        ensure_im_schema(db)
        self.db = db

    def record(self, receipt: DeliveryReceipt) -> None:
        with self.db.transaction() as conn:
            conn.execute(
                "INSERT INTO gw_im_receipts (channel, uid, state, code, msg_id, chunks, error, ts) "
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                (
                    receipt.channel, receipt.uid, receipt.state.value, receipt.code,
                    receipt.msg_id, receipt.chunks, receipt.error, receipt.ts,
                ),
            )

    def update_state(self, channel: str, msg_id: str, state: DeliveryState) -> bool:
        with self.db.transaction() as conn:
            cur = conn.execute(
                "UPDATE gw_im_receipts SET state = ? WHERE channel = ? AND msg_id = ? AND state != ?",
                (state.value, channel, msg_id, state.value),
            )
        return cur.rowcount > 0

    def list_receipts(
        self, *, uid: str | None = None, channel: str | None = None, limit: int = 200
    ) -> list[dict[str, Any]]:
        sql = "SELECT * FROM gw_im_receipts"
        clauses: list[str] = []
        args: list[Any] = []
        if uid is not None:
            clauses.append("uid = ?")
            args.append(uid)
        if channel is not None:
            clauses.append("channel = ?")
            args.append(channel)
        if clauses:
            sql += " WHERE " + " AND ".join(clauses)
        sql += " ORDER BY seq DESC LIMIT ?"
        args.append(limit)
        with self.db.transaction() as conn:
            rows = conn.execute(sql, args).fetchall()
        return [
            {
                "seq": r["seq"],
                "channel": r["channel"],
                "uid": r["uid"],
                "state": r["state"],
                "code": r["code"],
                "msgId": r["msg_id"],
                "chunks": r["chunks"],
                "error": r["error"],
                "ts": r["ts"],
            }
            for r in rows
        ]


class PersistentBindingStore(BindingStore):
    """BindingStore 写穿持久化：内存为准，写操作同步落 gw_im_bindings，启动时全量回装。"""

    def __init__(self, db: GatewayDB, clock: Any = None) -> None:
        ensure_im_schema(db)
        self.db = db
        super().__init__(clock=clock)
        self._load()

    def _load(self) -> None:
        with self.db.transaction() as conn:
            rows = conn.execute("SELECT * FROM gw_im_bindings ORDER BY bound_ts ASC").fetchall()
        kept: set[tuple[str, str]] = set()
        for r in rows:
            key_uid = (r["channel"], r["uid"])
            if key_uid in kept:
                continue  # 重绑换 key 的旧行：内存语义一 uid 一通道一记录
            kept.add(key_uid)
            record = BindingRecord(
                channel=r["channel"],
                bind_key=r["bind_key"],
                uid=r["uid"],
                context_token=r["context_token"] or "",
                last_msg_ts=r["last_msg_ts"],
                bound_ts=r["bound_ts"],
                state=r["state"],
                extra=_loads(r["extra_json"]),
            )
            self._by_ext[(record.channel, record.bind_key)] = record
            self._by_uid[(record.channel, record.uid)] = record

    def _upsert(self, record: BindingRecord) -> None:
        with self.db.transaction() as conn:
            conn.execute(
                """INSERT INTO gw_im_bindings
                   (channel, bind_key, uid, context_token, last_msg_ts, bound_ts, state, extra_json)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                   ON CONFLICT(channel, bind_key) DO UPDATE SET
                     uid = excluded.uid,
                     context_token = excluded.context_token,
                     last_msg_ts = excluded.last_msg_ts,
                     bound_ts = excluded.bound_ts,
                     state = excluded.state,
                     extra_json = excluded.extra_json""",
                (
                    record.channel, record.bind_key, record.uid, record.context_token,
                    record.last_msg_ts, record.bound_ts, record.state, _dumps(record.extra),
                ),
            )

    def _delete(self, channel: str, bind_key: str) -> None:
        with self.db.transaction() as conn:
            conn.execute("DELETE FROM gw_im_bindings WHERE channel = ? AND bind_key = ?", (channel, bind_key))

    def bind(
        self,
        channel: str,
        bind_key: str,
        uid: str,
        *,
        context_token: str = "",
        extra: Any = None,
        state: str = "active",
    ) -> BindingRecord:
        old_uid_record = self.get_by_uid(channel, uid)
        record = super().bind(
            channel, bind_key, uid, context_token=context_token, extra=extra, state=state
        )
        if old_uid_record is not None and old_uid_record.bind_key != bind_key:
            self._delete(channel, old_uid_record.bind_key)  # 重绑换 key：清掉旧外部身份行
        self._upsert(record)
        return record

    def unbind(self, channel: str, uid: str) -> bool:
        record = self.get_by_uid(channel, uid)
        ok = super().unbind(channel, uid)
        if ok and record is not None:
            self._delete(channel, record.bind_key)
        return ok

    def refresh_context(self, channel: str, bind_key: str, context_token: str) -> None:
        super().refresh_context(channel, bind_key, context_token)
        record = self.get(channel, bind_key)
        if record is not None:
            self._upsert(record)

    def update_extra(self, channel: str, bind_key: str, extra: Any) -> None:
        super().update_extra(channel, bind_key, extra)
        record = self.get(channel, bind_key)
        if record is not None:
            self._upsert(record)

    def mark_expired(self, channel: str, uid: str) -> None:
        super().mark_expired(channel, uid)
        record = self.get_by_uid(channel, uid)
        if record is not None:
            self._upsert(record)

    def clear_session_credentials(self, channel: str, uid: str) -> None:
        super().clear_session_credentials(channel, uid)
        record = self.get_by_uid(channel, uid)
        if record is not None:
            self._upsert(record)


class BoundedSeenKeyStore:
    """持久化 + 有上限的入站去重键（#158 旧教训：去重集合无上限 → 硬上限 + 超限剪枝）。"""

    def __init__(self, db: GatewayDB, *, channel: str = "", max_keys: int = SEEN_MAX_KEYS) -> None:
        ensure_im_schema(db)
        self.db = db
        self.channel = channel
        self.max_keys = max(1, int(max_keys))

    def contains(self, key: str) -> bool:
        with self.db.transaction() as conn:
            row = conn.execute(
                "SELECT 1 FROM gw_im_seen_keys WHERE channel = ? AND msg_key = ?",
                (self.channel, key),
            ).fetchone()
        return row is not None

    def add(self, key: str) -> None:
        self.add_many((key,))

    def add_many(self, keys: Iterable[str]) -> None:
        """单事务批量写入；仅在超过 max_keys*1.2 时批量剪枝，避免逐条 O(batch×max_keys)。"""
        unique = [k for k in dict.fromkeys(keys) if k]
        if not unique:
            return
        ts = now_ms()
        with self.db.transaction() as conn:
            conn.executemany(
                "INSERT OR IGNORE INTO gw_im_seen_keys (channel, msg_key, ts) VALUES (?, ?, ?)",
                [(self.channel, key, ts) for key in unique],
            )
            count = conn.execute(
                "SELECT COUNT(*) FROM gw_im_seen_keys WHERE channel = ?", (self.channel,)
            ).fetchone()[0]
            if count > self.max_keys * 1.2:
                conn.execute(
                    """DELETE FROM gw_im_seen_keys WHERE channel = ? AND seq NOT IN (
                           SELECT seq FROM gw_im_seen_keys WHERE channel = ? ORDER BY seq DESC LIMIT ?
                       )""",
                    (self.channel, self.channel, self.max_keys),
                )


__all__ = [
    "BoundedSeenKeyStore",
    "DbReceiptLedger",
    "PersistentBindingStore",
    "SEEN_MAX_KEYS",
    "ensure_im_schema",
]
