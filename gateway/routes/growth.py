"""缝 A 成长面板扩展：生活志（journal）、分析聚合（analytics）、全局搜索（search）。

对应核账 #246/#247 缺口：旧 Node 的成长面板与简报（#61/#100/#157/#73）语义回填。

边界约束：
- 数据源只有 gateway.db 域表 + gateway/conversation JSONL 会话日志，全部只读聚合；
- ts → 日期桶仅用于展示聚合（tz 由前端显式上报），绝不参与计划/提醒/打卡的时间语义
  （那些仍只经缝 B 的 RTC 权威）；「今天」锚点仍来自 RTC，不可达时降级为空窗口；
- journal 索引与条目列表一律 limit + offset 分页（旧 #73 教训：limit 必须可分页）。
"""

from __future__ import annotations

import hashlib
import os
import json
import re
import threading
import uuid
from collections import OrderedDict
from datetime import date as date_cls, datetime, timedelta, timezone
from pathlib import Path
from typing import Any

from ..rtc_client import RtcCommand
from . import handlers as H
from .handlers import Context, RouteError
from .store import MAX_SCAN_ROWS, MAX_SEARCH_SCAN

ANALYTICS_RANGES = {"week": 7, "month": 30, "30d": 30, "90d": 90, "year": 365}
JOURNAL_KINDS = frozenset({"note", "highlight", "milestone"})
DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
WEEK_KEY_RE = re.compile(r"^\d{4}-W\d{2}$")
MONTH_KEY_RE = re.compile(r"^\d{4}-\d{2}$")

WEEKDAY_LABELS = ("一", "二", "三", "四", "五", "六", "日")  # 0=周一 … 6=周日
MAX_CONVERSATION_BYTES = 4 * 1024 * 1024  # 单次请求的会话日志总读取预算
MAX_CONVERSATION_LINES = 20_000           # 单会话最多读取行数
# #333：会话 JSONL 解析结果按 (路径, mtime_ns, size) 缓存，有界 LRU 防止长期驻留
PARSE_CACHE_MAX_ENTRIES = 64
PARSE_CACHE_MAX_LINES = 20_000
_PARSED_CACHE: OrderedDict[tuple[str, int, int], list[tuple[str, int, str]]] = OrderedDict()
_PARSE_LOCK = threading.Lock()


# ── 只读聚合工具 ─────────────────────────────────────────────
def _bucket_date(ts_ms: int, tz_minutes: int) -> str:
    """流水/打卡/记忆时间戳 → 展示用日期桶（用户上报的 tz，分钟）。"""
    local = datetime.fromtimestamp(ts_ms / 1000, tz=timezone(timedelta(minutes=tz_minutes)))
    return local.strftime("%Y-%m-%d")


def _bucket_hour(ts_ms: int, tz_minutes: int) -> int:
    local = datetime.fromtimestamp(ts_ms / 1000, tz=timezone(timedelta(minutes=tz_minutes)))
    return local.hour


def _shift_date(date: str, days: int) -> str:
    return (datetime.strptime(date, "%Y-%m-%d") + timedelta(days=days)).strftime("%Y-%m-%d")


def _week_key(date: str) -> str:
    iso = datetime.strptime(date, "%Y-%m-%d").isocalendar()
    return f"{iso[0]}-W{iso[1]:02d}"


def _valid_date(date: str) -> str:
    """校验 YYYY-MM-DD 且是真实日历日期（避免 2026-02-30 入库）。"""
    if not DATE_RE.fullmatch(date):
        raise RouteError(400, "date 需为 YYYY-MM-DD", "INVALID_ARGUMENT")
    try:
        date_cls.fromisoformat(date)
    except ValueError as exc:
        raise RouteError(400, "date 非法", "INVALID_ARGUMENT") from exc
    return date


def _date_bounds(start: str, end: str, tz_minutes: int) -> tuple[int, int]:
    """展示用日期区间 [start, end] → UTC 毫秒区间 [lo, hi)（SQL 侧日期过滤）。"""
    tzinfo = timezone(timedelta(minutes=tz_minutes))
    lo = int(datetime.strptime(start, "%Y-%m-%d").replace(tzinfo=tzinfo).timestamp() * 1000)
    hi = int((datetime.strptime(end, "%Y-%m-%d") + timedelta(days=1)).replace(tzinfo=tzinfo).timestamp() * 1000)
    return lo, hi


