"""缝 A 扩展路由处理器：统一返回 (status, body)，鉴权 uid 由 app.py 注入。

边界约束：
- 所有带时间/提醒的写一律经 RtcClient（缝 B），网关不自行计算日期时间；
- 网关只写 gateway.db，绝不直接写 rtc.db；
- 每个查询与写入都强制按 uid 归属过滤；
- BYOK 密钥只以密文落库，任何响应都不回传明文或密文。
"""

from __future__ import annotations

import json
import uuid
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from pathlib import Path
from time import monotonic
from typing import Any, Mapping

from ..auth import AuthError, validate_timezone
from ..conversation.log import log_path_for, stream_events
from ..db import GatewayDB, now_ms
from ..i18n import render_error
from ..rtc_client import RtcClient, RtcCommand, RtcContractError
from . import crypto
from .store import RouteStore

PERIODS = frozenset({"today", "week", "month", "year"})
WIDGET_KINDS = frozenset({"note", "progress", "plan", "metric", "habit_grid", "feed", "checklist"})
PLAN_STATUSES = frozenset({"todo", "in_progress", "testing", "done", "dropped"})
MEMORY_KINDS = frozenset({"fact", "interest", "decision", "skill", "note"})
MEMORY_STATUSES = frozenset({"active", "pending", "rejected", "archived"})
MODEL_KINDS = frozenset({"chat", "embedding"})

# 允许的计划时间/提醒字段（全部原样交给 RTC，网关不解释、不换算）
_PLAN_TIME_KEYS = frozenset({
    "start", "end", "startDate", "due", "dueDate", "deadline", "date", "when", "at",
    "rrule", "pre_remind", "reminders", "ddl_ladder", "snooze", "window", "interval",
    "repeat", "ack_policy", "checklist", "oneoff", "title", "label", "update",
})
_RTC_EDIT_KEYS = frozenset({"start", "end", "rrule", "deadline", "pre_remind", "ddl_ladder", "snooze"})


class RouteError(Exception):
    """路由层可预期错误；dispatch 会归一成 (status, body)。"""

    def __init__(self, status: int, message: str, code: str = "INVALID_ARGUMENT") -> None:
        super().__init__(message)
        self.status = status
        self.message = message
        self.code = code


@dataclass(frozen=True)
class Download:
    """附件下载响应：dispatch 原样透传，由 app.py 以非 JSON 形态发送（Content-Disposition）。"""

    status: int
    content_type: str
    filename: str
    text: str


@dataclass(frozen=True)
class Deps:
    db: GatewayDB
    rtc: RtcClient | None = None
    config: Any = None
    secret: str | bytes | None = None
    locale: str = "zh-CN"

    @classmethod
    def resolve(cls, raw: Any) -> "Deps":
        if isinstance(raw, cls):
            return raw
        if isinstance(raw, Mapping):
            return cls(
                db=raw["db"],
                rtc=raw.get("rtc"),
                config=raw.get("config"),
                secret=raw.get("secret"),
                locale=raw.get("locale", "zh-CN"),
            )
        return cls(db=raw.db, rtc=getattr(raw, "rtc", None), config=getattr(raw, "config", None))


@dataclass
class Context:
    uid: str
    method: str
    path: str
    params: Mapping[str, str]
    query: Mapping[str, list[str]]
    body: Mapping[str, Any]
    deps: Deps
    store: RouteStore
    _key: bytes | None = None

    def master_key(self) -> bytes:
        if self._key is None:
            data_dir = getattr(self.deps.config, "data_dir", None) if self.deps.config else None
            self._key = crypto.master_key(data_dir, self.deps.secret)
        return self._key

    def q(self, name: str, default: str = "") -> str:
        values = self.query.get(name)
        return values[0] if values else default

    def require_rtc(self) -> RtcClient:
        if self.deps.rtc is None:
            raise RouteError(502, "RTC 缝 B 未配置", "RTC_UNAVAILABLE")
        return self.deps.rtc

    def rtc_call(
        self, command: str, rtc_params: Mapping[str, Any] | None = None, *, idempotency_key: str | None = None
    ) -> Any:
        try:
            return self.require_rtc().call_for_uid(
                self.uid, command, rtc_params, idempotency_key=idempotency_key
            )
        except RtcContractError as exc:
            raise RouteError(502, render_error(exc.code, locale=self.deps.locale), exc.code) from exc


# ── 校验工具 ────────────────────────────────────────────────
def _require_str(body: Mapping[str, Any], key: str, *, max_len: int = 4096, allow_empty: bool = False) -> str:
    value = body.get(key)
    if not isinstance(value, str):
        raise RouteError(400, f"{key} 必须是字符串", "INVALID_ARGUMENT")
    value = value.strip()
    if not allow_empty and not value:
        raise RouteError(400, f"{key} 必填", "INVALID_ARGUMENT")
    if len(value) > max_len:
        raise RouteError(400, f"{key} 过长", "INVALID_ARGUMENT")
    return value


def _optional_str(body: Mapping[str, Any], key: str, *, max_len: int = 4096) -> str | None:
    if key not in body or body[key] is None:
        return None
    return _require_str(body, key, max_len=max_len, allow_empty=True)


def _require_int(value: Any, name: str, *, lo: int | None = None, hi: int | None = None) -> int:
    if isinstance(value, bool) or not isinstance(value, int):
        raise RouteError(400, f"{name} 需为整数", "INVALID_ARGUMENT")
    if lo is not None and value < lo:
        raise RouteError(400, f"{name} 不能小于 {lo}", "INVALID_ARGUMENT")
    if hi is not None and value > hi:
        raise RouteError(400, f"{name} 不能大于 {hi}", "INVALID_ARGUMENT")
    return value


def _query_int(ctx: Context, name: str, default: int, *, lo: int, hi: int) -> int:
    raw = ctx.q(name)
    if not raw:
        return default
    try:
        parsed = int(raw)
    except ValueError as exc:
        raise RouteError(400, f"{name} 需为整数", "INVALID_ARGUMENT") from exc
    return _require_int(parsed, name, lo=lo, hi=hi)


def _require_dict(value: Any, name: str) -> dict[str, Any]:
    if not isinstance(value, dict):
        raise RouteError(400, f"{name} 必须是 JSON 对象", "INVALID_ARGUMENT")
    return value


def _require_url(value: str) -> str:
    if not value.startswith(("http://", "https://")) or len(value) > 2048:
        raise RouteError(400, "baseURL 需为 http(s) 地址", "INVALID_ARGUMENT")
    return value.rstrip("/")


def _ok(**extra: Any) -> tuple[int, dict[str, Any]]:
    return 200, {"ok": True, **extra}


