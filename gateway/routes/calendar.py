"""日历导出（#286）：GET /api/export/calendar.jsc 与 GET /api/export/calendar.ics。

数据边界：
- 只经缝 B 结构化读（RTC ``list --json``）取事件，不直读 ``rtc.db``、不 import RTC 模块；
- 一用户一 workspace（ctx.uid），导出只含本人数据；
- 网关不判定时间：日期锚点取 RTC ``now``，周期展开由 RTC ``list`` 完成。

RTC 缝 B 尚无导出命令（Rules_Todo_Cron#422 未落地），当前按年调用 ``list`` 收拢
事件定义：同一 uid 取扫描区间内最早的 occurrence 作为定义（recurring 保留 rrule），
再分别渲染 RFC 8984（JSCalendar）与 RFC 5545（ICS）。待 RTC export 命令落地后只需
替换 ``_fetch_calendar``，渲染层不变。
"""

from __future__ import annotations

import json
import re
from datetime import datetime, timedelta, timezone
from typing import Any, Mapping
from zoneinfo import ZoneInfo

from ..rtc_client import RtcCommand
from .handlers import Context, Download, RouteError

# RTC list 必须给区间（date / year / from+to），且无「全部事件」导出命令；
# 全量导出按年扫描：1970 为时间戳下界，再向后看 10 年覆盖预排的未来事件。
_SCAN_START_YEAR = 1970
_SCAN_FUTURE_YEARS = 10

_FREQ_MAP = {
    "SECONDLY": "secondly",
    "MINUTELY": "minutely",
    "HOURLY": "hourly",
    "DAILY": "daily",
    "WEEKLY": "weekly",
    "MONTHLY": "monthly",
    "YEARLY": "yearly",
}
_STATUS_TO_JSC = {
    "scheduled": "confirmed",
    "ringing": "confirmed",
    "done": "confirmed",
    "missed": "confirmed",
    "cancelled": "cancelled",
}
_STATUS_TO_ICS = {
    "scheduled": "CONFIRMED",
    "ringing": "CONFIRMED",
    "done": "CONFIRMED",
    "missed": "CONFIRMED",
    "cancelled": "CANCELLED",
}


def _utc(dt: datetime) -> datetime:
    if dt.tzinfo is None:
        return dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc)


def _utc_iso(dt: datetime) -> str:
    return _utc(dt).strftime("%Y-%m-%dT%H:%M:%SZ")


def _utc_stamp(dt: datetime) -> str:
    return _utc(dt).strftime("%Y%m%dT%H%M%SZ")


def _parse_dt(value: Any) -> datetime | None:
    try:
        return datetime.fromisoformat(str(value))
    except (TypeError, ValueError):
        return None


def _parse_compact_utc(value: Any) -> datetime | None:
    """解析 iCal 紧凑 UTC 时间（YYYYMMDDTHHMMSSZ）或 ISO 时间。"""
    if not isinstance(value, str) or not value.strip():
        return None
    text = value.strip()
    try:
        return datetime.strptime(text, "%Y%m%dT%H%M%SZ").replace(tzinfo=timezone.utc)
    except ValueError:
        dt = _parse_dt(text)
        return _utc(dt) if dt is not None else None


def _zone(tzid: Any) -> ZoneInfo | None:
    if not isinstance(tzid, str) or not tzid:
        return None
    try:
        return ZoneInfo(tzid)
    except Exception:  # noqa: BLE001 - 非法/未知时区按无 IANA 时区处理（退 UTC 形式）
        return None


def _now_facts(ctx: Context) -> tuple[str, str | None, str]:
    """经缝 B ``now`` 取 RTC 权威日期、用户时区（IANA 名）与当前时刻。"""
    resp = ctx.rtc_call(RtcCommand.NOW)
    data = resp.params.get("data")
    view: Mapping[str, Any] = data if isinstance(data, Mapping) else resp.params
    date = str(view.get("date") or resp.params.get("date") or "")
    user_tz: str | None = None
    tz_obj = view.get("timezone")
    if isinstance(tz_obj, Mapping):
        name = tz_obj.get("name")
        if isinstance(name, str) and _zone(name) is not None:
            user_tz = name
    now_raw = view.get("now")
    now_dt = _parse_dt(now_raw) if isinstance(now_raw, str) else None
    stamp = _utc_iso(now_dt) if now_dt is not None else datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    return date, user_tz, stamp