def _parse_edition(kind: str, key: str) -> tuple[str, str, str]:
    """key → (startDate, endDate, periodLabel)；非法 key 抛 400（不泄漏 ValueError→500）。"""
    if kind == "month":
        if not MONTH_KEY_RE.fullmatch(key):
            raise RouteError(400, "month key 需为 YYYY-MM", "INVALID_ARGUMENT")
        year, month = int(key[:4]), int(key[5:7])
        if not 1 <= month <= 12:
            raise RouteError(400, "month key 月份需在 01-12", "INVALID_ARGUMENT")
        try:
            start = date_cls(year, month, 1)
            end_next = date_cls(year + (month == 12), (month % 12) + 1, 1)
        except ValueError as exc:
            raise RouteError(400, "month key 非法", "INVALID_ARGUMENT") from exc
        end = date_cls.fromordinal(end_next.toordinal() - 1)
        return start.isoformat(), end.isoformat(), f"{year} 年 {month} 月"
    if kind == "week":
        if not WEEK_KEY_RE.fullmatch(key):
            raise RouteError(400, "week key 需为 YYYY-Www（ISO 周）", "INVALID_ARGUMENT")
        week = int(key[6:8])
        if not 1 <= week <= 53:
            raise RouteError(400, "week key 周数需在 01-53", "INVALID_ARGUMENT")
        try:
            monday = datetime.strptime(f"{key}-1", "%G-W%V-%u").date()
        except ValueError as exc:
            raise RouteError(400, "week key 非法", "INVALID_ARGUMENT") from exc
        return monday.isoformat(), (monday + timedelta(days=6)).isoformat(), f"{key[:4]} 年第 {week} 周"
    raise RouteError(400, "kind 需为 week | month", "INVALID_ARGUMENT")


def _load_flows(
    ctx: Context, tz: int, *, start: str | None = None, end: str | None = None
) -> list[dict[str, Any]]:
    return _load_flows_with_truncation(ctx, tz, start=start, end=end)[0]


def _load_flows_with_truncation(
    ctx: Context, tz: int, *, start: str | None = None, end: str | None = None
) -> tuple[list[dict[str, Any]], bool]:
    """加载窗口内最新流水（seq 升序）并报告是否触及扫描上限，避免静默丢失近期数据。"""
    lo, hi = _date_bounds(start, end, tz) if start and end else (None, None)
    raw, truncated = ctx.store.list_events_with_truncation(
        ctx.uid, limit=MAX_SCAN_ROWS, ts_from=lo, ts_to=hi
    )
    flows: list[dict[str, Any]] = []
    for entry in raw:
        if entry["voided"]:
            continue
        payload = entry["payload"]
        category = str(payload.get("category") or "")
        if not category:
            continue
        value = payload.get("value")
        flows.append({
            "seq": entry["seq"],
            "ts": entry["ts"],
            "date": _bucket_date(entry["ts"], tz),
            "category": category,
            "note": payload.get("note"),
            "value": value if isinstance(value, (int, float)) and not isinstance(value, bool) else None,
            "unit": payload.get("unit"),
        })
    return flows, truncated


def _load_checkins(
    ctx: Context, tz: int, *, start: str | None = None, end: str | None = None
) -> list[dict[str, Any]]:
    return _load_checkins_with_truncation(ctx, tz, start=start, end=end)[0]


def _load_checkins_with_truncation(
    ctx: Context, tz: int, *, start: str | None = None, end: str | None = None
) -> tuple[list[dict[str, Any]], bool]:
    lo, hi = _date_bounds(start, end, tz) if start and end else (None, None)
    titles = {p["planId"]: p["title"] for p in ctx.deps.db.list_plans(ctx.uid)}
    rows = ctx.deps.db.list_ledger(
        ctx.uid, limit=MAX_SCAN_ROWS + 1, kind="checkin", ts_from=lo, ts_to=hi
    )
    truncated = len(rows) > MAX_SCAN_ROWS
    if truncated:
        rows = rows[:MAX_SCAN_ROWS]
    out: list[dict[str, Any]] = []
    for entry in rows:
        if entry["voided"]:
            continue
        payload = entry["payload"]
        if payload.get("done") is False:
            continue
        plan_id = str(payload.get("planId") or "")
        out.append({
            "seq": entry["seq"],
            "ts": entry["ts"],
            "date": _bucket_date(entry["ts"], tz),
            "planId": plan_id,
            "title": titles.get(plan_id, ""),
        })
    return out, truncated


def _notification_text(params: dict[str, Any], code: str) -> str:
    for key in ("text", "message", "content", "summary"):
        value = params.get(key)
        if isinstance(value, str) and value.strip():
            return value
    return code


def _load_memories(
    ctx: Context, *, tz: int = 0, start: str | None = None, end: str | None = None
) -> list[dict[str, Any]]:
    lo, hi = _date_bounds(start, end, tz) if start and end else (None, None)
    return ctx.store.list_memory(ctx.uid, limit=MAX_SCAN_ROWS, ts_from=lo, ts_to=hi)


def _load_notifications(
    ctx: Context, *, tz: int = 0, start: str | None = None, end: str | None = None
) -> list[dict[str, Any]]:
    lo, hi = _date_bounds(start, end, tz) if start and end else (None, None)
    return ctx.store.list_notifications(ctx.uid, limit=MAX_SCAN_ROWS, ts_from=lo, ts_to=hi)


def _safe_log_name(cid: str) -> str:
    """与 ConversationEngine._log_for 的文件名归一同款，用于把 JSONL 文件映射回会话。

    注：本分支尚未包含 #270 的 gateway/conversation/log.py:log_path_for；合并后应收敛为
    log_path_for(...).name[:-len('.jsonl')] 以维持单一真相源。
    """
    raw = str(cid)
    safe = re.sub(r"[^A-Za-z0-9_-]", "_", raw)[:64] or "conv"
    if safe != raw:
        safe += "_" + hashlib.sha256(raw.encode("utf-8")).hexdigest()[:12]
    return safe