def _rtc_anchor(ctx: Context, command: str = RtcCommand.STATUS, params: Mapping[str, Any] | None = None) -> dict[str, Any]:
    """日期/时间权威来自 RTC；网关仅透传结构化 code+params。"""
    resp = ctx.rtc_call(command, params)
    return {
        "date": resp.params.get("date"),
        "code": resp.code,
        "params": resp.params,
        "rev": resp.rev,
        "seq": resp.seq,
    }


def _rtc_date(anchor: Mapping[str, Any] | None) -> str:
    """RTC 权威日期：status 的 date 或 now 的 data.date（网关不自行算日期）。"""
    if not anchor:
        return ""
    params = anchor.get("params") or {}
    data = params.get("data") if isinstance(params.get("data"), Mapping) else {}
    return str(params.get("date") or data.get("date") or "")


def _rtc_anchor_safe(
    ctx: Context, command: str = RtcCommand.STATUS, params: Mapping[str, Any] | None = None
) -> dict[str, Any] | None:
    """只读锚点：RTC 不支持该查询时降级为 None，不让整页 502。"""
    try:
        return _rtc_anchor(ctx, command, params)
    except RouteError as exc:
        if exc.status >= 500:
            return None
        raise


# ── flows / void ────────────────────────────────────────────
def post_flows(ctx: Context) -> tuple[int, dict[str, Any]]:
    category = _require_str(ctx.body, "category", max_len=128)
    payload: dict[str, Any] = {"category": category}
    for key in ("note", "unit"):
        value = _optional_str(ctx.body, key, max_len=1024)
        if value:
            payload[key] = value
    if ctx.body.get("value") is not None:
        value = ctx.body["value"]
        if isinstance(value, bool) or not isinstance(value, (int, float)):
            raise RouteError(400, "value 需为数字", "INVALID_ARGUMENT")
        payload["value"] = value
    entry = ctx.deps.db.append_ledger(ctx.uid, "event", payload)
    return 200, {"seq": entry["seq"], "ts": entry["ts"]}


def post_void(ctx: Context) -> tuple[int, dict[str, Any]]:
    seq = _require_int(ctx.body.get("seq"), "seq", lo=1)
    if not ctx.deps.db.void_ledger(ctx.uid, seq):
        raise RouteError(404, "seq 不存在或已作废", "NOT_FOUND")
    return _ok()


# ── panels ──────────────────────────────────────────────────
def _panel_categories(ctx: Context) -> tuple[list[dict[str, Any]], list[str]]:
    merges: dict[str, str] = ctx.store.get_setting(ctx.uid, "panel.merges", {})
    archived: list[str] = ctx.store.get_setting(ctx.uid, "panels.archived", [])
    buckets: dict[str, dict[str, Any]] = {}
    for entry in ctx.store.list_events(ctx.uid):
        if entry["voided"]:
            continue
        category = str(entry["payload"].get("category") or "")
        if not category:
            continue
        category = merges.get(category, category)
        bucket = buckets.setdefault(category, {
            "category": category, "count": 0, "lastTs": 0, "total": 0, "values": []
        })
        bucket["count"] += 1
        bucket["lastTs"] = max(bucket["lastTs"], entry["ts"])
        value = entry["payload"].get("value")
        if isinstance(value, (int, float)) and not isinstance(value, bool):
            bucket["total"] += value
            bucket["values"].append(value)
    result = []
    for bucket in sorted(buckets.values(), key=lambda b: (-b["lastTs"], b["category"])):
        values = bucket.pop("values")
        bucket["avg"] = (bucket["total"] / len(values)) if values else None
        result.append(bucket)
    return result, archived


def get_panels(ctx: Context) -> tuple[int, dict[str, Any]]:
    categories, archived = _panel_categories(ctx)
    return 200, {"categories": categories, "archived": archived}


def get_panels_overview(ctx: Context) -> tuple[int, dict[str, Any]]:
    period = ctx.q("period", "today")
    if period not in PERIODS:
        raise RouteError(400, "period 需为 today | week | month | year", "INVALID_ARGUMENT")
    _query_int(ctx, "tz", 0, lo=-840, hi=840)
    anchor = _rtc_anchor_safe(ctx, RtcCommand.NOW) or {}
    categories, archived = _panel_categories(ctx)
    flows = [
        {"seq": e["seq"], "ts": e["ts"], **e["payload"]}
        for e in ctx.store.list_events(ctx.uid)
        if not e["voided"]
    ]
    return 200, {
        "period": period,
        # S4/S5 客户端零换算：盘面页的 today 也由服务端（RTC 权威）给出，前端不再本地取日期
        "today": _rtc_date(anchor),
        "count": len(flows),
        "activeCategories": len(categories),
        "archived": archived,
        "categories": categories,
        "daily": (anchor.get("params") or {}).get("daily", []),
        "flows": flows,
        "lastPeriod": (anchor.get("params") or {}).get("lastPeriod", {"count": 0}),
        "unitGroups": (anchor.get("params") or {}).get("unitGroups", []),
        "rtc": {k: anchor.get(k) for k in ("code", "params", "rev", "seq")},
    }


def get_panels_category(ctx: Context) -> tuple[int, dict[str, Any]]:
    category = ctx.params["name"]
    period = ctx.q("period", "today")
    if period not in PERIODS:
        raise RouteError(400, "period 需为 today | week | month | year", "INVALID_ARGUMENT")
    _query_int(ctx, "tz", 0, lo=-840, hi=840)
    anchor = _rtc_anchor(ctx, RtcCommand.HISTORY, {"range": period})
    merges: dict[str, str] = ctx.store.get_setting(ctx.uid, "panel.merges", {})
    canonical = merges.get(category, category)
    flows = [
        {"seq": e["seq"], "ts": e["ts"], **e["payload"]}
        for e in ctx.store.list_events(ctx.uid)
        if not e["voided"] and merges.get(str(e["payload"].get("category") or ""), e["payload"].get("category")) == canonical
    ]
    values = [f["value"] for f in flows if isinstance(f.get("value"), (int, float)) and not isinstance(f.get("value"), bool)]
    return 200, {
        "period": period,
        "category": canonical,
        # S4/S5 客户端零换算：today 由服务端给出（HISTORY 锚点内的 RTC 权威日期）
        "today": _rtc_date(anchor),
        "count": len(flows),
        "total": sum(values),
        "daily": anchor["params"].get("daily", []),
        "flows": flows,
        "lastPeriod": anchor["params"].get("lastPeriod", {"count": 0, "total": 0}),
        "rtc": {k: anchor.get(k) for k in ("code", "params", "rev", "seq")},
    }


