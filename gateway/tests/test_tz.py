"""时区事实端点测试（S6/S7/S8，Rules_Todo_Cron#184）：/api/tzinfo 与 /api/tzinfo/confirm。

不依赖 app.py 接线，走 registry.dispatch；缝 B 用 MockRtcServer 的自定义 handler 模拟
`now` 命令的权威响应（timezone/tzdata/clock.calibrated）。
"""

from __future__ import annotations

import hashlib
import tempfile
import unittest
from pathlib import Path
from typing import Any

from gateway.auth import AuthError, update_profile
from gateway.config import GatewayConfig
from gateway.db import GatewayDB
from gateway.routes import dispatch
from gateway.rtc_client import RtcClient
from gateway.tests.helpers import MockRtcServer

UID = "user_tz"


def _now_handler(payload_params: dict[str, Any], tzdb: str = "2026b"):
    def handler(body: dict[str, Any]) -> tuple[int, dict[str, Any]]:
        if body.get("command") == "now":
            return 200, {
                "contractVersion": "1.0",
                "tzdbVersion": tzdb,
                "code": "NOW",
                "params": payload_params,
                "rev": 1,
                "seq": 1,
            }
        return 200, {
            "contractVersion": "1.0",
            "tzdbVersion": tzdb,
            "code": "STATUS",
            "params": {"date": "2026-12-31"},
            "rev": 1,
            "seq": 1,
        }

    return handler


NOW_PAYLOAD: dict[str, Any] = {
    "date": "2026-12-31",
    "timezone": {"name": "Asia/Shanghai", "kind": "iana", "utcOffset": "+08:00"},
    "tzdata": "2026b",
    "clock": {"source": "ntp", "calibrated": True},
}

# 真实缝 B 形状：--json 类命令把核的 JSON 读数包在 params.data（rtc_http.py 统一信封）
NOW_PARAMS_FULL: dict[str, Any] = {"events": [], "data": NOW_PAYLOAD}


class TzInfoBaseTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.data = Path(self.tmp.name) / "data"
        self.data.mkdir(parents=True)
        self.config = GatewayConfig(host="127.0.0.1", port=0, data_dir=self.data)
        self.db = GatewayDB(self.config.db_path)
        self.db.insert_user(UID, "carol", "salt", "hash", 1700000000000)
        self.deps = {"db": self.db, "rtc": None, "config": self.config, "secret": "unit-test-secret"}

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def attach_rtc(self, params: dict[str, Any] | None = NOW_PARAMS_FULL, tzdb: str = "2026b") -> MockRtcServer:
        mock = MockRtcServer(_now_handler(params, tzdb))
        mock.__enter__()
        self.addCleanup(mock.__exit__, None, None, None)
        self.deps["rtc"] = RtcClient(mock.url, data_dir=self.data)
        return mock

    def call(self, method: str, path: str, body: dict[str, Any] | None = None, *, uid: str | None = UID):
        return dispatch(method, path, {}, body or {}, uid, self.deps)