def _parse_conversation_file(path: Path, stat: os.stat_result) -> list[tuple[str, int, str]]:
    """返回 [(event_type, ts, text[:200])]；按 (路径, mtime, size) 命中缓存，文件未变时不重读。"""
    key = (str(path.resolve()), int(stat.st_mtime_ns), int(stat.st_size))
    with _PARSE_LOCK:
        cached = _PARSED_CACHE.get(key)
        if cached is not None:
            _PARSED_CACHE.move_to_end(key)
            return cached
    parsed: list[tuple[str, int, str]] = []
    try:
        with path.open("r", encoding="utf-8", errors="replace") as fh:
            for idx, line in enumerate(fh):
                if idx >= MAX_CONVERSATION_LINES:
                    break
                try:
                    obj = json.loads(line)
                except ValueError:
                    continue
                if not isinstance(obj, dict) or obj.get("type") not in ("turn.start", "turn.end"):
                    continue
                ts = int(obj.get("ts") or 0)
                if ts <= 0:
                    continue
                payload = obj.get("payload") or {}
                text = str(payload.get("userText" if obj["type"] == "turn.start" else "text") or "")[:200]
                if text:
                    parsed.append((obj["type"], ts, text))
    except OSError:
        return []
    with _PARSE_LOCK:
        _PARSED_CACHE[key] = parsed
        _PARSED_CACHE.move_to_end(key)
        while len(_PARSED_CACHE) > PARSE_CACHE_MAX_ENTRIES or sum(len(v) for v in _PARSED_CACHE.values()) > PARSE_CACHE_MAX_LINES:
            _PARSED_CACHE.popitem(last=False)
    return parsed


def _conversation_events(
    ctx: Context, tz: int, *, date: str | None = None
) -> list[dict[str, Any]]:
    """扫描会话 JSONL 日志的 turn.start / turn.end，产出带日期桶的对话事件（只读、带字节预算）。"""
    data_dir = getattr(ctx.deps.config, "data_dir", None) if ctx.deps.config else None
    if data_dir is None:
        return []
    folder = Path(data_dir) / "conversations"
    if not folder.is_dir():
        return []
    # 所有权判定：title_by_file 仅由当前请求 uid 的会话（list_conversations(uid)，SQL 层按 uid 过滤）
    # 映射而来。conversations/ 目录是按 cid 命名的共享目录，glob 会扫到他人会话文件，
    # 不在白名单内的一律跳过，防止跨 uid 会话正文泄漏（对齐 #270 导出端点的 uid 隔离）。
    title_by_file = {f"{_safe_log_name(c['id'])}.jsonl": c["title"] for c in ctx.deps.db.list_conversations(ctx.uid)}
    events: list[dict[str, Any]] = []
    budget = MAX_CONVERSATION_BYTES
    for path in sorted(folder.glob("*.jsonl")):
        if path.name not in title_by_file:
            continue
        try:
            stat = path.stat()
        except OSError:
            continue
        if stat.st_size > budget:
            break
        budget -= stat.st_size
        cid_base = path.name[: -len(".jsonl")] if path.name.endswith(".jsonl") else path.name
        for event_type, ts, text in _parse_conversation_file(path, stat):
            bucket = _bucket_date(ts, tz)
            if date is not None and bucket != date:
                continue
            events.append({
                "cid": cid_base,
                "convTitle": title_by_file.get(path.name, "对话"),
                "ts": ts,
                "date": bucket,
                "role": "user" if event_type == "turn.start" else "assistant",
                "text": text,
            })
    events.sort(key=lambda e: -e["ts"])
    return events


def _date_window(flows: list[dict[str, Any]], start: str, end: str) -> list[dict[str, Any]]:
    return [f for f in flows if start <= f["date"] <= end]


def _delta_pct(current: float, previous: float) -> int | None:
    if previous <= 0:
        return None
    return round((current - previous) / previous * 100)