def _scan_years(today: str) -> range:
    year_text = today[:4]
    if not (len(year_text) == 4 and year_text.isdigit()):
        raise RouteError(502, "RTC 返回的日期不可用", "INVALID_RTC_RESPONSE")
    return range(_SCAN_START_YEAR, int(year_text) + _SCAN_FUTURE_YEARS + 1)


def _fetch_calendar(ctx: Context) -> tuple[list[dict[str, Any]], str, str | None, str]:
    """按年调 RTC ``list --json``，把 occurrence 收拢成事件定义列表（按 uid 去重取最早）。"""
    today, user_tz, stamp = _now_facts(ctx)
    by_uid: dict[str, dict[str, Any]] = {}
    for year in _scan_years(today):
        resp = ctx.rtc_call(RtcCommand.LIST, {"year": str(year), "json": True})
        data = resp.params.get("data")
        items = data.get("items") if isinstance(data, Mapping) else None
        if not isinstance(items, list):
            continue
        for item in items:
            if not isinstance(item, Mapping) or item.get("source") != "event":
                continue
            uid = str(item.get("uid") or "")
            if not uid or uid in by_uid:
                continue
            by_uid[uid] = dict(item)
    events = sorted(by_uid.values(), key=lambda ev: (str(ev.get("start") or ""), str(ev.get("uid") or "")))
    return events, today, user_tz, stamp


def _iso_duration(delta: timedelta) -> str:
    seconds = int(delta.total_seconds())
    if seconds <= 0:
        return ""
    days, rem = divmod(seconds, 86400)
    hours, rem = divmod(rem, 3600)
    minutes, secs = divmod(rem, 60)
    date_part = f"{days}D" if days else ""
    time_part = ""
    if hours:
        time_part += f"{hours}H"
    if minutes:
        time_part += f"{minutes}M"
    if secs:
        time_part += f"{secs}S"
    return "P" + date_part + (f"T{time_part}" if time_part else "")


def _rrule_parts(rrule: str) -> dict[str, str]:
    parts: dict[str, str] = {}
    for segment in rrule.split(";"):
        if "=" in segment:
            key, value = segment.split("=", 1)
            parts[key.strip().upper()] = value.strip()
    return parts


def _jsc_until(raw: str) -> str | None:
    match = re.fullmatch(r"(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z?)", raw)
    if match:
        year, month, day, hour, minute, second, zulu = match.groups()
        return f"{year}-{month}-{day}T{hour}:{minute}:{second}{'Z' if zulu else ''}"
    dt = _parse_dt(raw)
    if dt is None:
        return None
    if dt.tzinfo is not None:
        return _utc_iso(dt)
    return dt.strftime("%Y-%m-%dT%H:%M:%S")


def _jsc_rrule(rrule: str) -> dict[str, Any] | None:
    parts = _rrule_parts(rrule)
    frequency = _FREQ_MAP.get(parts.get("FREQ", "").upper())
    if frequency is None:
        return None
    rule: dict[str, Any] = {"@type": "RecurrenceRule", "frequency": frequency}
    if parts.get("INTERVAL", "").isdigit():
        interval = int(parts["INTERVAL"])
        if interval > 1:
            rule["interval"] = interval
    if parts.get("COUNT", "").isdigit():
        rule["count"] = int(parts["COUNT"])
    if parts.get("UNTIL"):
        until = _jsc_until(parts["UNTIL"])
        if until:
            rule["until"] = until
    by_day = [code.lower() for code in parts.get("BYDAY", "").split(",") if code.strip()]
    if by_day:
        rule["byDay"] = by_day
    for source, target in (("BYMONTHDAY", "byMonthDay"), ("BYMONTH", "byMonth")):
        if parts.get(source):
            numbers = [int(x) for x in parts[source].split(",") if re.fullmatch(r"-?\d+", x.strip())]
            if numbers:
                rule[target] = numbers
    return rule


def _alerts(policy: Any) -> list[dict[str, Any]]:
    if not isinstance(policy, Mapping):
        return []
    pre = policy.get("preRemind")
    if isinstance(pre, Mapping):
        minutes = pre.get("minutesBefore")
        if isinstance(minutes, int) and not isinstance(minutes, bool) and minutes > 0:
            return [{"action": "display", "trigger": f"-PT{minutes}M", "relatedTo": "start"}]
    return []