def get_panels_progress(ctx: Context) -> tuple[int, dict[str, Any]]:
    _query_int(ctx, "tz", 0, lo=-840, hi=840)
    anchor = _rtc_anchor(ctx)
    plans = ctx.deps.db.list_plans(ctx.uid)
    done = sum(1 for p in plans if p["done"])
    categories, _ = _panel_categories(ctx)
    voided = sum(1 for e in ctx.store.list_events(ctx.uid) if e["voided"])
    top = max(categories, key=lambda c: c["count"]) if categories else None
    completion = {"done": done, "total": len(plans), "rate": (done / len(plans)) if plans else 0.0}
    return 200, {
        "streakDays": 0,
        "checkinStreakDays": 0,
        "completion": completion,
        "weekOverWeek": [],
        "trend14": anchor["params"].get("trend14", []),
        "bestStreak": 0,
        "weeklyDone8w": [],
        "hourBuckets": {"morning": 0, "afternoon": 0, "evening": 0, "night": 0},
        "topCategory": {"category": top["category"], "count": top["count"]} if top else None,
        "voidedFlows": voided,
        "insights": [],
        "rtc": {k: anchor.get(k) for k in ("code", "params", "rev", "seq")},
    }


def post_panels_merge(ctx: Context) -> tuple[int, dict[str, Any]]:
    source = _require_str(ctx.body, "from", max_len=128)
    target = _require_str(ctx.body, "to", max_len=128)
    if source == target:
        raise RouteError(400, "from 与 to 不能相同", "INVALID_ARGUMENT")
    moved = ctx.store.rewrite_event_category(ctx.uid, source, target)
    merges: dict[str, str] = ctx.store.get_setting(ctx.uid, "panel.merges", {})
    merges[source] = target
    ctx.store.set_setting(ctx.uid, "panel.merges", merges)
    archived = [a for a in ctx.store.get_setting(ctx.uid, "panels.archived", []) if a != source]
    ctx.store.set_setting(ctx.uid, "panels.archived", archived)
    return 200, {"moved": moved, "archived": archived}


def post_panels_archive(ctx: Context) -> tuple[int, dict[str, Any]]:
    name = _require_str(ctx.body, "name", max_len=128)
    archived = list(ctx.store.get_setting(ctx.uid, "panels.archived", []))
    if name not in archived:
        archived.append(name)
    ctx.store.set_setting(ctx.uid, "panels.archived", archived)
    return 200, {"archived": archived}


def post_panels_unarchive(ctx: Context) -> tuple[int, dict[str, Any]]:
    name = _require_str(ctx.body, "name", max_len=128)
    archived = [a for a in ctx.store.get_setting(ctx.uid, "panels.archived", []) if a != name]
    ctx.store.set_setting(ctx.uid, "panels.archived", archived)
    return 200, {"archived": archived}


# ── notifications ───────────────────────────────────────────
def get_notifications(ctx: Context) -> tuple[int, dict[str, Any]]:
    unread = ctx.q("unread") in ("1", "true", "yes")
    return 200, ctx.store.list_notifications(ctx.uid, unread_only=unread)


def post_notifications_read(ctx: Context) -> tuple[int, dict[str, Any]]:
    all_read = bool(ctx.body.get("all"))
    seq = None
    if not all_read:
        seq = _require_int(ctx.body.get("seq"), "seq", lo=1)
    ctx.store.mark_notifications_read(ctx.uid, seq, all_read=all_read)
    return _ok()


# ── models（BYOK，Key 只存加密字段） ─────────────────────────
def _model_view(row: dict[str, Any]) -> dict[str, Any]:
    return {
        "id": row["id"],
        "baseURL": row["base_url"],
        "model": row["model"],
        "contextWindow": row["context_window"],
        "platform": row["platform"],
        "kind": row["kind"],
        "multimodal": bool(row["multimodal"]),
        "hasApiKey": bool(row["api_key_enc"]),
        "createdTs": row["created_ts"],
        "updatedTs": row["updated_ts"],
    }


def _validate_model_fields(body: Mapping[str, Any], *, create: bool) -> dict[str, Any]:
    patch: dict[str, Any] = {}
    if "baseURL" in body or create:
        patch["baseURL"] = _require_url(_require_str(body, "baseURL", max_len=2048))
    if "model" in body or create:
        patch["model"] = _require_str(body, "model", max_len=256)
    if "kind" in body:
        kind = _require_str(body, "kind", max_len=32)
        if kind not in MODEL_KINDS:
            raise RouteError(400, "kind 需为 chat | embedding", "INVALID_ARGUMENT")
        patch["kind"] = kind
    elif create:
        patch["kind"] = "chat"
    if "platform" in body:
        patch["platform"] = _optional_str(body, "platform", max_len=128)
    if "multimodal" in body:
        val = body["multimodal"]
        if not isinstance(val, bool):
            raise RouteError(400, "multimodal 需为布尔值", "INVALID_ARGUMENT")
        patch["multimodal"] = val
    if "contextWindow" in body:
        cw = body["contextWindow"]
        if cw is not None:
            patch["contextWindow"] = _require_int(cw, "contextWindow", lo=1, hi=10_000_000)
        else:
            patch["contextWindow"] = None
    if "apiKey" in body:
        key = body["apiKey"]
        if key is not None and not isinstance(key, str):
            raise RouteError(400, "apiKey 需为字符串", "INVALID_ARGUMENT")
        if key:
            if len(key) > 8192:
                raise RouteError(400, "apiKey 过长", "INVALID_ARGUMENT")
            patch["apiKey"] = key
    return patch


def get_models(ctx: Context) -> tuple[int, dict[str, Any]]:
    providers = [_model_view(row) for row in ctx.store.list_models(ctx.uid)]
    active = ctx.store.get_active_model(ctx.uid)
    if active is not None and not any(p["id"] == active for p in providers):
        active = None
    return 200, {"activeId": active, "providers": providers}


def post_models(ctx: Context) -> tuple[int, dict[str, Any]]:
    patch = _validate_model_fields(ctx.body, create=True)
    model_id = uuid.uuid4().hex
    record = {
        "id": model_id,
        "baseURL": patch["baseURL"],
        "model": patch["model"],
        "kind": patch["kind"],
        "platform": patch.get("platform"),
        "contextWindow": patch.get("contextWindow"),
        "multimodal": patch.get("multimodal", False),
        "apiKeyEnc": crypto.encrypt(patch["apiKey"], ctx.master_key()) if patch.get("apiKey") else "",
    }
    ctx.store.insert_model(ctx.uid, record)
    return 200, {"id": model_id}


def put_model(ctx: Context) -> tuple[int, dict[str, Any]]:
    model_id = ctx.params["id"]
    if ctx.store.get_model(ctx.uid, model_id) is None:
        raise RouteError(404, "模型配置不存在", "NOT_FOUND")
    patch = _validate_model_fields(ctx.body, create=False)
    if "apiKey" in patch:
        patch["apiKeyEnc"] = crypto.encrypt(patch.pop("apiKey"), ctx.master_key()) if patch["apiKey"] else ""
    ctx.store.update_model(ctx.uid, model_id, patch)
    return _ok()