class GetTzInfoTest(TzInfoBaseTest):
    def test_full_seam_b_response(self) -> None:
        """缝 B now 带 timezone/clock.calibrated 时全部透传（S7 tzdbVersion 来自契约信封）。"""
        self.attach_rtc()
        status, body = self.call("GET", "/api/tzinfo")
        self.assertEqual(status, 200)
        self.assertEqual(body["timezone"], "Asia/Shanghai")
        self.assertEqual(body["tzdbVersion"], "2026b")
        self.assertIs(body["calibrated"], True)
        self.assertIs(body["tzConfirmed"], False)
        self.assertEqual(body["utcOffset"], "+08:00")

    def test_missing_calibrated_flag_is_null_not_false(self) -> None:
        """旧版缝 B 响应缺 clock.calibrated：calibrated=null（透传预留，不伪造校准态）。"""
        self.attach_rtc(
            params={
                "events": [],
                "data": {"date": "2026-12-31", "timezone": {"name": "Asia/Shanghai"}},
            }
        )
        status, body = self.call("GET", "/api/tzinfo")
        self.assertEqual(status, 200)
        self.assertIsNone(body["calibrated"])
        self.assertEqual(body["tzdbVersion"], "2026b")

    def test_legacy_flat_params_still_accepted(self) -> None:
        """兜底：顶层平铺的 timezone/clock（早期 mock 形状）也能读到，真相以 data 为准。"""
        self.attach_rtc(
            params={
                "date": "2026-12-31",
                "timezone": {"name": "Asia/Shanghai", "utcOffset": "+08:00"},
                "clock": {"source": "ntp", "calibrated": False},
            }
        )
        status, body = self.call("GET", "/api/tzinfo")
        self.assertEqual(status, 200)
        self.assertEqual(body["timezone"], "Asia/Shanghai")
        self.assertIs(body["calibrated"], False)

    def test_non_mapping_data_falls_back_to_flat_params(self) -> None:
        """params.data 存在但非 Mapping（None/list/字符串）时兜底读顶层平铺字段。"""
        flat = {
            "timezone": {"name": "Europe/London", "utcOffset": "+00:00"},
            "clock": {"source": "ntp", "calibrated": True},
        }
        for bad_data in (None, ["unexpected"], "not-a-mapping"):
            with self.subTest(data=bad_data):
                self.attach_rtc(params={"events": [], "data": bad_data, **flat})
                status, body = self.call("GET", "/api/tzinfo")
                self.assertEqual(status, 200)
                self.assertEqual(body["timezone"], "Europe/London")
                self.assertEqual(body["utcOffset"], "+00:00")
                self.assertIs(body["calibrated"], True)

    def test_data_wins_over_conflicting_top_level(self) -> None:
        """真相以 params.data 为准：data 与顶层字段冲突时不得被顶层覆盖。"""
        self.attach_rtc(
            params={
                "events": [],
                "data": {
                    "timezone": {"name": "Asia/Tokyo", "utcOffset": "+09:00"},
                    "clock": {"source": "ntp", "calibrated": True},
                },
                "timezone": {"name": "UTC", "utcOffset": "+00:00"},
                "clock": {"source": "manual", "calibrated": False},
            }
        )
        status, body = self.call("GET", "/api/tzinfo")
        self.assertEqual(status, 200)
        self.assertEqual(body["timezone"], "Asia/Tokyo")
        self.assertEqual(body["utcOffset"], "+09:00")
        self.assertIs(body["calibrated"], True)

    def test_seam_b_unreachable_falls_back_to_profile(self) -> None:
        """缝 B 不可达：退回档案侧时区，calibrated/tzdbVersion=null，不 502 打死引导弹层。"""
        self.db.update_user_profile(UID, {"timezone": "Asia/Shanghai"})
        self.deps["rtc"] = RtcClient("http://127.0.0.1:1", data_dir=self.data)  # 不可达端口
        status, body = self.call("GET", "/api/tzinfo")
        self.assertEqual(status, 200)
        self.assertEqual(body["timezone"], "Asia/Shanghai")
        self.assertIsNone(body["calibrated"])
        self.assertIsNone(body["tzdbVersion"])

    def test_unauthenticated(self) -> None:
        status, body = self.call("GET", "/api/tzinfo", uid=None)
        self.assertEqual(status, 401)


class TzConfirmTest(TzInfoBaseTest):
    def test_confirm_without_timezone(self) -> None:
        self.attach_rtc()
        status, body = self.call("POST", "/api/tzinfo/confirm")
        self.assertEqual(status, 200)
        self.assertIs(body["tzConfirmed"], True)

    def test_confirm_with_timezone_persists(self) -> None:
        self.attach_rtc()
        status, body = self.call("POST", "/api/tzinfo/confirm", {"timezone": "Asia/Shanghai"})
        self.assertEqual(status, 200)
        self.assertEqual(body["timezone"], "Asia/Shanghai")
        me = self.db.get_user_by_uid(UID)
        assert me is not None
        self.assertEqual(me["timezone"], "Asia/Shanghai")
        self.assertEqual(me["tz_confirmed"], 1)

    def test_confirm_rejects_offset_style_timezone(self) -> None:
        """S6 验收：拒绝 +08:00 这类偏移写法静默引导。"""
        self.attach_rtc()
        status, body = self.call("POST", "/api/tzinfo/confirm", {"timezone": "+08:00"})
        self.assertEqual(status, 400)
        self.assertEqual(body["code"], "INVALID_TZ")


class ProfileTimezoneTest(TzInfoBaseTest):
    def test_profile_accepts_iana_timezone(self) -> None:
        me = update_profile(self.db, UID, {"timezone": "Asia/Shanghai"})
        self.assertEqual(me["timezone"], "Asia/Shanghai")
        self.assertIn("tzConfirmed", me)

    def test_profile_rejects_offset_and_garbage(self) -> None:
        for bad in ("+08:00", "0800", "../../etc/passwd", "Not A Zone!", ""):
            with self.assertRaises(AuthError):
                update_profile(self.db, UID, {"timezone": bad})

    def test_profile_tz_confirmed_bool(self) -> None:
        me = update_profile(self.db, UID, {"tzConfirmed": True})
        self.assertIs(me["tzConfirmed"], True)
        me = update_profile(self.db, UID, {"tzConfirmed": False})
        self.assertIs(me["tzConfirmed"], False)
        with self.assertRaises(AuthError):
            update_profile(self.db, UID, {"tzConfirmed": "yes"})


if __name__ == "__main__":
    unittest.main()
