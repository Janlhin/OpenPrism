"""日历导出（#286）测试：/api/export/calendar.jsc 与 /api/export/calendar.ics。

覆盖路由注册、未登录 401、空日历合法输出、跨 uid 隔离、JSC 必填字段与
时区表达、ICS CRLF/折行/文本转义、事件去重与窗口行过滤。
"""

from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path
from typing import Any

from gateway.config import GatewayConfig
from gateway.db import GatewayDB
from gateway.routes import dispatch, match_route
from gateway.routes.calendar import render_ics, render_jscalendar
from gateway.routes.handlers import Download
from gateway.rtc_client import RtcClient
from gateway.tests.helpers import MockRtcServer

UID1 = "user_cal_a"
UID2 = "user_cal_b"
UID_EMPTY = "user_cal_empty"


def _envelope(code: str, params: dict[str, Any]) -> dict[str, Any]:
    return {"contractVersion": "1.0", "tzdbVersion": "2026b", "code": code, "params": params, "rev": 1, "seq": 1}


def _now_params() -> dict[str, Any]:
    return {
        "data": {
            "now": "2027-01-02T09:30:00+08:00",
            "date": "2027-01-02",
            "timezone": {"name": "Asia/Shanghai", "kind": "iana", "utcOffset": "+08:00"},
            "clock": {"calibrated": True},
        }
    }


def _event(**overrides: Any) -> dict[str, Any]:
    item: dict[str, Any] = {
        "uid": "evt-1@rtc-kit",
        "kind": "once",
        "start": "2027-01-02T07:00:00+00:00",
        "end": "2027-01-02T08:00:00+00:00",
        "rrule": None,
        "owner": "self",
        "deadline": "2027-01-02T12:00:00+08:00",
        "status": "scheduled",
        "reminderPolicy": {"preRemind": {"minutesBefore": 15}},
        "aliases": ["报表"],
        "summary": "交,报;表\\告\n二行",
        "categories": ["工作"],
        "tzid": None,
        "dtstamp": "20270101T222429Z",
        "rev": 3,
        "source": "event",
        "ocid": "ocid-1",
    }
    item.update(overrides)
    return item