def delete_model(ctx: Context) -> tuple[int, dict[str, Any]]:
    if not ctx.store.delete_model(ctx.uid, ctx.params["id"]):
        raise RouteError(404, "模型配置不存在", "NOT_FOUND")
    return _ok()


def put_model_active(ctx: Context) -> tuple[int, dict[str, Any]]:
    model_id = ctx.params["id"]
    if ctx.store.get_model(ctx.uid, model_id) is None:
        raise RouteError(404, "模型配置不存在", "NOT_FOUND")
    ctx.store.set_active_model(ctx.uid, model_id)
    return _ok()


def post_model_test(ctx: Context) -> tuple[int, dict[str, Any]]:
    model_id = ctx.params["id"]
    row = ctx.store.get_model(ctx.uid, model_id)
    if row is None:
        raise RouteError(404, "模型配置不存在", "NOT_FOUND")
    if not row["api_key_enc"]:
        return 200, {"ok": False, "error": "API_KEY_MISSING"}
    return 200, {"ok": True}


def post_model_test_draft(ctx: Context) -> tuple[int, dict[str, Any]]:
    patch = _validate_model_fields(ctx.body, create=True)
    editing_id = _optional_str(ctx.body, "editingId", max_len=128)
    has_key = bool(patch.get("apiKey"))
    if not has_key and editing_id:
        existing = ctx.store.get_model(ctx.uid, editing_id)
        has_key = bool(existing and existing["api_key_enc"])
    if not has_key:
        return 200, {"ok": False, "error": "API_KEY_MISSING"}
    return 200, {"ok": True}


# ── widgets ─────────────────────────────────────────────────
def get_widgets(ctx: Context) -> tuple[int, dict[str, Any]]:
    _query_int(ctx, "tz", 0, lo=-840, hi=840)
    anchor = _rtc_anchor_safe(ctx) or {}
    widgets = ctx.store.list_widgets(ctx.uid)
    for widget in widgets:
        if widget["kind"] in ("metric", "habit_grid"):
            widget["computed"] = anchor.get("params") or {}
    return 200, widgets


def post_widgets(ctx: Context) -> tuple[int, dict[str, Any]]:
    kind = _require_str(ctx.body, "kind", max_len=64)
    if kind not in WIDGET_KINDS:
        raise RouteError(400, f"kind 需为 {' | '.join(sorted(WIDGET_KINDS))}", "INVALID_ARGUMENT")
    title = _require_str(ctx.body, "title", max_len=256)
    payload = _require_dict(ctx.body.get("payload"), "payload")
    sort = _require_int(ctx.body.get("sort", 0), "sort", lo=-1_000_000, hi=1_000_000)
    widget_id = uuid.uuid4().hex
    return 200, ctx.store.insert_widget(ctx.uid, widget_id, kind, title, payload, sort)


def put_widget(ctx: Context) -> tuple[int, dict[str, Any]]:
    widget_id = ctx.params["id"]
    if ctx.store.get_widget(ctx.uid, widget_id) is None:
        raise RouteError(404, "widget 不存在", "NOT_FOUND")
    patch: dict[str, Any] = {}
    if "title" in ctx.body:
        patch["title"] = _require_str(ctx.body, "title", max_len=256)
    if "payload" in ctx.body:
        patch["payload"] = _require_dict(ctx.body["payload"], "payload")
    if "sort" in ctx.body:
        patch["sort"] = _require_int(ctx.body["sort"], "sort", lo=-1_000_000, hi=1_000_000)
    ctx.store.update_widget(ctx.uid, widget_id, patch)
    return 200, ctx.store.get_widget(ctx.uid, widget_id)


def delete_widget(ctx: Context) -> tuple[int, dict[str, Any]]:
    if not ctx.store.delete_widget(ctx.uid, ctx.params["id"]):
        raise RouteError(404, "widget 不存在", "NOT_FOUND")
    return _ok()


# ── memory/items ────────────────────────────────────────────
def get_memory_items(ctx: Context) -> tuple[int, dict[str, Any]]:
    kind = ctx.q("kind") or None
    status = ctx.q("status") or None
    limit = _query_int(ctx, "limit", 200, lo=1, hi=1000)
    return 200, {"items": ctx.store.list_memory(ctx.uid, kind=kind, status=status, limit=limit)}


def post_memory_items(ctx: Context) -> tuple[int, dict[str, Any]]:
    kind = _require_str(ctx.body, "kind", max_len=64)
    if kind not in MEMORY_KINDS:
        raise RouteError(400, "kind 非法", "INVALID_ARGUMENT")
    content = _require_str(ctx.body, "content", max_len=16_384)
    status = "active"
    if "status" in ctx.body:
        status = _require_str(ctx.body, "status", max_len=64)
        if status not in MEMORY_STATUSES:
            raise RouteError(400, "status 非法", "INVALID_ARGUMENT")
    importance = _require_int(ctx.body.get("importance", 0), "importance", lo=0, hi=100)
    topic = _optional_str(ctx.body, "topic", max_len=256) or ""
    item = ctx.store.insert_memory(ctx.uid, uuid.uuid4().hex, kind, status, topic, content, importance)
    return 200, {"item": item}


def delete_memory_items(ctx: Context) -> tuple[int, dict[str, Any]]:
    if ctx.body.get("confirm") != "clear":
        raise RouteError(400, "清空需 confirm='clear'", "INVALID_ARGUMENT")
    return 200, {"removed": ctx.store.clear_memory(ctx.uid)}


def put_memory_item(ctx: Context) -> tuple[int, dict[str, Any]]:
    item_id = ctx.params["id"]
    if ctx.store.get_memory(ctx.uid, item_id) is None:
        raise RouteError(404, "记忆条目不存在", "NOT_FOUND")
    patch: dict[str, Any] = {}
    if "content" in ctx.body:
        patch["content"] = _require_str(ctx.body, "content", max_len=16_384)
    if "importance" in ctx.body:
        patch["importance"] = _require_int(ctx.body["importance"], "importance", lo=0, hi=100)
    if "topic" in ctx.body:
        patch["topic"] = _optional_str(ctx.body, "topic", max_len=256) or ""
    if "status" in ctx.body:
        status = _require_str(ctx.body, "status", max_len=64)
        if status not in MEMORY_STATUSES:
            raise RouteError(400, "status 非法", "INVALID_ARGUMENT")
        patch["status"] = status
    ctx.store.update_memory(ctx.uid, item_id, patch)
    return 200, {"item": ctx.store.get_memory(ctx.uid, item_id)}


