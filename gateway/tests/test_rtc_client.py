"""缝 B 客户端契约测试：mock HTTP server 验证请求/响应格式与错误归一。"""

from __future__ import annotations

import tempfile
import unittest
from pathlib import Path

from gateway.rtc_client import RtcClient, RtcCommand, RtcContractError, RtcRevisionConflict
from gateway.tests.helpers import MockRtcServer


class RtcClientContractTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.data = Path(self.tmp.name) / "data"

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def test_rpc_request_and_success_response(self) -> None:
        with MockRtcServer() as mock:
            client = RtcClient(mock.url, data_dir=self.data)
            resp = client.call_for_uid(
                "alice-uid", RtcCommand.CREATE, {"title": "交报表", "when": "明天下午三点"},
                idempotency_key="key-123",
            )
            body = mock.last_body
            self.assertEqual(mock.requests[0]["path"], "/rpc")
            self.assertEqual(body["contractVersion"], "1.0")
            self.assertEqual(body["command"], "create")
            self.assertEqual(body["workspace"], str((self.data.resolve() / "rtc" / "alice-uid")))
            self.assertEqual(body["params"], {"title": "交报表", "when": "明天下午三点"})
            self.assertEqual(body["idempotencyKey"], "key-123")
            self.assertEqual(resp.code, "CREATED")
            self.assertEqual(resp.contract_version, "1.0")
            self.assertEqual(resp.tzdb_version, "2026b")
            self.assertEqual(resp.params["date"], "2026-12-31")
            self.assertEqual(resp.rev, 1)
            self.assertEqual(resp.seq, 1)
            self.assertNotIn("message", resp.raw)

    def test_error_response_normalized(self) -> None:
        def handler(body: dict) -> tuple[int, dict]:
            return 400, {"isError": True, "code": "TIME_AMBIGUOUS", "message": "ambiguous"}

        with MockRtcServer(handler) as mock:
            client = RtcClient(mock.url, data_dir=self.data)
            with self.assertRaises(RtcContractError) as ctx:
                client.call_for_uid("u1", RtcCommand.CREATE, {"title": "x"})
            self.assertEqual(ctx.exception.code, "TIME_AMBIGUOUS")
            self.assertEqual(ctx.exception.message, "ambiguous")
            self.assertEqual(ctx.exception.status, 400)

    def test_contract_version_and_shape_validation(self) -> None:
        bad_responses = [
            (200, {"contractVersion": "2.0", "tzdbVersion": "2026b", "code": "OK", "params": {}, "rev": 1, "seq": 1}),
            (200, {"contractVersion": "1.0", "code": "OK", "params": {}, "rev": 1, "seq": 1}),
            (200, {"contractVersion": "1.0", "tzdbVersion": "2026b", "code": "OK", "params": [], "rev": 1, "seq": 1}),
            (200, "not-an-object"),
        ]
        for status, payload in bad_responses:
            with self.subTest(payload=payload):
                with MockRtcServer(lambda _b, s=status, p=payload: (s, p)) as mock:
                    client = RtcClient(mock.url, data_dir=self.data)
                    with self.assertRaises(RtcContractError):
                        client.call_for_uid("u1", RtcCommand.STATUS)

    def test_overview_uses_status(self) -> None:
        def handler(body: dict) -> tuple[int, dict]:
            if body["command"] == "overview":
                return 400, {"isError": True, "code": "UNKNOWN_COMMAND", "message": "no overview"}
            return 200, {
                "contractVersion": "1.0", "tzdbVersion": "2026b", "code": "STATUS",
                "params": {"date": "2026-12-31"}, "rev": 2, "seq": 3,
            }

        with MockRtcServer(handler) as mock:
            client = RtcClient(mock.url, data_dir=self.data)
            resp = client.overview("u1")
            self.assertEqual(resp.code, "STATUS")
            self.assertEqual([r["body"]["command"] for r in mock.requests], ["status"])

    def test_cas_call_checks_rev_and_forwards_expected_rev(self) -> None:
        state = {"rev": 1}

        def handler(body: dict) -> tuple[int, dict]:
            if body["command"] == "status":
                rev = state["rev"]
            else:
                self.assertEqual(body.get("expectedRev"), 1)
                state["rev"] += 1
                rev = state["rev"]
            return 200, {
                "contractVersion": "1.0", "tzdbVersion": "2026b", "code": "OK",
                "params": {"date": "2026-12-31"}, "rev": rev, "seq": rev,
            }

        with MockRtcServer(handler) as mock:
            client = RtcClient(mock.url, data_dir=self.data)
            resp = client.cas_call_for_uid("u1", RtcCommand.EDIT, {"uid": "p1"}, expected_rev=1)
            self.assertEqual(resp.rev, 2)
            self.assertEqual([r["body"]["command"] for r in mock.requests], ["status", "edit"])
            self.assertEqual(mock.requests[-1]["body"]["expectedRev"], 1)
            with self.assertRaises(RtcRevisionConflict) as ctx:
                client.cas_call_for_uid("u1", RtcCommand.EDIT, {"uid": "p1"}, expected_rev=1)
            self.assertEqual(ctx.exception.current_rev, 2)
            self.assertEqual(ctx.exception.expected_rev, 1)
            self.assertEqual(ctx.exception.conflict_body["code"], "E_REV_CONFLICT")
            self.assertEqual(len(mock.requests), 3)  # 冲突未发写命令

    def test_seam_b_rev_conflict_normalized(self) -> None:
        def handler(body: dict) -> tuple[int, dict]:
            return 409, {
                "contractVersion": "1.0", "isError": True, "code": "E_REV_CONFLICT",
                "message": "conflict", "rev": 5, "expectedRev": 3, "snapshot": {"start": "10:00"},
            }

        with MockRtcServer(handler) as mock:
            client = RtcClient(mock.url, data_dir=self.data)
            with self.assertRaises(RtcRevisionConflict) as ctx:
                client.call_for_uid("u1", RtcCommand.EDIT, {"uid": "p1"}, expected_rev=3)
            self.assertEqual(ctx.exception.current_rev, 5)
            self.assertEqual(ctx.exception.expected_rev, 3)
            self.assertEqual(ctx.exception.snapshot, {"start": "10:00"})
            self.assertEqual(ctx.exception.status, 409)

    def test_unreachable(self) -> None:
        client = RtcClient("http://127.0.0.1:1", data_dir=self.data, timeout=0.5)
        with self.assertRaises(RtcContractError) as ctx:
            client.call_for_uid("u1", RtcCommand.STATUS)
        self.assertEqual(ctx.exception.code, "RTC_UNREACHABLE")


if __name__ == "__main__":
    unittest.main()