# ── journal：日胶囊 / 索引 / 期刊 / 条目 CRUD ────────────────
def get_journal_day(ctx: Context) -> tuple[int, dict[str, Any]]:
    tz = H._query_int(ctx, "tz", 0, lo=-840, hi=840)
    date = ctx.q("date", "").strip()
    if not date:
        date = H._rtc_date(H._rtc_anchor_safe(ctx, RtcCommand.NOW))
    date = _valid_date(date)
    flows = [
        {"seq": f["seq"], "time": f["ts"], "category": f["category"], "value": f["value"], "unit": f["unit"],
         **({"note": f["note"]} if f["note"] else {})}
        for f in _load_flows(ctx, tz, start=date, end=date)
    ]
    checkins = [
        {"seq": c["seq"], "planId": c["planId"], "title": c["title"], "at": c["ts"]}
        for c in _load_checkins(ctx, tz, start=date, end=date)
    ]
    memories = [
        {"id": m["id"], "kind": m["kind"], "content": m["content"], "validFrom": m["createdTs"]}
        for m in _load_memories(ctx, tz=tz, start=date, end=date)
    ]
    notifications = [
        {"seq": n["seq"], "ts": n["createdTs"], "kind": n["kind"], "text": _notification_text(n["params"], n["code"])}
        for n in _load_notifications(ctx, tz=tz, start=date, end=date)
    ]
    highlights = [
        {"cid": e["cid"], "convTitle": e["convTitle"], "role": e["role"], "ts": e["ts"], "snippet": e["text"]}
        for e in _conversation_events(ctx, tz, date=date)
    ][:20]
    entries, _ = ctx.store.list_journal(ctx.uid, date=date, limit=100)
    return 200, {
        "date": date,
        "flows": flows,
        "checkins": checkins,
        "highlights": highlights,
        "photos": [],
        "memories": memories,
        "notifications": notifications,
        "entries": entries,
    }


def get_journal_index(ctx: Context) -> tuple[int, dict[str, Any]]:
    tz = H._query_int(ctx, "tz", 0, lo=-840, hi=840)
    limit = H._query_int(ctx, "limit", 60, lo=1, hi=366)
    offset = H._query_int(ctx, "offset", 0, lo=0, hi=100_000)
    counts: dict[str, dict[str, int]] = {}

    def bucket(date: str) -> dict[str, int]:
        return counts.setdefault(date, {"date": date, "flows": 0, "checkins": 0, "messages": 0, "photos": 0, "entries": 0})

    for f in _load_flows(ctx, tz):
        bucket(f["date"])["flows"] += 1
    for c in _load_checkins(ctx, tz):
        bucket(c["date"])["checkins"] += 1
    for m in _load_memories(ctx, tz=tz):
        bucket(_bucket_date(m["createdTs"], tz))
    for n in _load_notifications(ctx, tz=tz):
        bucket(_bucket_date(n["createdTs"], tz))
    for e in _conversation_events(ctx, tz):
        if e["role"] == "user":
            bucket(e["date"])["messages"] += 1
    for entry_date, count in ctx.store.count_journal_by_date(ctx.uid):
        bucket(entry_date)["entries"] += count

    ordered = sorted(counts.values(), key=lambda b: b["date"], reverse=True)
    page = ordered[offset : offset + limit]
    weeks = sorted({_week_key(b["date"]) for b in page}, reverse=True)
    months = sorted({b["date"][:7] for b in page}, reverse=True)
    return 200, {"activeDates": page, "weeks": weeks, "months": months}


def get_journal_edition(ctx: Context) -> tuple[int, dict[str, Any]]:
    tz = H._query_int(ctx, "tz", 0, lo=-840, hi=840)
    kind = ctx.q("kind", "week")
    key = ctx.q("key", "").strip()
    start, end, label = _parse_edition(kind, key)
    total_days = (datetime.strptime(end, "%Y-%m-%d") - datetime.strptime(start, "%Y-%m-%d")).days + 1

    flows = _load_flows(ctx, tz, start=start, end=end)
    checkins = _load_checkins(ctx, tz, start=start, end=end)
    memories = _load_memories(ctx, tz=tz, start=start, end=end)
    entries_in, _ = ctx.store.list_journal(
        ctx.uid, date_from=start, date_to=end, limit=MAX_SCAN_ROWS
    )

    by_cat: dict[str, dict[str, Any]] = {}
    for f in flows:
        b = by_cat.setdefault(f["category"], {"category": f["category"], "count": 0, "total": 0.0, "values": [], "units": set()})
        b["count"] += 1
        if f["value"] is not None:
            b["total"] += f["value"]
            b["values"].append(f["value"])
            b["units"].add(str(f["unit"] or ""))
    top_categories = []
    for b in sorted(by_cat.values(), key=lambda x: (-x["count"], x["category"])):
        units = b.pop("units") - {""}
        top_categories.append({
            "category": b["category"],
            "count": b["count"],
            "total": b["total"] if b["values"] else None,
            "unit": next(iter(units)) if len(units) == 1 else None,
        })

    done_dates: dict[str, set[str]] = {}
    for c in checkins:
        done_dates.setdefault(c["planId"], set()).add(c["date"])
    plan_titles = {p["planId"]: p["title"] for p in ctx.deps.db.list_plans(ctx.uid)}
    plan_scopes = {p["planId"]: p["scope"] for p in ctx.deps.db.list_plans(ctx.uid)}
    habit_summary = [
        {"planId": pid, "title": plan_titles.get(pid, pid), "doneDays": len(dates),
         "scope": plan_scopes.get(pid, "day")}
        for pid, dates in sorted(done_dates.items(), key=lambda kv: -len(kv[1]))
    ]

    notable = [
        {"date": e["date"], "kind": "milestone" if e["kind"] in ("highlight", "milestone") else "brief",
         "text": e["title"] or e["content"]}
        for e in entries_in
    ] + [
        {"date": _bucket_date(m["createdTs"], tz), "kind": "memory", "text": m["content"]}
        for m in memories
    ]
    notable.sort(key=lambda m: m["date"], reverse=True)
    active_days = {f["date"] for f in flows} | {c["date"] for c in checkins}
    return 200, {
        "kind": kind,
        "key": key,
        "periodLabel": label,
        "startDate": start,
        "endDate": end,
        "summary": {
            "activeDays": len(active_days),
            "totalDays": total_days,
            "flows": len(flows),
            "checkins": len(checkins),
            "memoriesAdded": len(memories),
            "photos": 0,
        },
        "topCategories": top_categories,
        "habitSummary": habit_summary,
        "notableMoments": notable[:20],
        "newMemories": [
            {"id": m["id"], "kind": m["kind"], "content": m["content"], "validFrom": m["createdTs"]}
            for m in memories[:20]
        ],
        "photoRefs": [],
    }