def delete_memory_item(ctx: Context) -> tuple[int, dict[str, Any]]:
    if not ctx.store.delete_memory(ctx.uid, ctx.params["id"]):
        raise RouteError(404, "记忆条目不存在", "NOT_FOUND")
    return _ok()


def post_memory_confirm(ctx: Context) -> tuple[int, dict[str, Any]]:
    if not ctx.store.update_memory(ctx.uid, ctx.params["id"], {"status": "active"}):
        raise RouteError(404, "记忆条目不存在", "NOT_FOUND")
    return _ok()


def post_memory_reject(ctx: Context) -> tuple[int, dict[str, Any]]:
    if not ctx.store.update_memory(ctx.uid, ctx.params["id"], {"status": "rejected"}):
        raise RouteError(404, "记忆条目不存在", "NOT_FOUND")
    return _ok()


# ── agents ──────────────────────────────────────────────────
def get_agents(ctx: Context) -> tuple[int, dict[str, Any]]:
    return 200, ctx.store.list_agents(ctx.uid)


def post_agents(ctx: Context) -> tuple[int, dict[str, Any]]:
    name = _require_str(ctx.body, "name", max_len=128)
    persona = _optional_str(ctx.body, "persona", max_len=65_536) or ""
    identity = _require_dict(ctx.body.get("identity", {}), "identity")
    binding = _require_dict(ctx.body.get("binding", {}), "binding")
    return 200, ctx.store.insert_agent(ctx.uid, uuid.uuid4().hex, name, persona, identity, binding)


def get_agent(ctx: Context) -> tuple[int, dict[str, Any]]:
    agent = ctx.store.get_agent(ctx.uid, ctx.params["id"])
    if agent is None:
        raise RouteError(404, "伙伴不存在", "NOT_FOUND")
    return 200, agent


def put_agent_identity(ctx: Context) -> tuple[int, dict[str, Any]]:
    agent_id = ctx.params["id"]
    current = ctx.store.get_agent(ctx.uid, agent_id)
    if current is None:
        raise RouteError(404, "伙伴不存在", "NOT_FOUND")
    identity = dict(current["identity"])
    for key in ("avatar", "emoji", "color"):
        if key in ctx.body:
            identity[key] = _optional_str(ctx.body, key, max_len=4096)
    name = current["name"]
    if "name" in ctx.body:
        name = _require_str(ctx.body, "name", max_len=128)
    ctx.store.update_agent(ctx.uid, agent_id, {"identity": identity, "name": name})
    return 200, {"name": name}


def put_agent_persona(ctx: Context) -> tuple[int, dict[str, Any]]:
    agent_id = ctx.params["id"]
    current = ctx.store.get_agent(ctx.uid, agent_id)
    if current is None:
        raise RouteError(404, "伙伴不存在", "NOT_FOUND")
    markdown = _require_str(ctx.body, "markdown", max_len=65_536, allow_empty=True)
    ctx.store.update_agent(ctx.uid, agent_id, {"persona": markdown})
    return 200, {"name": current["name"]}


def put_agent_binding(ctx: Context) -> tuple[int, dict[str, Any]]:
    agent_id = ctx.params["id"]
    if ctx.store.get_agent(ctx.uid, agent_id) is None:
        raise RouteError(404, "伙伴不存在", "NOT_FOUND")
    binding = _require_dict(ctx.body.get("binding"), "binding")
    ctx.store.update_agent(ctx.uid, agent_id, {"binding": binding})
    return _ok()


def delete_agent(ctx: Context) -> tuple[int, dict[str, Any]]:
    if not ctx.store.delete_agent(ctx.uid, ctx.params["id"]):
        raise RouteError(404, "伙伴不存在", "NOT_FOUND")
    return _ok()


# ── plans: gantt / status / times / container ────────────────
def get_plans_gantt(ctx: Context) -> tuple[int, dict[str, Any]]:
    tz = _query_int(ctx, "tz", 0, lo=-840, hi=840)
    offset = _query_int(ctx, "offset", 0, lo=-520, hi=520)
    weeks = _query_int(ctx, "weeks", 4, lo=1, hi=52)
    # 日期窗口完全由 RTC 给出；网关不做日期换算，只按 uid 拼装任务图标题/状态。
    anchor = _rtc_anchor_safe(ctx, RtcCommand.NOW) or _rtc_anchor_safe(ctx) or {}
    plans = [
        {
            "planId": p["planId"], "title": p["title"], "status": p["status"],
            "due": p["due"], "containerId": p["containerId"],
        }
        for p in ctx.deps.db.list_plans(ctx.uid)
    ]
    return 200, {
        "date": _rtc_date(anchor),
        "tz": tz,
        "offset": offset,
        "weeks": weeks,
        "items": (anchor.get("params") or {}).get("items", plans),
        "plans": plans,
        "rtc": {k: anchor.get(k) for k in ("code", "params", "rev", "seq")},
    }


def put_plan_status(ctx: Context) -> tuple[int, dict[str, Any]]:
    plan_id = ctx.params["id"]
    plan = ctx.store.get_plan(ctx.uid, plan_id)
    if plan is None:
        raise RouteError(404, "planId 不存在", "NOT_FOUND")
    status = _require_str(ctx.body, "status", max_len=32)
    if status not in PLAN_STATUSES:
        raise RouteError(400, f"status 需为 {' | '.join(sorted(PLAN_STATUSES))}", "INVALID_ARGUMENT")
    dropped = bool(ctx.body.get("dropped", status == "dropped"))
    drop_reason = _optional_str(ctx.body, "dropReason", max_len=1024)
    meta = dict(plan.get("meta") or {})
    meta["status"] = status
    if dropped:
        meta["dropped"] = True
        if drop_reason:
            meta["dropReason"] = drop_reason
    else:
        meta.pop("dropped", None)
        meta.pop("dropReason", None)

    if status == "done":
        resp = ctx.rtc_call(
            RtcCommand.ACK,
            {"windowId": plan_id, "source": "gateway"},
            idempotency_key=uuid.uuid4().hex,
        )
        meta.update({"ackKey": resp.rev, "rtcCode": resp.code, "rtcRev": resp.rev, "rtcSeq": resp.seq})
    elif status == "dropped":
        resp = ctx.rtc_call(
            RtcCommand.CANCEL,
            {"windowId": plan_id},
            idempotency_key=uuid.uuid4().hex,
        )
        meta.update({"cancelKey": resp.rev, "rtcCode": resp.code, "rtcRev": resp.rev, "rtcSeq": resp.seq})

    ctx.deps.db.upsert_plan(
        ctx.uid,
        plan_id,
        {
            "status": status,
            "done": status == "done",
            "meta": meta,
        },
    )
    return _ok()


