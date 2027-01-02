"""触发器校验与 nextDue 计算：旧 tasks-memory 契约的 Python 侧轻量 cron。

教训落实（OpenPrism 缺陷审查）：
- #131 nextDue 严格大于 fromTs：cron 游标整分钟后 +60s，绝不返回早于锚点的候选；
- #120 cron 周字段 0 与 7 等价，且在通配/范围/步长/列表中统一归一，0-6、*/2 均正确匹配周日；
- #126 monthly/yearly 月末截断（1 月 31 日 → 2 月 28 日 → 3 月 31 日），绝不向后溢出到下月；
- #136 tzOffsetMinutes 必须为有限数值且在 -720..840，enabled 必须布尔，创建时按真实 tz
  试算一次 nextDue 拒绝非法触发器（非法输入在写入前以 400 拒绝，绝不进入调度器）。

时区语义：触发器的本地时刻按「UTC + tzOffsetMinutes」的固定偏移换算（与旧契约一致）；
日期权威仍属 RTC（缝 B），本模块只做触发器自身的调度数学，不读时钟——now 全部显式传入。
"""

from __future__ import annotations

import math
from datetime import date, datetime, timedelta, timezone
from typing import Any

TZ_MIN = -720
TZ_MAX = 840
CATCHUP_WINDOW_MS = 24 * 60 * 60 * 1000  # 错过不足 24h 补跑，更久跳过留痕

TRIGGER_KINDS = frozenset({"once", "daily", "weekly", "monthly", "yearly", "interval", "cron"})
INTERVAL_UNITS = frozenset({"minute", "hour", "day", "week", "month", "year"})
_TIMED_UNITS = frozenset({"day", "week", "month", "year"})
_UNIT_MS = {"minute": 60_000, "hour": 3_600_000}

WEEKDAYS = "一二三四五六日"


class TriggerError(ValueError):
    """触发器非法（契约错误），路由层转 400。"""


# ── 时区换算（固定偏移，与旧 tasks-memory 一致） ────────────────
def validate_tz_offset(value: Any) -> int:
    """#136：tzOffsetMinutes 必须为有限数值且在 -720..840，非法即拒。"""
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise TriggerError("tzOffsetMinutes 需为数字")
    if not math.isfinite(float(value)):
        raise TriggerError("tzOffsetMinutes 必须是有限数值")
    minutes = int(value)
    if minutes != value:
        raise TriggerError("tzOffsetMinutes 需为整数分钟")
    if not TZ_MIN <= minutes <= TZ_MAX:
        raise TriggerError(f"tzOffsetMinutes 需在 {TZ_MIN}..{TZ_MAX}")
    return minutes


def _local(ts_ms: int, tz_minutes: int) -> datetime:
    return datetime.fromtimestamp(ts_ms / 1000, tz=timezone(timedelta(minutes=tz_minutes)))


def _ts(dt: datetime) -> int:
    return int(dt.timestamp() * 1000)


def _last_day_of_month(year: int, month: int) -> int:
    # #126：月末截断共用辅助（与旧 interval 分支同语义）
    return (datetime(year, month % 12 + 1, 1, tzinfo=timezone.utc) - timedelta(days=1)).day if month < 12 else 31


def _parse_hhmm(value: Any, field: str = "time") -> tuple[int, int]:
    if not isinstance(value, str):
        raise TriggerError(f"{field} 需为 HH:MM 字符串")
    parts = value.split(":")
    if len(parts) < 2 or not all(p.isdigit() for p in parts[:2]):
        raise TriggerError(f"{field} 需为 HH:MM 格式")
    hour, minute = int(parts[0]), int(parts[1])
    if not (0 <= hour <= 23 and 0 <= minute <= 59):
        raise TriggerError(f"{field} 时刻越界（0..23 : 0..59）")
    return hour, minute