def get_journal_entries(ctx: Context) -> tuple[int, dict[str, Any]]:
    date = ctx.q("date", "").strip() or None
    kind = ctx.q("kind", "").strip() or None
    limit = H._query_int(ctx, "limit", 50, lo=1, hi=200)
    offset = H._query_int(ctx, "offset", 0, lo=0, hi=100_000)
    items, total = ctx.store.list_journal(ctx.uid, date=date, kind=kind, limit=limit, offset=offset)
    return 200, {"items": items, "total": total, "limit": limit, "offset": offset}


def post_journal_entries(ctx: Context) -> tuple[int, dict[str, Any]]:
    date = _valid_date(H._require_str(ctx.body, "date", max_len=10))
    kind = "note"
    if "kind" in ctx.body:
        kind = H._require_str(ctx.body, "kind", max_len=32)
        if kind not in JOURNAL_KINDS:
            raise RouteError(400, f"kind 需为 {' | '.join(sorted(JOURNAL_KINDS))}", "INVALID_ARGUMENT")
    title = H._optional_str(ctx.body, "title", max_len=256) or ""
    content = H._require_str(ctx.body, "content", max_len=16_384)
    payload = H._require_dict(ctx.body.get("payload", {}), "payload")
    entry = ctx.store.insert_journal(ctx.uid, uuid.uuid4().hex, date, kind, title, content, payload)
    return 200, {"entry": entry}


def put_journal_entry(ctx: Context) -> tuple[int, dict[str, Any]]:
    entry_id = ctx.params["id"]
    if ctx.store.get_journal(ctx.uid, entry_id) is None:
        raise RouteError(404, "生活志条目不存在", "NOT_FOUND")
    patch: dict[str, Any] = {}
    if "date" in ctx.body:
        patch["date"] = _valid_date(H._require_str(ctx.body, "date", max_len=10))
    if "kind" in ctx.body:
        kind = H._require_str(ctx.body, "kind", max_len=32)
        if kind not in JOURNAL_KINDS:
            raise RouteError(400, f"kind 需为 {' | '.join(sorted(JOURNAL_KINDS))}", "INVALID_ARGUMENT")
        patch["kind"] = kind
    if "title" in ctx.body:
        patch["title"] = H._optional_str(ctx.body, "title", max_len=256) or ""
    if "content" in ctx.body:
        patch["content"] = H._require_str(ctx.body, "content", max_len=16_384)
    if "payload" in ctx.body:
        patch["payload"] = H._require_dict(ctx.body["payload"], "payload")
    ctx.store.update_journal(ctx.uid, entry_id, patch)
    return 200, {"entry": ctx.store.get_journal(ctx.uid, entry_id)}


def delete_journal_entry(ctx: Context) -> tuple[int, dict[str, Any]]:
    if not ctx.store.delete_journal(ctx.uid, ctx.params["id"]):
        raise RouteError(404, "生活志条目不存在", "NOT_FOUND")
    return H._ok()


# ── analytics：成长面板服务端聚合（前端零换算） ───────────────
def _empty_weekday_rhythm() -> list[dict[str, Any]]:
    return [
        {"weekday": i, "label": WEEKDAY_LABELS[i], "flows": 0, "checkins": 0, "total": 0}
        for i in range(7)
    ]


def _calendar_buckets(
    flows: list[dict[str, Any]], checkins: list[dict[str, Any]], anchor: str, days: int = 90
) -> list[dict[str, Any]]:
    """单次遍历 O(N) 生成日历桶（旧实现 90 次全扫 = O(90N)）。"""
    dates = [_shift_date(anchor, -(days - 1 - i)) for i in range(days)]
    index = {d: i for i, d in enumerate(dates)}
    out = [{"date": d, "flows": 0, "checkins": 0, "total": 0} for d in dates]
    for f in flows:
        i = index.get(f["date"])
        if i is not None:
            out[i]["flows"] += 1
            out[i]["total"] += 1
    for c in checkins:
        i = index.get(c["date"])
        if i is not None:
            out[i]["checkins"] += 1
            out[i]["total"] += 1
    return out