def put_plan_times(ctx: Context) -> tuple[int, dict[str, Any]]:
    plan_id = ctx.params["id"]
    plan = ctx.store.get_plan(ctx.uid, plan_id)
    if plan is None:
        raise RouteError(404, "planId 不存在", "NOT_FOUND")
    patch = _require_dict(ctx.body, "body")
    if not patch:
        raise RouteError(400, "时间/提醒更新不能为空", "INVALID_ARGUMENT")
    unknown = set(patch) - _PLAN_TIME_KEYS
    if unknown:
        raise RouteError(400, f"非法时间字段: {', '.join(sorted(unknown))}", "INVALID_ARGUMENT")
    rtc_patch = {k: v for k, v in patch.items() if v is not None}
    if "reminders" in rtc_patch:
        rtc_patch["pre_remind"] = rtc_patch.pop("reminders")
    if "startDate" in rtc_patch and "start" not in rtc_patch:
        rtc_patch["start"] = rtc_patch.pop("startDate")
    if "deadline" not in rtc_patch:
        for alias in ("due", "dueDate"):
            if alias in rtc_patch:
                rtc_patch["deadline"] = rtc_patch.pop(alias)
                break

    # 所有时间/提醒字段只经缝 B 写入 RTC；网关不落任何时间业务状态。
    use_window = any(k not in _RTC_EDIT_KEYS and k not in ("deadline", "startDate", "title", "label", "update") for k in rtc_patch)
    if use_window:
        command = RtcCommand.ADD_WINDOW
        rtc_params = {"window_id": plan_id, "update": True, **rtc_patch}
    else:
        command = RtcCommand.EDIT
        rtc_params = {"planId": plan_id, **rtc_patch}
    key = uuid.uuid4().hex
    resp = ctx.rtc_call(command, rtc_params, idempotency_key=key)

    meta = dict(plan.get("meta") or {})
    meta.update({"timesEditKey": key, "rtcCode": resp.code, "rtcRev": resp.rev, "rtcSeq": resp.seq})
    ctx.deps.db.upsert_plan(ctx.uid, plan_id, {"meta": meta})
    return 200, {"ok": True, "code": resp.code, "rev": resp.rev}


def post_plan_container(ctx: Context) -> tuple[int, dict[str, Any]]:
    plan_id = ctx.params["id"]
    if ctx.store.get_plan(ctx.uid, plan_id) is None:
        raise RouteError(404, "planId 不存在", "NOT_FOUND")
    container_id = ctx.body.get("containerId")
    if container_id is not None:
        container_id = _require_str(ctx.body, "containerId", max_len=128)
        if ctx.store.get_container(ctx.uid, container_id) is None:
            raise RouteError(404, "清单不存在", "NOT_FOUND")
    ctx.deps.db.upsert_plan(ctx.uid, plan_id, {"container_id": container_id})
    return 200, {"ok": True, "planId": plan_id}


def put_container(ctx: Context) -> tuple[int, dict[str, Any]]:
    name = _require_str(ctx.body, "name", max_len=128)
    if not ctx.store.update_container(ctx.uid, ctx.params["id"], name):
        raise RouteError(404, "清单不存在", "NOT_FOUND")
    return _ok()


def delete_container(ctx: Context) -> tuple[int, dict[str, Any]]:
    if not ctx.store.delete_container(ctx.uid, ctx.params["id"]):
        raise RouteError(404, "清单不存在", "NOT_FOUND")
    return _ok()


# ── export/data.json（仅本人数据，永不含密钥/密码哈希） ─────────
def get_export_data(ctx: Context) -> tuple[int, dict[str, Any]]:
    user = ctx.deps.db.get_user_by_uid(ctx.uid)
    if user is None:
        raise RouteError(401, "unauthorized", "UNAUTHORIZED")
    try:
        rtc_view = ctx.require_rtc().overview(ctx.uid).raw
    except RtcContractError as exc:
        raise RouteError(502, render_error(exc.code, locale=ctx.deps.locale), exc.code) from exc
    categories, archived = _panel_categories(ctx)
    return 200, {
        "contractVersion": ctx.deps.rtc.contract_version if ctx.deps.rtc else "1.0",
        "uid": ctx.uid,
        "user": {
            "uid": ctx.uid,
            "username": user["username"],
            "avatar": user["avatar"],
            "emoji": user["emoji"],
            "color": user["color"],
            "tzOffsetMinutes": user["tz_offset_minutes"],
        },
        "ledger": ctx.deps.db.list_ledger(ctx.uid, limit=100_000),
        "plans": ctx.deps.db.list_plans(ctx.uid),
        "containers": ctx.deps.db.list_containers(ctx.uid),
        "conversations": ctx.deps.db.list_conversations(ctx.uid),
        "tasks": ctx.deps.db.list_tasks(ctx.uid),
        "memoryItems": ctx.store.list_memory(ctx.uid, limit=100_000),
        "widgets": ctx.store.list_widgets(ctx.uid),
        "agents": ctx.store.list_agents(ctx.uid),
        "models": [_model_view(r) for r in ctx.store.list_models(ctx.uid)],
        "activeModelId": ctx.store.get_active_model(ctx.uid),
        "notifications": ctx.store.list_notifications(ctx.uid),
        "panels": {"categories": categories, "archived": archived},
        "rtc": rtc_view,
    }


# ── 导出端点（仅本人数据）──────────────────────────────────────────────────────────────
# export/data.md：2026-09-30「数据导出」SDD（mydocs/specs/2026-09-30_10-50_数据导出.md）
#   的 Python 网关移植；与该 SDD 的差异已登记在 SDD「Python 网关移植差异登记」小节。
# memory/export：不在该 SDD 范围内，沿用 /api/export/data.json 的 memoryItems 字段口径。
# 流式读取 + 合理上限：导出不做 100k 账本 / 超长 EventLog 全量列表加载，保持输出语义不变。
EXPORT_LEDGER_LIMIT = 100_000
EXPORT_EVENT_LIMIT = 100_000
_WEEKDAY = ("一", "二", "三", "四", "五", "六", "日")
_SCOPE_UNIT = {"day": "每天", "week": "每周", "month": "每月", "year": "每年"}
_SCOPE_BARE = {"day": "今日", "week": "本周", "month": "本月", "year": "今年"}


def _local_parts(ts: int, tz: int) -> tuple[str, str, str]:
    """ts(ms) + tz(分钟) → (YYYY-MM-DD, 周X, HH:MM)；仅渲染导出文本，不参与任何业务判定。"""
    dt = datetime.fromtimestamp(ts / 1000, timezone(timedelta(minutes=tz)))
    return dt.strftime("%Y-%m-%d"), f"周{_WEEKDAY[dt.weekday()]}", dt.strftime("%H:%M")


