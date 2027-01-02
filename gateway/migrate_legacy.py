"""存量 openprism.db 只读迁移到 gateway.db 与 RTC workspace。

契约要点：
- 旧库只读打开（SQLite mode=ro），不写、不建表、不改 schema；
- 幂等：按主键/唯一键跳过已存在记录，不覆盖已有数据；
- dry_run=True 时只读取与统计，不写 gateway.db、不建 workspace、不发缝 B 请求；
- 计划/打卡提醒项经缝 B（RtcClient）同步，异常逐条隔离，不中断整体迁移；
- 不直接写 rtc.db：workspace 由 RtcClient.workspace 映射，提醒写入只走 RtcClient.call_for_uid。
"""

from __future__ import annotations

import argparse
import json
import os
import sqlite3
import sys
from pathlib import Path
from typing import Any, Iterable, Mapping

from .config import GatewayConfig
from .db import GatewayDB, now_ms
from .rtc_client import CLIENT_SYSTEM, RtcClient, RtcCommand

_SECTIONS = ("users", "containers", "ledger", "plans", "memory")
_REMINDER_FIELDS = ("due", "deadline", "start", "end", "rrule", "when", "pre_remind", "times", "reminders", "ndays")


def _empty_counts() -> dict[str, int]:
    return {k: 0 for k in _SECTIONS}


def _columns(conn: sqlite3.Connection, table: str) -> set[str]:
    rows = conn.execute(f"PRAGMA table_info({table})").fetchall()
    return {str(r[1]) for r in rows}


def _tables(conn: sqlite3.Connection) -> set[str]:
    rows = conn.execute("SELECT name FROM sqlite_master WHERE type = 'table'").fetchall()
    return {str(r[0]) for r in rows}


def _row_get(row: sqlite3.Row, *names: str, default: Any = None) -> Any:
    for name in names:
        if name in row.keys() and row[name] is not None:
            return row[name]
    return default


def _parse_json(raw: Any, default: Any = None) -> Any:
    if raw is None:
        return default if default is not None else {}
    if isinstance(raw, (dict, list)):
        return raw
    try:
        return json.loads(str(raw))
    except (ValueError, TypeError):
        return default if default is not None else {}


def _open_legacy(path: Path) -> sqlite3.Connection:
    if not path.is_file():
        raise FileNotFoundError(f"旧库不存在: {path}")
    uri = path.resolve().as_uri() + "?mode=ro"
    conn = sqlite3.connect(uri, uri=True)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA query_only = ON")
    return conn


def _existing_keys(conn: sqlite3.Connection, table: str, column: str) -> set[Any]:
    if column not in _columns(conn, table):
        return set()
    return {r[0] for r in conn.execute(f"SELECT {column} FROM {table}")}


def _select_rows(conn: sqlite3.Connection, table: str, columns: set[str], order: str = "") -> Iterable[sqlite3.Row]:
    available = [c for c in columns if c in _columns(conn, table)]
    if not available:
        return []
    sql = f"SELECT {', '.join(available)} FROM {table}"
    if order:
        sql += f" ORDER BY {order}"
    return conn.execute(sql).fetchall()


def _sync_reminders(
    uid: str,
    plan_id: str,
    plan: Mapping[str, Any],
    rtc: RtcClient,
    data_dir: Path | str | None,
    report: dict[str, Any],
) -> None:
    """经缝 B 创建计划提醒；网关不计算日期时间。异常逐条隔离。"""
    params: dict[str, Any] = {"title": plan.get("title") or plan_id, "planId": plan_id, "uid": plan_id}
    for key in _REMINDER_FIELDS:
        value = plan.get(key)
        if value is not None and value != "":
            params[key] = value
    if not any(k in params for k in ("due", "deadline", "start", "end", "when", "rrule", "times", "reminders")):
        return
    try:
        rtc.call_for_uid(
            uid,
            RtcCommand.CREATE,
            params,
            idempotency_key=f"migrate-plan-{uid}-{plan_id}",
            data_dir=data_dir,
            client=CLIENT_SYSTEM,
            actor_id=uid,
        )
        report["rtc"]["reminders"] += 1
    except Exception as exc:  # noqa: BLE001 - 逐条隔离
        report["errors"].append({"scope": "plan.reminder", "uid": uid, "id": plan_id, "error": str(exc)})