def _event_fields(item: Mapping[str, Any]) -> dict[str, Any] | None:
    start = _parse_dt(item.get("start"))
    if start is None:
        return None
    end = _parse_dt(item.get("end")) if item.get("end") is not None else start
    if end is None:
        end = start
    if start.tzinfo is None:
        start = start.replace(tzinfo=timezone.utc)
    if end.tzinfo is None:
        end = end.replace(tzinfo=timezone.utc)
    return {
        "uid": str(item.get("uid") or ""),
        "title": str(item.get("summary") or item.get("title") or item.get("uid") or ""),
        "start": start,
        "end": end,
        "tzid": item.get("tzid") if isinstance(item.get("tzid"), str) else None,
        "rrule": item.get("rrule") if isinstance(item.get("rrule"), str) and item.get("rrule") else None,
        "kind": str(item.get("kind") or "once"),
        "owner": str(item.get("owner") or "self"),
        "status": str(item.get("status") or "scheduled"),
        "deadline": item.get("deadline") if isinstance(item.get("deadline"), str) and item.get("deadline") else None,
        "aliases": [str(a) for a in item.get("aliases") or [] if isinstance(a, str)],
        "categories": [str(c) for c in item.get("categories") or [] if isinstance(c, str)],
        "reminderPolicy": item.get("reminderPolicy") if isinstance(item.get("reminderPolicy"), Mapping) else None,
        "rev": item.get("rev"),
        "dtstamp": _parse_compact_utc(item.get("dtstamp")),
    }


def _jsc_event(fields: Mapping[str, Any], user_tz: str | None) -> dict[str, Any]:
    tzid = _zone(fields["tzid"]) and fields["tzid"] or (_zone(user_tz) and user_tz)
    event: dict[str, Any] = {
        "@type": "Event",
        "uid": fields["uid"],
        "title": fields["title"] or fields["uid"],
    }
    if tzid:
        local = fields["start"].astimezone(ZoneInfo(str(tzid))).replace(tzinfo=None)
        event["start"] = local.strftime("%Y-%m-%dT%H:%M:%S")
        event["timeZone"] = str(tzid)
    else:
        event["start"] = _utc_iso(fields["start"])
    duration = _iso_duration(fields["end"] - fields["start"])
    if duration:
        event["duration"] = duration
    if fields["rrule"]:
        rule = _jsc_rrule(fields["rrule"])
        if rule:
            event["recurrenceRules"] = [rule]
        event["x-rtc:rrule"] = fields["rrule"]
    event["status"] = _STATUS_TO_JSC.get(fields["status"], "confirmed")
    alerts = _alerts(fields["reminderPolicy"])
    if alerts:
        event["alerts"] = alerts
    event["x-rtc:kind"] = fields["kind"]
    event["x-rtc:owner"] = fields["owner"]
    event["x-rtc:status"] = fields["status"]
    if fields["deadline"]:
        event["x-rtc:deadline"] = fields["deadline"]
    if fields["reminderPolicy"] is not None:
        event["x-rtc:reminderPolicy"] = dict(fields["reminderPolicy"])
    if fields["aliases"]:
        event["x-rtc:aliases"] = fields["aliases"]
    if fields["rev"] not in (None, ""):
        event["x-rtc:rev"] = fields["rev"]
    if fields["dtstamp"] is not None:
        event["updated"] = _utc_iso(fields["dtstamp"])
    return event


def render_jscalendar(
    items: list[Mapping[str, Any]], *, user_tz: str | None = None, stamp: str = ""
) -> str:
    """渲染 RFC 8984：顶层 Group（@type=Group）+ entries 为 Event 数组。"""
    entries: list[dict[str, Any]] = []
    for item in items:
        fields = _event_fields(item)
        if fields is not None and fields["uid"]:
            entries.append(_jsc_event(fields, user_tz))
    group: dict[str, Any] = {
        "@type": "Group",
        "uid": "openprism-calendar-export",
        "title": "OpenPrism Calendar",
        "entries": entries,
    }
    if stamp:
        group["created"] = stamp
        group["updated"] = stamp
    return json.dumps(group, ensure_ascii=False, indent=2) + "\n"


def _escape_text(value: str) -> str:
    text = value.replace("\\", "\\\\").replace("\r\n", "\n").replace("\r", "\n")
    return text.replace("\n", "\\n").replace(";", "\\;").replace(",", "\\,")


def _clean_value(value: Any) -> str:
    return re.sub(r"[\r\n\u0000-\u0008\u000b\u000c\u000e-\u001f]+", " ", str(value)).strip()


def _fold(line: str) -> str:
    """RFC 5545 §3.1：按 UTF-8 字节折行，每行不超过 75 octets，续行以一个空格开头。"""
    if len(line.encode("utf-8")) <= 75:
        return line
    chunks: list[str] = []
    current = ""
    limit = 75
    for char in line:
        if len(current.encode("utf-8")) + len(char.encode("utf-8")) > limit:
            chunks.append(current)
            current = char
            limit = 74  # 续行行首空格占 1 octet
        else:
            current += char
    chunks.append(current)
    return "\r\n ".join(chunks)