def _scope_desc(plan: Mapping[str, Any]) -> str:
    """计划的周期描述（与历史 D13 习惯口径一致：带配额 = 习惯，day 按次/周月年按天）。"""
    scope = str(plan.get("scope") or "day")
    times = plan.get("timesPerPeriod")
    if times is not None and scope in _SCOPE_UNIT:
        return f"{_SCOPE_UNIT[scope]} {times} {'次' if scope == 'day' else '天'}"
    if scope == "ndays":
        return f"最近 {plan.get('ndays') or 1} 天"
    if scope == "deadline":
        return f"截止 {plan.get('due') or '?'}"
    return _SCOPE_BARE.get(scope, scope)


def _render_ledger_line(kind: str, ts: int, payload: Mapping[str, Any], plan_title: Mapping[str, Any]) -> str | None:
    """账本行 → 时间线文本；非生活记录行（plan_update 等）返回 None 不进人读版。"""
    if kind == "plan":
        return f"建计划：{payload.get('title')}（{_scope_desc(payload)}）"
    if kind == "checkin":
        plan_id = str(payload.get("planId") or "")
        mark = "✓" if payload.get("done") else "✗"
        return f"打卡 {mark} {plan_title.get(plan_id, plan_id)}"
    if kind == "event":
        text = str(payload.get("category") or "")
        value = payload.get("value")
        if value is not None:
            text += f" {value}{payload.get('unit') or ''}"
        note = payload.get("note")
        if note:
            text += f"｜{note}"
        return text
    return None


def get_export_data_md(ctx: Context) -> Download:
    """GET /api/export/data.md → Markdown 时间线（active 口径：按日分组的生活记录 + 对话文本轮次）。"""
    user = ctx.deps.db.get_user_by_uid(ctx.uid)
    if user is None:
        raise RouteError(401, "unauthorized", "UNAUTHORIZED")
    tz = int(user["tz_offset_minutes"] or 0)
    exported_at = now_ms()
    # 打卡行引用的计划可能已被修订——标题从全部历史 plan 行取（只作显示）；
    # 配额/截止等周期细节 ledger payload 不带，从现库 plan 行补齐（只作显示）
    plan_title: dict[str, str] = {}
    for r in ctx.deps.db.iter_ledger(ctx.uid, limit=EXPORT_LEDGER_LIMIT):
        if r["kind"] == "plan":
            plan_title[str(r["payload"].get("planId") or "")] = str(r["payload"].get("title") or "")
    plan_now = {p["planId"]: p for p in ctx.deps.db.list_plans(ctx.uid)}

    by_day: dict[str, list[tuple[int, str]]] = {}
    for r in ctx.deps.db.iter_ledger(ctx.uid, limit=EXPORT_LEDGER_LIMIT):
        if r["voided"]:
            continue
        payload = r["payload"]
        if r["kind"] == "plan":
            current = plan_now.get(str(payload.get("planId") or ""), {})
            payload = {
                **payload,
                "timesPerPeriod": (current.get("meta") or {}).get("timesPerPeriod"),
                "ndays": (current.get("meta") or {}).get("ndays"),
                "due": current.get("due"),
            }
        line = _render_ledger_line(r["kind"], r["ts"], payload, plan_title)
        if line is not None:
            by_day.setdefault(_local_parts(r["ts"], tz)[0], []).append((r["ts"], line))

    lines: list[str] = []
    ymd, _, hhmm = _local_parts(exported_at, tz)
    hours = tz / 60
    tz_label = f"UTC{'+' if tz >= 0 else ''}{int(hours) if hours == int(hours) else hours}"
    lines.append("# OpenPrism 数据导出")
    lines.append("")
    lines.append(
        f"导出时间：{ymd} {hhmm}（{tz_label}）。生活记录按日分组（当前真相，已作废记录与修订旧版本不在此版，"
        "JSON 全量备份含全部历史）；对话收录你与助手的发言文本。"
    )
    lines.append("")
    if by_day:
        lines.append("## 生活记录")
        lines.append("")
        for day in sorted(by_day):
            weekday = _WEEKDAY[datetime.strptime(day, "%Y-%m-%d").weekday()]
            lines.append(f"### {day} 周{weekday}")
            for ts, line in sorted(by_day[day]):
                lines.append(f"- {_local_parts(ts, tz)[2]} {line}")
            lines.append("")

    conversations = sorted(ctx.deps.db.list_conversations(ctx.uid), key=lambda c: c["createdTs"])
    if conversations:
        lines.append("## 对话记录")
        lines.append("")
        log_dir = Path(ctx.deps.config.data_dir) / "conversations"
        for c in conversations:
            created = _local_parts(c["createdTs"], tz)
            lines.append(f"### {c['title'] or '（未命名会话）'}（创建于 {created[0]} {created[2]}）")
            lines.append("")
            messages: list[tuple[int, Mapping[str, Any]]] = []
            for event in stream_events(log_path_for(log_dir, c["id"]), limit=EXPORT_EVENT_LIMIT):
                if event["type"] != "message.add":
                    continue
                message = event["payload"].get("message") or {}
                if message.get("role") in ("user", "assistant"):
                    messages.append((int(event.get("ts") or 0), message))
            if not messages:
                lines.append("（无消息记录）")
                lines.append("")
                continue
            for ts, message in messages:
                role = "用户" if message["role"] == "user" else "助手"
                text = str(message.get("content") or "")
                lines.append(f"**{role}** · {_local_parts(ts, tz)[2] if ts else ''}")
                lines.append(text if text else "（无文本内容）")
                lines.append("")
    if not by_day and not conversations:
        lines.append("（还没有可导出的记录）")
        lines.append("")
    date_tag = datetime.fromtimestamp(exported_at / 1000, timezone.utc).strftime("%Y%m%d")
    return Download(200, "text/markdown; charset=utf-8", f"openprism-export-{date_tag}.md", "\n".join(lines))


def get_memory_export(ctx: Context) -> Download:
    """GET /api/memory/export → 长期记忆条目 JSON 附件（字段与 /api/export/data.json 的 memoryItems 同口径）。"""
    user = ctx.deps.db.get_user_by_uid(ctx.uid)
    if user is None:
        raise RouteError(401, "unauthorized", "UNAUTHORIZED")
    body = {
        "exportedAt": datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z"),
        "items": ctx.store.list_memory(ctx.uid, limit=20_000),
    }
    text = json.dumps(body, ensure_ascii=False, indent=2)
    return Download(200, "application/json; charset=utf-8", "openprism-memory.json", text)


