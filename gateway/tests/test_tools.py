"""受控工具面测试：schema、读写分离、禁 --now / 裸 CLI / 裸 ISO、写幂等键。"""

from __future__ import annotations

import tempfile
import unittest
from pathlib import Path

from gateway import i18n
from gateway.rtc_client import RtcClient
from gateway.tools import READ_TOOLS, TOOL_SCHEMAS, WRITE_TOOLS, ToolRegistry, validate_args
from gateway.tests.helpers import MockRtcServer


class ControlledToolsTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.data = Path(self.tmp.name) / "data"

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def test_tool_inventory(self) -> None:
        self.assertEqual(
            set(TOOL_SCHEMAS),
            {"rtc_status", "rtc_schedule", "rtc_history", "rtc_preview", "rtc_ack", "rtc_postpone", "rtc_cancel", "rtc_create"},
        )
        self.assertEqual(READ_TOOLS & WRITE_TOOLS, set())
        for name in WRITE_TOOLS:
            self.assertTrue(TOOL_SCHEMAS[name]["requiresIdempotencyKey"])
            self.assertFalse(TOOL_SCHEMAS[name]["readOnly"])
        for name in READ_TOOLS:
            self.assertTrue(TOOL_SCHEMAS[name]["readOnly"])

    def test_forbidden_params_and_raw_iso(self) -> None:
        for bad in ({"--now": "2026-12-31"}, {"now": 123}, {"cli": "rtc.py"}, {"db_path": "rtc.db"}, {"workspace": "/tmp"}):
            with self.subTest(bad=bad):
                with self.assertRaises(Exception) as ctx:
                    validate_args("rtc_create", {"title": "x", **bad})
                self.assertEqual(ctx.exception.code, "FORBIDDEN_PARAM")
        with self.assertRaises(Exception) as ctx:
            validate_args("rtc_create", {"title": "交报表", "when": "2026-12-31T15:00:00+08:00"})
        self.assertEqual(ctx.exception.code, "RAW_ISO_NOT_ALLOWED")

    def test_read_preview_and_write_dispatch(self) -> None:
        with MockRtcServer() as mock:
            tools = ToolRegistry(RtcClient(mock.url, data_dir=self.data))
            self.assertEqual(len(tools.schemas()), 8)

            status = tools.call("rtc_status", {"scope": "today"}, uid="u1")
            self.assertTrue(status["ok"])
            self.assertEqual(status["message"], i18n.render("STATUS", status["params"], locale="zh"))
            self.assertNotIn("idempotencyKey", status)
            self.assertIsNone(mock.last_body["idempotencyKey"])
            self.assertEqual(mock.last_body["client"], "model")
            self.assertNotIn("actorId", mock.last_body)

            preview = tools.call("rtc_preview", {"title": "交报表", "when": "明天下午三点"}, uid="u1")
            self.assertTrue(preview["ok"])
            self.assertEqual(mock.last_body["command"], "due")
            self.assertTrue(mock.last_body["params"]["dry_run"])
            self.assertIsNone(mock.last_body["idempotencyKey"])

            created = tools.call("rtc_create", {"title": "交报表", "when": "明天下午三点"}, uid="u1", locale="en", idempotency_key="fixed-key")
            self.assertTrue(created["ok"])
            self.assertEqual(mock.last_body["command"], "create")
            self.assertEqual(mock.last_body["idempotencyKey"], "fixed-key")
            self.assertEqual(created["idempotencyKey"], "fixed-key")
            self.assertEqual(created["message"], 'Created "交报表"')

            win = tools.call("rtc_create", {"title": "交报表", "window": {"start": "09:00"}}, uid="u1")
            self.assertTrue(win["ok"])
            self.assertEqual(mock.last_body["command"], "add-window")
            self.assertTrue(win["idempotencyKey"])
            # add-window 必须带核要求的 UUIDv4@rtc-kit 身份
            self.assertRegex(mock.last_body["params"]["window"]["id"],
                             r"^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}@rtc-kit$")

            ack = tools.call("rtc_ack", {"windowId": "w1"}, uid="u1")
            self.assertTrue(ack["ok"])
            self.assertEqual(mock.last_body["command"], "ack")
            self.assertEqual(ack["code"], "ACKED")

            tools.call("rtc_status", {}, uid="u1", client="gui", actor_id="u1")
            self.assertEqual(mock.last_body["client"], "gui")
            self.assertEqual(mock.last_body["actorId"], "u1")

    def test_errors_rendered_via_i18n(self) -> None:
        with MockRtcServer(lambda _b: (400, {"isError": True, "code": "TIME_AMBIGUOUS", "message": "RAW PROSE"})) as mock:
            tools = ToolRegistry(RtcClient(mock.url, data_dir=self.data))
            res = tools.call("rtc_create", {"title": "x", "when": "下周"}, uid="u1")
            self.assertFalse(res["ok"])
            self.assertEqual(res["error"]["code"], "TIME_AMBIGUOUS")
            self.assertNotIn("RAW PROSE", res["error"]["message"])
            self.assertEqual(res["error"]["message"], i18n.render("TIME_AMBIGUOUS", locale="zh"))
            self.assertEqual(len(mock.requests), 1)


if __name__ == "__main__":
    unittest.main()