# ── cron 五段解析（#120 周字段归一） ────────────────────────────
def _parse_field(raw: str, lo: int, hi: int, name: str) -> frozenset[int]:
    """解析单段 cron；返回取值集合。步长基于完整值域（*/2 从 lo 起步）。"""
    values: set[int] = set()
    for part in raw.split(","):
        part = part.strip()
        if not part:
            raise TriggerError(f"cron {name} 段存在空项")
        step = 1
        body = part
        if "/" in part:
            body, step_raw = part.split("/", 1)
            if not step_raw.isdigit() or int(step_raw) < 1:
                raise TriggerError(f"cron {name} 步长非法: {part!r}")
            step = int(step_raw)
        if body == "*":
            start, end = lo, hi
        elif "-" in body:
            a, b = body.split("-", 1)
            if not (a.isdigit() and b.isdigit()):
                raise TriggerError(f"cron {name} 范围非法: {part!r}")
            start, end = int(a), int(b)
        else:
            if not body.isdigit():
                raise TriggerError(f"cron {name} 值非法: {part!r}")
            start = end = int(body)
        # 周字段 0 与 7 等价（#120）：先按原始值域生成，再统一归一（通配/范围/步长/列表全兼容）
        if name == "dow":
            if not (0 <= start <= 7 and 0 <= end <= 7):
                raise TriggerError(f"cron dow 值域为 0..7: {part!r}")
        elif not (lo <= start <= hi and lo <= end <= hi):
            raise TriggerError(f"cron {name} 值越界: {part!r}")
        if end < start:
            raise TriggerError(f"cron {name} 范围反序: {part!r}")
        values.update(range(start, end + 1, step))
    if name == "dow":
        values = {7 if v == 0 else v for v in values}
    return frozenset(values)


def parse_cron(expr: str) -> dict[str, frozenset[int]]:
    fields = expr.split()
    if len(fields) != 5:
        raise TriggerError("cron 需为 5 段表达式（分 时 日 月 周）")
    minute = _parse_field(fields[0], 0, 59, "minute")
    hour = _parse_field(fields[1], 0, 23, "hour")
    dom = _parse_field(fields[2], 1, 31, "dom")
    month = _parse_field(fields[3], 1, 12, "month")
    dow = _parse_field(fields[4], 0, 7, "dow")
    if not minute or not hour:
        raise TriggerError("cron 分/时段不能为空")
    return {"minute": minute, "hour": hour, "dom": dom, "month": month, "dow": dow}


def _cron_day_ok(fields: dict[str, frozenset[int]], day: date) -> bool:
    """判断某个本地日期是否满足 cron 月/日/周字段（标准 cron：日与周都受限时取或）。"""
    if day.month not in fields["month"]:
        return False
    dom_restricted = fields["dom"] != frozenset(range(1, 32))
    dow_restricted = fields["dow"] != frozenset(range(1, 8))
    dom_ok = day.day in fields["dom"]
    dow_ok = day.isoweekday() in fields["dow"]
    if dom_restricted and dow_restricted:
        return dom_ok or dow_ok
    return dom_ok and dow_ok


def _cron_matches(fields: dict[str, frozenset[int]], local: datetime) -> bool:
    return _cron_day_ok(fields, local.date()) and local.minute in fields["minute"] and local.hour in fields["hour"]