# ── 时区事实（S6/S7/S8，Rules_Todo_Cron#184）：缝 A 只读缝 B 的 now 权威事实 ──
def get_tzinfo(ctx: Context) -> tuple[int, dict[str, Any]]:
    """GET /api/tzinfo → {timezone, tzdbVersion, calibrated, tzConfirmed, utcOffset}。

    - timezone / calibrated 来自缝 B `now` 权威响应（RTC install.py 落盘 + NTP 校准态）；
    - tzdbVersion 来自缝 B 契约信封（RtcResponse.tzdb_version）；
    - 缝 B 不可达或旧版响应缺 `clock.calibrated` 时字段为 null —— 只降级不伪造，
      校准标志的契约推进由 RTC 仓（缝 B）负责，网关侧仅透传预留。
    """
    user = ctx.deps.db.get_user_by_uid(ctx.uid)
    if user is None:
        raise RouteError(401, "unauthorized", "UNAUTHORIZED")
    timezone: str | None = user["timezone"] or None
    calibrated: bool | None = None
    utc_offset: str | None = None
    tzdb_version: str | None = None
    resp = None
    try:
        resp = ctx.require_rtc().call_for_uid(ctx.uid, RtcCommand.NOW)
    except RouteError:
        resp = None  # 缝 B 不可达：退回档案侧事实，字段留空标注
    except RtcContractError as exc:
        if exc.code == "RTC_UNREACHABLE":
            resp = None  # 缝 B 不可达：降级答档案侧事实，不 502 打死引导弹层
        else:
            raise RouteError(502, render_error(exc.code, locale=ctx.deps.locale), exc.code) from exc
    if resp is not None:
        tzdb_version = resp.tzdb_version
        # 缝 B 的 --json 类命令把核的 JSON 读数统一包在 params.data（rtc_http.py 信封），
        # 网关不能在顶层直取；顶层兜底仅为兼容早期 mock 形状，真相以 data 为准。
        data = resp.params.get("data")
        view = data if isinstance(data, Mapping) else resp.params
        tz_info = view.get("timezone")
        if isinstance(tz_info, dict) and tz_info.get("name"):
            timezone = str(tz_info["name"])
            if tz_info.get("utcOffset"):
                utc_offset = str(tz_info["utcOffset"])
        clock = view.get("clock")
        if isinstance(clock, dict) and isinstance(clock.get("calibrated"), bool):
            calibrated = clock["calibrated"]
    return 200, {
        "timezone": timezone,
        "tzdbVersion": tzdb_version,
        "calibrated": calibrated,
        "tzConfirmed": bool(user["tz_confirmed"]),
        "utcOffset": utc_offset,
    }


def post_tz_confirm(ctx: Context) -> tuple[int, dict[str, Any]]:
    """POST /api/tzinfo/confirm：用户在引导弹层里确认（或修改后确认）时区。

    body 可选 timezone：给了就校验并写入档案（IANA 名，拒绝偏移写法）；然后置 tz_confirmed=1。
    """
    patch: dict[str, Any] = {"tz_confirmed": 1}
    raw_tz = ctx.body.get("timezone")
    if raw_tz is not None:
        try:
            patch["timezone"] = validate_timezone(_require_str(ctx.body, "timezone", max_len=128))
        except AuthError as exc:
            raise RouteError(exc.status, exc.message, exc.code) from exc
    row = ctx.deps.db.update_user_profile(ctx.uid, patch)
    if row is None:
        raise RouteError(401, "unauthorized", "UNAUTHORIZED")
    return _ok(
        timezone=row["timezone"],
        tzConfirmed=bool(row["tz_confirmed"]),
    )


# ── ICS 导出对账（S10，Rules_Todo_Cron#184）：对账事实只读缝 B，网关不自行对账 ──
ICS_STATUS_CACHE_TTL = 5.0  # 秒：设置页反复读取对账状态时复用最近一次成功的 status 探测


def _ics_status_reachable(ctx: Context) -> bool:
    """短缓存探测缝 B 是否在线；只缓存成功结果，失败不缓存以便恢复后即时反映。

    缓存挂在 RtcClient 实例（生产为 app.rtc 单例）上，天然按缝 B 实例隔离，
    避免跨测试/跨网关实例互相污染。
    """
    now = monotonic()
    try:
        rtc = ctx.require_rtc()
    except RouteError as exc:
        if exc.status >= 500:
            return False  # 缝 B 未配置：降级为不可用，不 502 打死设置页
        raise
    cached = getattr(rtc, "_ics_status_probe", None)
    if isinstance(cached, tuple) and len(cached) == 2 and cached[1] is True and now - cached[0] < ICS_STATUS_CACHE_TTL:
        return True
    try:
        rtc.call_for_uid(ctx.uid, RtcCommand.STATUS)
    except RouteError as exc:
        if exc.status >= 500:
            return False  # 缝 B 不可达：降级为不可用，不 502 打死设置页
        raise  # 4xx 属缝 B 明确拒绝，原样透传
    except RtcContractError as exc:
        if exc.code == "RTC_UNREACHABLE":
            return False
        raise RouteError(502, render_error(exc.code, locale=ctx.deps.locale), exc.code) from exc
    setattr(rtc, "_ics_status_probe", (now, True))
    return True


def get_ics_reconcile(ctx: Context) -> tuple[int, dict[str, Any]]:
    """GET /api/rtc/ics-reconcile → ICS 导出一致性（S10）对账事实（预留透传）。

    RTC 侧真相：``export`` 写出前先 ``diff_shadow_vs_ics`` 逐条对账，漂移即拒绝导出
    （exit 3，stderr 逐条列漂移）；``rebuild-ics`` 可从影子账本幂等重建收口。这两个
    能力目前只在 RTC 原生 CLI 暴露，缝 B 命令表（rtc_http.py ``COMMANDS``）尚未收录
    —— 网关只依赖缝 B 契约，不得 import RTC 模块或直读 RTC 工作区文件，因此本端点
    只能如实透传「暂不可用」：

    - ``reason="rtc_unreachable"``：缝 B 不可达（探测用 status 只读命令，短缓存 5s）；
    - ``reason="seam_b_no_reconcile_command"``：缝 B 在线但未提供对账查询命令（当前
      常态；待 RTC 仓补 ``ics-status`` / ``rebuild-ics`` 缝 B 命令后接入真实数据，
      并把 ``canReconcile`` 置 true，前端「重新对账」入口随之激活）。

    只降级不伪造：对账时间 / 漂移清单 / 快照状态一律 null，前端按未知展示。
    """
    reachable = _ics_status_reachable(ctx)
    return 200, {
        "available": False,
        "reason": "rtc_unreachable" if not reachable else "seam_b_no_reconcile_command",
        "lastReconciledAt": None,
        "drift": None,
        "snapshotOk": None,
        "canReconcile": False,
    }