def _analytics_categories(window_flows: list[dict[str, Any]], prev_flows: list[dict[str, Any]], anchor: str) -> list[dict[str, Any]]:
    def collect(rows: list[dict[str, Any]]) -> dict[str, dict[str, Any]]:
        out: dict[str, dict[str, Any]] = {}
        for f in rows:
            b = out.setdefault(f["category"], {
                "category": f["category"], "count": 0, "total": 0.0, "values": [],
                "lastTs": 0, "latest": None, "units": set(), "daily": {},
            })
            b["count"] += 1
            day = f["date"]
            b["daily"][day] = b["daily"].get(day, 0) + 1
            if f["value"] is not None:
                b["total"] += f["value"]
                b["values"].append(f["value"])
                b["units"].add(str(f["unit"] or ""))
            if f["ts"] >= b["lastTs"]:
                b["lastTs"] = f["ts"]
                b["latest"] = f["value"]
        return out

    current = collect(window_flows)
    previous = collect(prev_flows)
    signal_dates = [_shift_date(anchor, -(29 - i)) for i in range(30)]
    categories = []
    for name in sorted(current):
        b = current[name]
        p = previous.get(name, {"count": 0, "total": 0.0, "values": []})
        units = b["units"] - {""}
        mixed = len(units) > 1
        unit = next(iter(units)) if len(units) == 1 else None
        values = b["values"]
        mode = "cumulative" if values else "count"
        daily = b.pop("daily")
        series = []
        rolling = 0
        for idx, d in enumerate(signal_dates):
            v = daily.get(d, 0)
            series.append({"date": d, "value": v, "count": v})
            rolling += v
            if idx >= 7:
                rolling -= series[idx - 7]["value"]
            series[idx]["ma7"] = rolling / min(idx + 1, 7)
            series[idx]["isOutlier"] = False
        total, prev_total = b["total"], p["total"]
        delta = _delta_pct(total, prev_total) if values else _delta_pct(b["count"], p["count"])
        categories.append({
            "category": name,
            "metricMode": mode,
            "unit": unit,
            "mixedUnits": mixed,
            "count": b["count"],
            "total": total,
            "avg": (total / len(values)) if values else None,
            "min": min(values) if values else None,
            "max": max(values) if values else None,
            "latest": b["latest"],
            "lastPeriodTotal": prev_total,
            "lastPeriodAvg": (prev_total / len(p["values"])) if p["values"] else None,
            "lastPeriodCount": p["count"],
            "deltaPct": delta,
            "paceCurve": None,
            "signalSeries": series,
        })
    return categories