# ── 触发器校验（#136：非法输入绝不进入调度器） ─────────────────
def validate_trigger(trigger: Any) -> dict[str, Any]:
    if not isinstance(trigger, dict):
        raise TriggerError("trigger 必须是 JSON 对象")
    kind = trigger.get("kind")
    if kind not in TRIGGER_KINDS:
        raise TriggerError(f"trigger.kind 需为 {' | '.join(sorted(TRIGGER_KINDS))}")
    out: dict[str, Any] = {"kind": kind}
    if kind == "once":
        at = trigger.get("at")
        if isinstance(at, bool) or not isinstance(at, (int, float)) or not math.isfinite(float(at)):
            raise TriggerError("once.at 需为毫秒时间戳")
        out["at"] = int(at)
    elif kind in ("daily", "weekly", "monthly", "yearly"):
        hour, minute = _parse_hhmm(trigger.get("time"))
        out["time"] = f"{hour:02d}:{minute:02d}"
        if kind == "weekly":
            days = trigger.get("days")
            if not isinstance(days, list) or not days:
                raise TriggerError("weekly.days 需为非空数组")
            norm: list[int] = []
            for d in days:
                if isinstance(d, bool) or not isinstance(d, int) or not 0 <= d <= 7:
                    raise TriggerError("weekly.days 需为 0..7（0 与 7 均为周日）")
                norm.append(7 if d == 0 else d)
            out["days"] = sorted(set(norm))
        elif kind == "monthly":
            day = trigger.get("day")
            if isinstance(day, bool) or not isinstance(day, int) or not 1 <= day <= 31:
                raise TriggerError("monthly.day 需为 1..31")
            out["day"] = day
        elif kind == "yearly":
            month = trigger.get("month")
            day = trigger.get("day")
            if isinstance(month, bool) or not isinstance(month, int) or not 1 <= month <= 12:
                raise TriggerError("yearly.month 需为 1..12")
            if isinstance(day, bool) or not isinstance(day, int) or not 1 <= day <= 31:
                raise TriggerError("yearly.day 需为 1..31")
            out["month"], out["day"] = month, min(day, _last_day_of_month(2001, month))
    elif kind == "interval":
        every = trigger.get("every")
        if isinstance(every, bool) or not isinstance(every, (int, float)) or not math.isfinite(float(every)) or int(every) < 1:
            raise TriggerError("interval.every 需为 >=1 的数值")
        out["every"] = int(every)
        unit = trigger.get("unit")
        if unit not in INTERVAL_UNITS:
            raise TriggerError(f"interval.unit 需为 {' | '.join(sorted(INTERVAL_UNITS))}")
        out["unit"] = unit
        start = trigger.get("startTs")
        if isinstance(start, bool) or not isinstance(start, (int, float)) or not math.isfinite(float(start)):
            raise TriggerError("interval.startTs 需为毫秒时间戳")
        out["startTs"] = int(start)
        if "endTs" in trigger and trigger["endTs"] is not None:
            end = trigger["endTs"]
            if isinstance(end, bool) or not isinstance(end, (int, float)) or not math.isfinite(float(end)):
                raise TriggerError("interval.endTs 需为毫秒时间戳")
            if int(end) < out["startTs"]:
                raise TriggerError("interval.endTs 早于 startTs")
            out["endTs"] = int(end)
        if unit in _TIMED_UNITS and "time" in trigger and trigger["time"] is not None:
            hour, minute = _parse_hhmm(trigger.get("time"))
            out["time"] = f"{hour:02d}:{minute:02d}"
    elif kind == "cron":
        expr = trigger.get("expr")
        if not isinstance(expr, str):
            raise TriggerError("cron.expr 需为字符串")
        out["expr"] = expr
        fields = parse_cron(expr)
        # #330：创建时拒绝不可满足表达式（如 2 月 31 日），覆盖 4 年含闰年
        probe = date(2024, 1, 1)
        for _ in range(1461):
            if _cron_day_ok(fields, probe):
                break
            probe += timedelta(days=1)
        else:
            raise TriggerError("cron 表达式无可行触发日期")
    return out