def _sync_checkin(
    uid: str, seq: Any, plan_id: str, rtc: RtcClient, data_dir: Path | str | None, report: dict[str, Any]
) -> None:
    try:
        rtc.call_for_uid(
            uid,
            RtcCommand.ACK,
            {"windowId": plan_id, "source": "migration"},
            idempotency_key=f"migrate-checkin-{uid}-{seq}",
            data_dir=data_dir,
            client=CLIENT_SYSTEM,
            actor_id=uid,
        )
        report["rtc"]["checkins"] += 1
    except Exception as exc:  # noqa: BLE001 - 逐条隔离
        report["errors"].append({"scope": "checkin.ack", "uid": uid, "id": str(seq), "error": str(exc)})


def migrate_legacy(
    legacy_db: Path | str,
    gateway_db: GatewayDB | Path | str,
    rtc: RtcClient | None = None,
    *,
    data_dir: Path | str | None = None,
    dry_run: bool = False,
) -> dict[str, Any]:
    """执行迁移并返回统计报告；dry_run 不产生任何写入或缝 B 调用。"""
    legacy_path = Path(legacy_db).expanduser().resolve()
    db = gateway_db if isinstance(gateway_db, GatewayDB) else GatewayDB(gateway_db)
    report: dict[str, Any] = {
        "dryRun": dry_run,
        "legacy": str(legacy_path),
        "gateway": str(db.path.resolve()),
        "imported": _empty_counts(),
        "skipped": _empty_counts(),
        "rtc": {"workspaces": 0, "reminders": 0, "checkins": 0},
        "errors": [],
    }
    legacy = _open_legacy(legacy_path)
    try:
        tables = _tables(legacy)
        gw_conn = db.connect()
        try:
            gw_tables = _tables(gw_conn)
            existing_uids = _existing_keys(gw_conn, "users", "uid")
            existing_usernames = _existing_keys(gw_conn, "users", "username") if "users" in gw_tables else set()
            legacy_uids: set[str] = set()

            # ── users ─────────────────────────────────────────
            if "users" in tables and "users" in gw_tables:
                user_cols = _columns(legacy, "users")
                gw_user_cols = _columns(gw_conn, "users")
                for row in _select_rows(legacy, "users", user_cols, "created_ts"):
                    uid = str(_row_get(row, "uid", "id", default="") or "")
                    username = str(_row_get(row, "username", "name", default="") or "")
                    if not uid or not username:
                        report["errors"].append({"scope": "users", "id": uid or username, "error": "缺少 uid/username"})
                        continue
                    legacy_uids.add(uid)
                    if uid in existing_uids or username in existing_usernames:
                        report["skipped"]["users"] += 1
                        continue
                    salt = str(_row_get(row, "salt", default="") or "")
                    pwd_hash = str(_row_get(row, "pwd_hash", "password_hash", default="") or "")
                    if not salt or not pwd_hash:
                        report["errors"].append({"scope": "users", "id": uid, "error": "缺少 salt/pwd_hash"})
                        continue
                    created = int(_row_get(row, "created_ts", "created_at", default=now_ms()) or now_ms())
                    if not dry_run:
                        fields = ["uid", "username", "salt", "pwd_hash", "created_ts"]
                        values: list[Any] = [uid, username, salt, pwd_hash, created]
                        for src, dst in (("avatar", "avatar"), ("emoji", "emoji"), ("color", "color"),
                                         ("tz_offset_minutes", "tz_offset_minutes"), ("tzOffsetMinutes", "tz_offset_minutes")):
                            if src in user_cols and dst in gw_user_cols:
                                fields.append(dst)
                                values.append(row[src])
                        marks = ", ".join("?" for _ in fields)
                        gw_conn.execute(
                            f"INSERT OR IGNORE INTO users ({', '.join(fields)}) VALUES ({marks})", values
                        )
                    existing_uids.add(uid)
                    existing_usernames.add(username)
                    report["imported"]["users"] += 1

            # 兼容 gateway.db 已有用户但旧库同样有数据的场景：仍为其建立 workspace 与同步提醒
            if "users" in tables:
                for row in legacy.execute("SELECT uid FROM users"):
                    if row[0]:
                        legacy_uids.add(str(row[0]))

            # ── containers ────────────────────────────────────
            container_table = "plan_containers" if "plan_containers" in tables else (
                "containers" if "containers" in tables else ""
            )
            existing_containers = _existing_keys(gw_conn, "containers", "container_id")
            container_names: dict[str, str] = {}
            if container_table and "containers" in gw_tables:
                for row in _select_rows(
                    legacy, container_table,
                    {"container_id", "id", "uid", "name", "created_ts", "created_at"}, "created_ts",
                ):
                    cid = str(_row_get(row, "container_id", "id", default="") or "")
                    uid = str(_row_get(row, "uid", default="") or "")
                    name = str(_row_get(row, "name", "title", default="") or "")
                    if not cid or not uid or not name:
                        report["errors"].append({"scope": "containers", "id": cid, "error": "字段缺失"})
                        continue
                    container_names[cid] = name
                    if cid in existing_containers:
                        report["skipped"]["containers"] += 1
                        continue
                    created = int(_row_get(row, "created_ts", "created_at", default=now_ms()) or now_ms())
                    if not dry_run:
                        gw_conn.execute(
                            "INSERT OR IGNORE INTO containers (container_id, uid, name, created_ts) VALUES (?, ?, ?, ?)",
                            (cid, uid, name, created),
                        )
                    existing_containers.add(cid)
                    report["imported"]["containers"] += 1

            # ── ledger（仅追加；按 seq 跳过已存在） ──────────────
            existing_ledger = _existing_keys(gw_conn, "ledger", "seq") if "ledger" in gw_tables else set()
            ledger_checkins: list[tuple[str, Any, str]] = []
            if "ledger_entries" in tables and "ledger" in gw_tables:
                ledger_cols = {
                    "seq", "uid", "kind", "source", "ts", "payload_json", "attrs_json", "voided",
                    "target_seq", "category", "note", "value", "unit", "plan_id", "title", "scope",
                    "due", "ndays", "times_per_period", "details", "done",
                }
                for row in _select_rows(legacy, "ledger_entries", ledger_cols, "seq"):
                    seq = _row_get(row, "seq", "id")
                    uid = str(_row_get(row, "uid", default="") or "")
                    if seq is None or not uid:
                        report["errors"].append({"scope": "ledger", "id": str(seq), "error": "缺少 seq/uid"})
                        continue
                    seq = int(seq)
                    if seq in existing_ledger:
                        report["skipped"]["ledger"] += 1
                        continue
                    kind = str(_row_get(row, "kind", default="event") or "event")
                    if kind not in ("event", "plan", "checkin", "void"):
                        kind = "event"
                    payload = _parse_json(_row_get(row, "payload_json", "attrs_json"), {})
                    if not isinstance(payload, dict):
                        payload = {}
                    else:
                        payload = dict(payload)
                    for col in ("category", "note", "value", "unit", "plan_id", "title", "scope",
                                "due", "ndays", "times_per_period", "details", "done"):
                        if col in row.keys() and row[col] is not None:
                            key = "planId" if col == "plan_id" else col
                            payload.setdefault(key, row[col])
                    ts = int(_row_get(row, "ts", "created_ts", "created_at", default=now_ms()) or now_ms())
                    if not dry_run:
                        gw_conn.execute(
                            "INSERT OR IGNORE INTO ledger (seq, uid, kind, source, ts, payload_json, voided, target_seq) "
                            "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                            (seq, uid, kind, str(_row_get(row, "source", default="migration") or "migration"),
                             ts, json.dumps(payload, ensure_ascii=False),
                             1 if _row_get(row, "voided", default=0) else 0,
                             _row_get(row, "target_seq")),
                        )
                    existing_ledger.add(seq)
                    report["imported"]["ledger"] += 1
                    if kind == "checkin" and payload.get("done"):
                        plan_id = str(payload.get("planId") or payload.get("plan_id") or "")
                        if plan_id:
                            ledger_checkins.append((uid, seq, plan_id))

            # ── plans（仅取有效 plan 行；plans 表优先，否则从 ledger_entries 折叠） ──
            existing_plans = _existing_keys(gw_conn, "plans", "plan_id")
            imported_plans: list[tuple[str, str, dict[str, Any]]] = []
            plan_source = "plans" if "plans" in tables else ("ledger_entries" if "ledger_entries" in tables else "")
            if plan_source and "plans" in gw_tables:
                voided_targets: set[Any] = set()
                if "ledger_entries" in tables and "target_seq" in _columns(legacy, "ledger_entries"):
                    for row in legacy.execute("SELECT target_seq FROM ledger_entries WHERE kind = 'void'"):
                        if row[0] is not None:
                            voided_targets.add(row[0])
                raw_plans: list[dict[str, Any]] = []
                if plan_source == "plans":
                    plan_cols = {
                        "plan_id", "id", "uid", "title", "scope", "due", "status", "done", "details",
                        "container_id", "meta_json", "created_ts", "updated_ts", "ndays", "times",
                        "reminders", "rrule", "start", "end", "when", "pre_remind",
                    }
                    for row in _select_rows(legacy, "plans", plan_cols, "created_ts"):
                        raw_plans.append(dict(row))
                else:
                    plan_cols = {
                        "seq", "uid", "kind", "plan_id", "title", "scope", "due", "details",
                        "container_id", "ndays", "times_per_period", "payload_json", "attrs_json",
                        "ts", "created_ts", "voided", "times", "reminders", "rrule", "start", "end",
                    }
                    for row in _select_rows(legacy, "ledger_entries", plan_cols, "seq"):
                        if str(_row_get(row, "kind", default="")) != "plan":
                            continue
                        if _row_get(row, "seq") in voided_targets or _row_get(row, "voided", default=0):
                            continue
                        item = dict(row)
                        payload = _parse_json(_row_get(row, "payload_json", "attrs_json"), {})
                        if isinstance(payload, dict):
                            for k, v in payload.items():
                                item.setdefault(k, v)
                        raw_plans.append(item)
                # 同 plan_id 保留最后一条有效快照（idempotent，不覆盖已有行）
                latest: dict[str, dict[str, Any]] = {}
                for item in raw_plans:
                    pid = str(_row_get(item, "plan_id", "id", default="") or "")
                    uid = str(_row_get(item, "uid", default="") or "")
                    if pid and uid:
                        latest[pid] = item
                for pid, item in latest.items():
                    if pid in existing_plans:
                        report["skipped"]["plans"] += 1
                        continue
                    uid = str(_row_get(item, "uid", default="") or "")
                    title = str(_row_get(item, "title", default="") or "")
                    if not title:
                        report["errors"].append({"scope": "plans", "id": pid, "error": "缺少 title"})
                        continue
                    scope = str(_row_get(item, "scope", default="day") or "day")
                    due = _row_get(item, "due", "deadline")
                    status = str(_row_get(item, "status", default="todo") or "todo")
                    done = 1 if _row_get(item, "done", default=0) else 0
                    details = _row_get(item, "details")
                    container_id = _row_get(item, "container_id")
                    if container_id and container_id not in container_names:
                        container_id = None
                    meta = _parse_json(_row_get(item, "meta_json"), {})
                    if not isinstance(meta, dict):
                        meta = {}
                    meta["migratedFrom"] = "openprism.db"
                    for key in ("ndays", "times_per_period", "times", "reminders", "rrule", "start", "end"):
                        if _row_get(item, key) is not None:
                            meta.setdefault(key, item[key])
                    created = int(_row_get(item, "created_ts", "ts", default=now_ms()) or now_ms())
                    updated = int(_row_get(item, "updated_ts", "created_ts", "ts", default=created) or created)
                    if not dry_run:
                        gw_conn.execute(
                            """INSERT OR IGNORE INTO plans
                               (plan_id, uid, title, scope, due, status, done, details, container_id, meta_json, created_ts, updated_ts)
                               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                            (pid, uid, title, scope, due, status, done, details, container_id,
                             json.dumps(meta, ensure_ascii=False), created, updated),
                        )
                    existing_plans.add(pid)
                    report["imported"]["plans"] += 1
                    imported_plans.append((uid, pid, item))

            # ── memory_items ──────────────────────────────────
            existing_memory = _existing_keys(gw_conn, "memory_items", "id")
            if "memory_items" in tables and "memory_items" in gw_tables:
                mem_cols = {"id", "uid", "kind", "status", "topic", "content", "importance", "created_ts", "updated_ts"}
                for row in _select_rows(legacy, "memory_items", mem_cols, "created_ts"):
                    mid = str(_row_get(row, "id", default="") or "")
                    uid = str(_row_get(row, "uid", default="") or "")
                    content = str(_row_get(row, "content", default="") or "")
                    if not mid or not uid or not content:
                        report["errors"].append({"scope": "memory", "id": mid, "error": "字段缺失"})
                        continue
                    if mid in existing_memory:
                        report["skipped"]["memory"] += 1
                        continue
                    created = int(_row_get(row, "created_ts", default=now_ms()) or now_ms())
                    updated = int(_row_get(row, "updated_ts", "created_ts", default=created) or created)
                    if not dry_run:
                        gw_conn.execute(
                            """INSERT OR IGNORE INTO memory_items
                               (id, uid, kind, status, topic, content, importance, created_ts, updated_ts)
                               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                            (mid, uid, str(_row_get(row, "kind", default="fact") or "fact"),
                             str(_row_get(row, "status", default="active") or "active"),
                             str(_row_get(row, "topic", default="") or ""), content,
                             int(_row_get(row, "importance", default=0) or 0), created, updated),
                        )
                    existing_memory.add(mid)
                    report["imported"]["memory"] += 1

            if not dry_run:
                gw_conn.commit()

            # ── RTC workspace 与缝 B 提醒同步 ───────────────────
            if not dry_run and rtc is not None:
                for uid in sorted(legacy_uids):
                    try:
                        rtc.workspace(uid, data_dir)
                        report["rtc"]["workspaces"] += 1
                    except Exception as exc:  # noqa: BLE001 - 逐条隔离
                        report["errors"].append({"scope": "rtc.workspace", "uid": uid, "error": str(exc)})
                for uid, pid, item in imported_plans:
                    _sync_reminders(uid, pid, item, rtc, data_dir, report)
                for uid, seq, pid in ledger_checkins:
                    _sync_checkin(uid, seq, pid, rtc, data_dir, report)
        finally:
            gw_conn.close()
    finally:
        legacy.close()
    return report


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="OpenPrism openprism.db → gateway.db 只读迁移")
    parser.add_argument("--legacy", required=True, help="旧 openprism.db 路径（只读）")
    parser.add_argument("--data", default="./data", help="网关数据目录（含 gateway.db）")
    parser.add_argument("--dry-run", action="store_true", help="只统计，不写入")
    args = parser.parse_args(argv)
    env = dict(os.environ)
    env["OP_DATA"] = args.data
    config = GatewayConfig.from_env(env)
    rtc = RtcClient(config.rtc_http_url, data_dir=config.data_dir, timeout=config.rtc_timeout_seconds)
    report = migrate_legacy(
        args.legacy, config.db_path, rtc, data_dir=config.data_dir, dry_run=args.dry_run
    )
    print(json.dumps(report, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