def _ics_event(fields: Mapping[str, Any], stamp: str) -> list[str]:
    dtstamp = _utc_stamp(fields["dtstamp"]) if fields["dtstamp"] is not None else stamp
    lines = [
        "BEGIN:VEVENT",
        f"UID:{_clean_value(fields['uid'])}",
        f"DTSTAMP:{dtstamp}",
        f"DTSTART:{_utc_stamp(fields['start'])}",
        f"DTEND:{_utc_stamp(fields['end'])}",
        f"SUMMARY:{_escape_text(fields['title'] or fields['uid'])}",
    ]
    if fields["rrule"]:
        lines.append(f"RRULE:{_clean_value(fields['rrule'])}")
    if fields["kind"] != "recurring":
        lines.append(f"STATUS:{_STATUS_TO_ICS.get(fields['status'], 'CONFIRMED')}")
    lines.append(f"X-RTC-STATUS:{_clean_value(fields['status'])}")
    if fields["categories"]:
        lines.append("CATEGORIES:" + ",".join(_escape_text(c) for c in fields["categories"]))
    lines.append(f"X-RTC-KIND:{_clean_value(fields['kind'])}")
    lines.append(f"X-RTC-OWNER:{_clean_value(fields['owner'])}")
    if fields["deadline"]:
        lines.append(f"X-RTC-DEADLINE:{_clean_value(fields['deadline'])}")
    if fields["reminderPolicy"] is not None:
        lines.append(
            "X-RTC-REMINDERPOLICY:" + _clean_value(json.dumps(fields["reminderPolicy"], ensure_ascii=False))
        )
    if fields["aliases"]:
        lines.append("X-RTC-ALIASES:" + ",".join(_escape_text(a) for a in fields["aliases"]))
    if fields["rev"] not in (None, ""):
        lines.append(f"X-RTC-REV:{_clean_value(fields['rev'])}")
    if fields["tzid"]:
        lines.append(f"X-RTC-TZID:{_clean_value(fields['tzid'])}")
    lines.append("END:VEVENT")
    return lines


def render_ics(items: list[Mapping[str, Any]], *, user_tz: str | None = None, stamp: str = "") -> str:
    """渲染 RFC 5545 VCALENDAR（CRLF、75 octets 折行、TEXT 转义、UTC 绝对时刻）。"""
    stamp = stamp or datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    lines = [
        "BEGIN:VCALENDAR",
        "VERSION:2.0",
        "PRODID:-//OpenPrism//Calendar Export//ZH",
        "CALSCALE:GREGORIAN",
    ]
    if user_tz:
        lines.append(f"X-WR-TIMEZONE:{_clean_value(user_tz)}")
    for item in items:
        fields = _event_fields(item)
        if fields is not None and fields["uid"]:
            lines.extend(_ics_event(fields, stamp))
    lines.append("END:VCALENDAR")
    return "\r\n".join(_fold(line) for line in lines) + "\r\n"


def _export_calendar(ctx: Context, fmt: str) -> Download:
    user = ctx.deps.db.get_user_by_uid(ctx.uid)
    if user is None:
        raise RouteError(401, "unauthorized", "UNAUTHORIZED")
    items, today, user_tz, stamp = _fetch_calendar(ctx)
    date_tag = today.replace("-", "")
    if len(date_tag) != 8 or not date_tag.isdigit():
        raise RouteError(502, "RTC 返回的日期不可用", "INVALID_RTC_RESPONSE")
    if fmt == "jsc":
        text = render_jscalendar(items, user_tz=user_tz, stamp=stamp)
        return Download(200, "application/jscalendar+json; charset=utf-8", f"openprism-calendar-{date_tag}.jsc", text)
    text = render_ics(items, user_tz=user_tz, stamp=stamp.replace("-", "").replace(":", ""))
    return Download(200, "text/calendar; charset=utf-8", f"openprism-calendar-{date_tag}.ics", text)


def get_calendar_jsc(ctx: Context) -> Download:
    """GET /api/export/calendar.jsc → RFC 8984 JSCalendar 附件。"""
    return _export_calendar(ctx, "jsc")


def get_calendar_ics(ctx: Context) -> Download:
    """GET /api/export/calendar.ics → RFC 5545 ICS 附件。"""
    return _export_calendar(ctx, "ics")