class CalendarExportBase(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.data = Path(self.tmp.name) / "data"
        self.data.mkdir(parents=True)
        self.config = GatewayConfig(host="127.0.0.1", port=0, data_dir=self.data)
        self.db = GatewayDB(self.config.db_path)
        for uid in (UID1, UID2, UID_EMPTY):
            self.db.insert_user(uid, uid, "salt", "hash", 1700000000000)
        self.events_by_uid: dict[str, list[dict[str, Any]]] = {
            UID1: [
                _event(),
                _event(
                    uid="evt-weekly@rtc-kit",
                    kind="recurring",
                    start="2027-01-04T10:00:00+08:00",
                    end="2027-01-04T11:00:00+08:00",
                    summary="周会",
                    tzid="Asia/Shanghai",
                    rrule="FREQ=WEEKLY;BYDAY=MO;UNTIL=20271231T235959Z;INTERVAL=1",
                    status="cancelled",
                    deadline=None,
                    reminderPolicy={"preRemind": None},
                    aliases=[],
                    categories=[],
                    dtstamp="20270101T222514Z",
                    rev="r2",
                ),
                # 同一 uid 的后续 occurrence：应被去重忽略
                _event(
                    uid="evt-weekly@rtc-kit",
                    kind="recurring",
                    start="2027-01-11T10:00:00+08:00",
                    end="2027-01-11T11:00:00+08:00",
                    summary="周会",
                    tzid="Asia/Shanghai",
                    rrule="FREQ=WEEKLY;BYDAY=MO",
                ),
                # 旧窗口行：应跳过
                _event(uid="win-1", source="window", summary="窗口行", kind="window"),
                # 开始时间非法：应跳过
                _event(uid="evt-bad", start="not-a-time"),
            ],
            UID2: [_event(uid="evt-other@rtc-kit", summary="别人的事件")],
            UID_EMPTY: [],
        }
        self.mock = MockRtcServer(self._handle)
        self.mock.__enter__()
        self.rtc = RtcClient(self.mock.url, data_dir=self.data)
        self.deps = {"db": self.db, "rtc": self.rtc, "config": self.config, "secret": "unit-test-secret"}

    def tearDown(self) -> None:
        self.mock.__exit__(None, None, None)
        self.tmp.cleanup()

    def _handle(self, body: dict[str, Any]) -> tuple[int, dict[str, Any]]:
        command = body.get("command")
        workspace = str(body.get("workspace") or "")
        uid = Path(workspace).name
        if command == "now":
            return 200, _envelope("NOW_OK", _now_params())
        if command == "list":
            params = body.get("params") or {}
            year = str(params.get("year") or "")
            items = self.events_by_uid.get(uid, []) if year == "2027" else []
            return 200, _envelope(
                "LIST_OK",
                {"data": {"count": {"events": len(items), "windows": 0}, "items": items}},
            )
        return 400, {"isError": True, "code": "UNKNOWN_COMMAND", "message": f"unknown {command}"}

    def export(self, path: str, uid: str | None = UID1):
        return dispatch("GET", path, {}, {}, uid, self.deps)


class CalendarRouteTest(CalendarExportBase):
    def test_routes_registered(self) -> None:
        jsc = match_route("GET", "/api/export/calendar.jsc")
        ics = match_route("GET", "/api/export/calendar.ics")
        assert jsc is not None and ics is not None
        self.assertEqual(jsc[0].name, "export.calendarJsc")
        self.assertEqual(ics[0].name, "export.calendarIcs")

    def test_unauthenticated(self) -> None:
        for path in ("/api/export/calendar.jsc", "/api/export/calendar.ics"):
            result = self.export(path, uid=None)
            self.assertIsInstance(result, tuple)
            self.assertEqual(result[0], 401)
            self.assertEqual(result[1]["code"], "UNAUTHORIZED")
            ghost = self.export(path, uid="ghost_uid")
            self.assertIsInstance(ghost, tuple)
            self.assertEqual(ghost[0], 401)

    def test_headers_and_filename_from_rtc_date(self) -> None:
        jsc = self.export("/api/export/calendar.jsc")
        assert isinstance(jsc, Download)
        self.assertEqual(jsc.status, 200)
        self.assertTrue(jsc.content_type.startswith("application/jscalendar+json"))
        self.assertEqual(jsc.filename, "openprism-calendar-20270102.jsc")
        ics = self.export("/api/export/calendar.ics")
        assert isinstance(ics, Download)
        self.assertEqual(ics.status, 200)
        self.assertTrue(ics.content_type.startswith("text/calendar"))
        self.assertEqual(ics.filename, "openprism-calendar-20270102.ics")

    def test_empty_calendar_is_valid_200(self) -> None:
        jsc = self.export("/api/export/calendar.jsc", uid=UID_EMPTY)
        assert isinstance(jsc, Download)
        self.assertEqual(jsc.status, 200)
        data = json.loads(jsc.text)
        self.assertEqual(data["@type"], "Group")
        self.assertEqual(data["entries"], [])
        ics = self.export("/api/export/calendar.ics", uid=UID_EMPTY)
        assert isinstance(ics, Download)
        self.assertEqual(ics.status, 200)
        self.assertTrue(ics.text.startswith("BEGIN:VCALENDAR\r\n"))
        self.assertTrue(ics.text.endswith("END:VCALENDAR\r\n"))
        self.assertNotIn("BEGIN:VEVENT", ics.text)

    def test_jsc_entries_fields_and_dedupe(self) -> None:
        result = self.export("/api/export/calendar.jsc")
        assert isinstance(result, Download)
        data = json.loads(result.text)
        self.assertEqual(data["@type"], "Group")
        self.assertEqual(data["entries"][0]["@type"], "Event")
        uids = [e["uid"] for e in data["entries"]]
        self.assertEqual(uids, ["evt-1@rtc-kit", "evt-weekly@rtc-kit"])

        once = data["entries"][0]
        self.assertEqual(once["start"], "2027-01-02T15:00:00")
        self.assertEqual(once["timeZone"], "Asia/Shanghai")  # tzid 缺省回落到 RTC now 的用户时区
        self.assertEqual(once["duration"], "PT1H")
        self.assertEqual(once["status"], "confirmed")
        self.assertEqual(once["alerts"], [{"action": "display", "trigger": "-PT15M", "relatedTo": "start"}])
        self.assertEqual(once["x-rtc:kind"], "once")
        self.assertEqual(once["x-rtc:owner"], "self")
        self.assertEqual(once["x-rtc:deadline"], "2027-01-02T12:00:00+08:00")
        self.assertEqual(once["x-rtc:aliases"], ["报表"])
        self.assertEqual(once["x-rtc:rev"], 3)
        self.assertEqual(once["updated"], "2027-01-01T22:24:29Z")
        self.assertEqual(once["title"], "交,报;表\\告\n二行")

        weekly = data["entries"][1]
        self.assertEqual(weekly["start"], "2027-01-04T10:00:00")
        self.assertEqual(weekly["timeZone"], "Asia/Shanghai")
        self.assertEqual(weekly["status"], "cancelled")
        self.assertEqual(
            weekly["recurrenceRules"],
            [
                {
                    "@type": "RecurrenceRule",
                    "frequency": "weekly",
                    "until": "2027-12-31T23:59:59Z",
                    "byDay": ["mo"],
                }
            ],
        )
        self.assertEqual(weekly["x-rtc:rrule"], "FREQ=WEEKLY;BYDAY=MO;UNTIL=20271231T235959Z;INTERVAL=1")

    def test_cross_uid_isolation(self) -> None:
        result = self.export("/api/export/calendar.jsc", uid=UID2)
        assert isinstance(result, Download)
        data = json.loads(result.text)
        uids = [e["uid"] for e in data["entries"]]
        self.assertEqual(uids, ["evt-other@rtc-kit"])
        workspaces = {str(r["body"].get("workspace")) for r in self.mock.requests}
        self.assertEqual(workspaces, {str(self.data / "rtc" / UID2)})

    def test_scan_uses_seam_b_list_by_year(self) -> None:
        self.export("/api/export/calendar.jsc")
        list_reqs = [r["body"] for r in self.mock.requests if r["body"].get("command") == "list"]
        self.assertEqual([r["params"]["year"] for r in list_reqs], [str(y) for y in range(1970, 2038)])
        for body in list_reqs:
            self.assertEqual(body["params"].get("json"), True)

    def test_ics_crlf_folding_escape_and_utc_times(self) -> None:
        result = self.export("/api/export/calendar.ics")
        assert isinstance(result, Download)
        text = result.text
        self.assertEqual(text.count("\n"), text.count("\r\n"))  # 无裸 LF
        for line in text.split("\r\n"):
            self.assertLessEqual(len(line.encode("utf-8")), 75)
        unfolded = text.replace("\r\n ", "")
        self.assertIn("DTSTART:20270102T070000Z", unfolded)
        self.assertIn("DTEND:20270102T080000Z", unfolded)
        self.assertIn("SUMMARY:交\\,报\\;表\\\\告\\n二行", unfolded)
        self.assertIn("CATEGORIES:工作", unfolded)
        self.assertIn("STATUS:CONFIRMED", unfolded)
        self.assertIn("X-RTC-DEADLINE:2027-01-02T12:00:00+08:00", unfolded)
        self.assertIn("X-RTC-ALIASES:报表", unfolded)
        self.assertIn("X-RTC-TZID:Asia/Shanghai", unfolded)
        self.assertIn("RRULE:FREQ=WEEKLY;BYDAY=MO;UNTIL=20271231T235959Z;INTERVAL=1", unfolded)
        self.assertIn("X-WR-TIMEZONE:Asia/Shanghai", unfolded)
        self.assertNotIn("窗口行", unfolded)
        self.assertNotIn("别人的事件", unfolded)
        # 周期事件按 RTC 口径不写 STATUS（摘要用 X-RTC-STATUS），非周期事件写 STATUS
        events = [block for block in text.split("BEGIN:VEVENT\r\n")[1:]]
        self.assertEqual(len(events), 2)
        self.assertIn("STATUS:CONFIRMED", events[0])
        self.assertNotIn("STATUS:", events[1].replace("X-RTC-STATUS:", ""))
        self.assertIn("X-RTC-STATUS:cancelled", events[1].replace("\r\n ", ""))


class CalendarRenderUnitTest(unittest.TestCase):
    def test_long_utf8_title_folds_under_75_octets(self) -> None:
        title = "很长的日程标题" * 6
        ics = render_ics([_event(uid="u-long", summary=title)])
        for line in ics.split("\r\n"):
            self.assertLessEqual(len(line.encode("utf-8")), 75)
        self.assertIn("\r\n ", ics)
        unfolded = ics.replace("\r\n ", "")
        self.assertIn("SUMMARY:" + title, unfolded)

    def test_utc_fallback_without_any_tz(self) -> None:
        jsc = json.loads(render_jscalendar([_event(uid="u-utc", start="2027-01-02T07:00:00+00:00")]))
        event = jsc["entries"][0]
        self.assertEqual(event["start"], "2027-01-02T07:00:00Z")
        self.assertNotIn("timeZone", event)
        self.assertEqual(event["duration"], "PT1H")


if __name__ == "__main__":
    unittest.main()