# ── nextDue：严格大于 fromTs 的下一次触发时刻 ───────────────────
def next_due(trigger: dict[str, Any], from_ts: int, tz_minutes: int, *, now: int | None = None) -> int | None:
    """返回下一次触发时刻（毫秒），严格 > fromTs；已过期（once/interval 结束）返回 None。

    validate_trigger 失败的触发器不应调用本函数（调用方负责先校验）。
    """
    kind = trigger["kind"]
    if kind == "once":
        at = trigger["at"]
        return at if at > from_ts else None

    if kind == "cron":
        fields = parse_cron(trigger["expr"])
        # #131：游标取整到分钟再 +60s，保证候选严格晚于 fromTs
        cursor = (int(from_ts) // 60_000) * 60_000 + 60_000
        limit = cursor + 366 * 24 * 60 * 60_000
        # #330：按可行日期与合法时/分集合直接组合，不再逐分钟扫 366 天
        tz = timezone(timedelta(minutes=tz_minutes))
        day = _local(cursor, tz_minutes).date()
        end_day = _local(limit, tz_minutes).date()
        hours = sorted(fields["hour"])
        minutes = sorted(fields["minute"])
        while day <= end_day:
            if _cron_day_ok(fields, day):
                for hour in hours:
                    for minute in minutes:
                        cand = _ts(datetime(day.year, day.month, day.day, hour, minute, tzinfo=tz))
                        if cursor <= cand <= limit:
                            return cand
            day += timedelta(days=1)
        return None

    if kind in ("daily", "weekly", "monthly", "yearly"):
        hour, minute = _parse_hhmm(trigger["time"])
        anchor = _local(max(from_ts, 0), tz_minutes)
        month_cursor = (anchor.year, anchor.month)
        for _ in range(60):  # 月步进上限（weekly/daily 在首月即命中）
            year, month = month_cursor
            if kind == "yearly" and month != trigger["month"]:
                month_cursor = (year + (1 if month >= trigger["month"] else 0), trigger["month"])
                continue
            if kind in ("monthly", "yearly"):
                day = min(trigger["day"], _last_day_of_month(year, month))  # #126 月末截断
            else:
                day = anchor.day if (year, month) == (anchor.year, anchor.month) else 1
            if day > _last_day_of_month(year, month):
                month_cursor = (year + (month == 12), month % 12 + 1)
                continue
            base = datetime(year, month, day, hour, minute, tzinfo=timezone(timedelta(minutes=tz_minutes)))
            candidates: list[datetime] = []
            if kind == "daily":
                c = base if base > anchor else base + timedelta(days=1)
                candidates = [c]
            elif kind == "weekly":
                wanted = {7 if d == 0 else d for d in trigger["days"]}  # 0 与 7 等价（#120）
                probe = base
                if probe <= anchor:
                    probe += timedelta(days=1)
                for _ in range(8):
                    if probe.isoweekday() in wanted and probe > anchor:
                        candidates = [probe]
                        break
                    probe += timedelta(days=1)
            else:  # monthly / yearly
                if base > anchor:
                    candidates = [base]
            for cand in candidates:
                if kind == "yearly" and trigger["day"] > _last_day_of_month(cand.year, cand.month):
                    cand = cand.replace(day=_last_day_of_month(cand.year, cand.month))  # #126 闰年 2/29 → 2/28
                if cand > anchor:
                    return _ts(cand)
            month_cursor = (year + (month == 12), month % 12 + 1)
        return None

    # interval
    every: int = trigger["every"]
    unit: str = trigger["unit"]
    start_ts: int = trigger["startTs"]
    end_ts: int | None = trigger.get("endTs")
    if unit in _UNIT_MS:
        step = every * _UNIT_MS[unit]
        first = start_ts if start_ts > from_ts else from_ts + step - ((from_ts - start_ts) % step)
        if first <= from_ts:
            first += step
        if end_ts is not None and first > end_ts:
            return None
        return int(first)
    # 天及以上：锚本地时刻（time 缺省 00:00），从 startTs 与 from_ts 较晚者的本地日起算
    hour, minute = _parse_hhmm(trigger["time"], "time") if "time" in trigger else (0, 0)
    step_days = every * (7 if unit == "week" else 1)
    anchor_ts = max(from_ts, start_ts)
    local = _local(anchor_ts, tz_minutes)
    if unit in ("month", "year"):
        step_months = every * (12 if unit == "year" else 1)
        month_index = local.year * 12 + (local.month - 1)
        for _ in range(1200):
            total = month_index + step_months
            year, month = divmod(total, 12)
            month += 1
            day = min(local.day, _last_day_of_month(year, month))  # #126 月末截断
            cand = datetime(year, month, day, hour, minute, tzinfo=timezone(timedelta(minutes=tz_minutes)))
            cand_ts = _ts(cand)
            if cand_ts > from_ts and cand_ts >= start_ts:
                if end_ts is not None and cand_ts > end_ts:
                    return None
                return cand_ts
            month_index = total
        return None
    probe = local
    if "time" in trigger and probe.hour * 60 + probe.minute >= hour * 60 + minute:
        probe += timedelta(days=1)  # 今天的时刻已过（含等于）：从明天起找
    for _ in range(3660):
        cand = probe.replace(hour=hour, minute=minute, second=0, microsecond=0)
        cand_ts = _ts(cand)
        if cand_ts > from_ts and cand_ts >= start_ts:
            if end_ts is not None and cand_ts > end_ts:
                return None
            return cand_ts
        probe += timedelta(days=step_days)
    return None


def weekday_label(day: int) -> str:
    """调试/展示用：1..7 → 周一..周日。"""
    return WEEKDAYS[day - 1] if 1 <= day <= 7 else "?"