def get_analytics(ctx: Context) -> tuple[int, dict[str, Any]]:
    tz = H._query_int(ctx, "tz", 0, lo=-840, hi=840)
    range_key = ctx.q("range", "30d")
    days = ANALYTICS_RANGES.get(range_key)
    if days is None:
        raise RouteError(400, "range 需为 week | month | 30d | 90d | year", "INVALID_ARGUMENT")

    plans = ctx.deps.db.list_plans(ctx.uid)
    anchor = H._rtc_date(H._rtc_anchor_safe(ctx, RtcCommand.NOW))
    range_label = f"近 {days} 天 · 服务端聚合"
    completion = {
        "done": sum(1 for p in plans if p["done"]),
        "total": len(plans),
        "rate": (sum(1 for p in plans if p["done"]) / len(plans)) if plans else 0.0,
    }

    if not DATE_RE.fullmatch(anchor):
        # RTC 不可达：降级为空窗口，不伪造「今天」（S4/S5：锚点日期只认服务端）
        return 200, {
            "range": range_key,
            "rangeLabel": range_label,
            "paceLabel": "服务端聚合",
            "overview": {
                "activeDays": 0, "totalCheckins": 0, "totalFlows": 0,
                "streakDays": 0, "bestStreak": 0, "checkinStreakDays": 0,
                "paceCheckinsDeltaPct": None, "paceFlowsDeltaPct": None,
                "calendar90d": [], "truncated": False,
                "insights": ["RTC 缝 B 不可达，聚合窗口未对齐服务端日期"],
            },
            "execution": {
                "completion": completion, "planStats": [], "habitMatrix": [],
                "weeklyCheckins12w": [], "weekdayRhythm": _empty_weekday_rhythm(),
            },
            "metrics": {"unitPanels": [], "categories": []},
            "rhythm": {
                "punchcard": [],
                "hourBuckets": {"morning": 0, "afternoon": 0, "evening": 0, "night": 0},
                "keystoneLifts": [], "loadCurve": [],
            },
        }

    week_cache: dict[str, str] = {}

    def week_start(d: str) -> str:
        if d not in week_cache:
            dt = datetime.strptime(d, "%Y-%m-%d").date()
            week_cache[d] = (dt - timedelta(days=dt.weekday())).isoformat()
        return week_cache[d]

    start = _shift_date(anchor, -(days - 1))
    prev_start = _shift_date(start, -days)
    prev_end = _shift_date(start, -1)
    # 单次日期范围 SQL 查询 + 索引；超预算时保留窗口内最新 MAX_SCAN_ROWS 行并上报 truncated
    load_start = min(prev_start, _shift_date(anchor, -89), _shift_date(week_start(anchor), -11 * 7))
    flows, flows_truncated = _load_flows_with_truncation(ctx, tz, start=load_start, end=anchor)
    checkins, checkins_truncated = _load_checkins_with_truncation(ctx, tz, start=load_start, end=anchor)
    truncated = flows_truncated or checkins_truncated
    window_flows = _date_window(flows, start, anchor)
    window_checkins = _date_window(checkins, start, anchor)
    prev_flows = _date_window(flows, prev_start, prev_end)
    prev_checkins = _date_window(checkins, prev_start, prev_end)

    active_dates = {f["date"] for f in window_flows} | {c["date"] for c in window_checkins}

    calendar90d = _calendar_buckets(flows, checkins, anchor, 90)

    weekly: dict[str, dict[str, int]] = {}
    for i in range(12):
        wk = _shift_date(week_start(anchor), -(11 - i) * 7)
        weekly[wk] = {"weekStart": wk, "done": 0, "flows": 0}
    for c in checkins:
        wk = week_start(c["date"])
        if wk in weekly:
            weekly[wk]["done"] += 1
    for f in flows:
        wk = week_start(f["date"])
        if wk in weekly:
            weekly[wk]["flows"] += 1

    weekday_rhythm = _empty_weekday_rhythm()
    for f in window_flows:
        wd = datetime.strptime(f["date"], "%Y-%m-%d").weekday()
        weekday_rhythm[wd]["flows"] += 1
        weekday_rhythm[wd]["total"] += 1
    for c in window_checkins:
        wd = datetime.strptime(c["date"], "%Y-%m-%d").weekday()
        weekday_rhythm[wd]["checkins"] += 1
        weekday_rhythm[wd]["total"] += 1

    plan_dates: dict[str, set[str]] = {}
    for c in checkins:
        plan_dates.setdefault(c["planId"], set()).add(c["date"])
    window_dates = {_shift_date(anchor, -i) for i in range(days)}
    plan_stats = [
        {
            "planId": p["planId"], "title": p["title"], "scope": p["scope"],
            "doneDays": len(plan_dates.get(p["planId"], set()) & window_dates),
            "targetDays": None,
            "rate": len(plan_dates.get(p["planId"], set()) & window_dates) / days,
            "currentStreak": 0, "bestStreak": 0, "streakUnit": "day",
        }
        for p in plans
    ]

    categories = _analytics_categories(window_flows, prev_flows, anchor)
    unit_panels: dict[str, dict[str, Any]] = {}
    for cat in categories:
        unit = cat["unit"] or "次"
        mode = "cumulative" if cat["metricMode"] == "cumulative" else "gauge"
        group = unit_panels.setdefault(unit, {
            "unit": unit, "metricMode": mode, "count": 0, "total": 0.0,
            "avg": None, "lastPeriodTotal": 0.0, "categories": [],
        })
        group["count"] += cat["count"]
        group["total"] += cat["total"]
        group["lastPeriodTotal"] += cat["lastPeriodTotal"]
        group["categories"].append({
            "category": cat["category"], "count": cat["count"], "total": cat["total"],
            "avg": cat["avg"], "latest": cat["latest"],
            "lastPeriodTotal": cat["lastPeriodTotal"], "lastPeriodAvg": cat["lastPeriodAvg"],
            "sharePct": round(cat["total"] / group["total"] * 100) if group["total"] else 0,
        })
    for group in unit_panels.values():
        group["total"] = group["total"] or 0

    punchcard_map: dict[tuple[int, int], dict[str, Any]] = {}
    hour_buckets = {"morning": 0, "afternoon": 0, "evening": 0, "night": 0}
    for f in window_flows:
        weekday = datetime.strptime(f["date"], "%Y-%m-%d").weekday()
        slot = _bucket_hour(f["ts"], tz)
        cell = punchcard_map.setdefault((weekday, slot), {"weekday": weekday, "slot": slot, "count": 0, "flows": 0, "checkins": 0})
        cell["count"] += 1
        cell["flows"] += 1
        if 5 <= slot < 11:
            hour_buckets["morning"] += 1
        elif 11 <= slot < 17:
            hour_buckets["afternoon"] += 1
        elif 17 <= slot < 23:
            hour_buckets["evening"] += 1
        else:
            hour_buckets["night"] += 1

    top = max(categories, key=lambda c: c["count"]) if categories else None
    insights = [
        f"近 {days} 天活跃 {len(active_dates)} 天，流水 {len(window_flows)} 笔、打卡 {len(window_checkins)} 次",
    ]
    if top is not None:
        insights.append(f"最活跃分类：{top['category']}（{top['count']} 笔）")
    if completion["total"] > 0:
        insights.append(f"计划完成率 {round(completion['rate'] * 100)}%（{completion['done']}/{completion['total']}）")
    if truncated:
        insights.append(f"流水或打卡超过单次扫描上限（{MAX_SCAN_ROWS} 条），仅统计窗口内最近数据")

    return 200, {
        "range": range_key,
        "rangeLabel": range_label,
        "paceLabel": "服务端聚合",
        "overview": {
            "activeDays": len(active_dates),
            "totalCheckins": len(window_checkins),
            "totalFlows": len(window_flows),
            "streakDays": 0,
            "bestStreak": 0,
            "checkinStreakDays": 0,
            "paceCheckinsDeltaPct": _delta_pct(len(window_checkins), len(prev_checkins)),
            "paceFlowsDeltaPct": _delta_pct(len(window_flows), len(prev_flows)),
            "calendar90d": calendar90d,
            "truncated": truncated,
            "insights": insights,
        },
        "execution": {
            "completion": completion,
            "planStats": plan_stats,
            "habitMatrix": [],
            "weeklyCheckins12w": [weekly[_shift_date(week_start(anchor), -(11 - i) * 7)] for i in range(12)],
            "weekdayRhythm": weekday_rhythm,
        },
        "metrics": {"unitPanels": list(unit_panels.values()), "categories": categories},
        "rhythm": {
            "punchcard": sorted(punchcard_map.values(), key=lambda c: (c["weekday"], c["slot"])),
            "hourBuckets": hour_buckets,
            "keystoneLifts": [],
            "loadCurve": [],
        },
    }


# ── search：跨 journal / 记忆 / 计划 / 对话 / 通知的服务端搜索 ──
def _payload_snippet(payload: dict[str, Any]) -> str:
    parts = [str(v) for v in payload.values() if isinstance(v, str) and v.strip()]
    text = " · ".join(parts)
    return text[:120]


def _payload_hit(payload: dict[str, Any], needle: str) -> bool:
    return needle in json.dumps(payload, ensure_ascii=False).lower()


def get_search(ctx: Context) -> tuple[int, dict[str, Any]]:
    tz = H._query_int(ctx, "tz", 0, lo=-840, hi=840)
    raw_query = ctx.q("q", "").strip()
    needle = raw_query.lower()
    if not needle:
        raise RouteError(400, "q 必填", "INVALID_ARGUMENT")
    if len(needle) > 256:
        raise RouteError(400, "q 过长", "INVALID_ARGUMENT")
    limit = H._query_int(ctx, "limit", 20, lo=1, hi=50)

    # SQL LIKE 预筛（按 uid 归属 + 最多 MAX_SEARCH_SCAN 行），再精确匹配与截断响应预算；
    # 不再对 10 万行逐行 json.dumps，也不加载会话 JSONL 正文（uid 白名单隔离不退化）。
    memories = []
    for m in ctx.store.search_source(ctx.uid, "memory", raw_query, limit=MAX_SEARCH_SCAN):
        if needle in m["content"].lower() or needle in m["topic"].lower():
            memories.append({
                "id": m["id"], "kind": m["kind"], "content": m["content"],
                "date": _bucket_date(m["createdTs"], tz), "route": "/memory",
            })
            if len(memories) >= limit:
                break

    journal = []
    for e in ctx.store.search_source(ctx.uid, "journal", raw_query, limit=MAX_SEARCH_SCAN):
        if needle in e["content"].lower() or needle in e["title"].lower():
            journal.append({
                "id": e["id"], "title": e["title"], "content": e["content"],
                "date": e["date"], "route": "/journal",
            })
            if len(journal) >= limit:
                break

    ledger = []
    for e in ctx.store.search_source(ctx.uid, "ledger", raw_query, limit=MAX_SEARCH_SCAN):
        payload = e["payload"]
        if not _payload_hit(payload, needle):
            continue
        title = str(payload.get("title") or payload.get("category") or payload.get("planId") or e["kind"])
        ledger.append({
            "seq": e["seq"],
            "kind": "plan" if e["kind"].startswith("plan") else "event",
            "title": title,
            "snippet": _payload_snippet(payload) or title,
            "date": _bucket_date(e["ts"], tz),
            "route": "/projects" if e["kind"].startswith("plan") else "/category",
        })
        if len(ledger) >= limit:
            break

    conversations = []
    for c in ctx.store.search_source(ctx.uid, "conversations", raw_query, limit=MAX_SEARCH_SCAN):
        if needle in c["title"].lower():
            conversations.append({
                "cid": c["id"], "title": c["title"], "snippet": "对话记录",
                "date": _bucket_date(c["createdTs"], tz), "route": f"/chat?cid={c['id']}",
            })
            if len(conversations) >= limit:
                break

    notifications = []
    for n in ctx.store.search_source(ctx.uid, "notifications", raw_query, limit=MAX_SEARCH_SCAN):
        if needle in json.dumps({"params": n["params"], "kind": n["kind"], "code": n["code"]}, ensure_ascii=False).lower():
            notifications.append({
                "seq": n["seq"], "snippet": _notification_text(n["params"], n["code"]),
                "date": _bucket_date(n["createdTs"], tz), "route": "/task",
            })
            if len(notifications) >= limit:
                break

    return 200, {
        "query": needle,
        "memories": memories,
        "ledger": ledger,
        "journal": journal,
        "conversations": conversations,
        "notifications": notifications,
    }
