"""ICS 导出对账端点测试（S10，Rules_Todo_Cron#184）：/api/rtc/ics-reconcile。

不依赖 app.py 接线，走 registry.dispatch；缝 B 用 MockRtcServer 模拟。
当前缝 B 命令表（rtc_http.py COMMANDS）尚未收录 ICS 对账查询/重建命令，端点只如实
透传「不可用」事实（available=false + reason），事实字段一律 null，只降级不伪造。
"""

from __future__ import annotations

import tempfile
import unittest
from pathlib import Path
from typing import Any

from gateway.config import GatewayConfig
from gateway.db import GatewayDB
from gateway.routes import dispatch
from gateway.rtc_client import RtcClient
from gateway.tests.helpers import MockRtcServer

UID = "user_ics"


def _status_handler(body: dict[str, Any]) -> tuple[int, dict[str, Any]]:
    return 200, {
        "contractVersion": "1.0",
        "tzdbVersion": "2026b",
        "code": "STATUS",
        "params": {"date": "2026-12-31"},
        "rev": 1,
        "seq": 1,
    }


class IcsReconcileBaseTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.data = Path(self.tmp.name) / "data"
        self.data.mkdir(parents=True)
        self.config = GatewayConfig(host="127.0.0.1", port=0, data_dir=self.data)
        self.db = GatewayDB(self.config.db_path)
        self.db.insert_user(UID, "dave", "salt", "hash", 1700000000000)
        self.deps = {"db": self.db, "rtc": None, "config": self.config, "secret": "unit-test-secret"}

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def attach_rtc(self) -> MockRtcServer:
        mock = MockRtcServer(_status_handler)
        mock.__enter__()
        self.addCleanup(mock.__exit__, None, None, None)
        self.deps["rtc"] = RtcClient(mock.url, data_dir=self.data)
        return mock

    def call(self, method: str, path: str, body: dict[str, Any] | None = None, *, uid: str | None = UID):
        return dispatch(method, path, {}, body or {}, uid, self.deps)


class GetIcsReconcileTest(IcsReconcileBaseTest):
    def test_seam_b_online_without_reconcile_command(self) -> None:
        """缝 B 在线但未提供对账命令（当前常态）：available=false + reason，事实字段全 null。"""
        self.attach_rtc()
        status, body = self.call("GET", "/api/rtc/ics-reconcile")
        self.assertEqual(status, 200)
        self.assertIs(body["available"], False)
        self.assertEqual(body["reason"], "seam_b_no_reconcile_command")
        self.assertIsNone(body["lastReconciledAt"])
        self.assertIsNone(body["drift"])
        self.assertIsNone(body["snapshotOk"])
        self.assertIs(body["canReconcile"], False)

    def test_seam_b_unreachable_degrades_not_502(self) -> None:
        """缝 B 不可达：仍 200，reason=rtc_unreachable，不 502 打死设置页。"""
        self.deps["rtc"] = RtcClient("http://127.0.0.1:1", data_dir=self.data)  # 不可达端口
        status, body = self.call("GET", "/api/rtc/ics-reconcile")
        self.assertEqual(status, 200)
        self.assertIs(body["available"], False)
        self.assertEqual(body["reason"], "rtc_unreachable")
        self.assertIsNone(body["drift"])

    def test_seam_b_not_configured_degrades(self) -> None:
        """缝 B 未配置：同样降级为不可用。"""
        status, body = self.call("GET", "/api/rtc/ics-reconcile")
        self.assertEqual(status, 200)
        self.assertEqual(body["reason"], "rtc_unreachable")

    def test_unauthenticated(self) -> None:
        self.attach_rtc()
        status, body = self.call("GET", "/api/rtc/ics-reconcile", uid=None)
        self.assertEqual(status, 401)


if __name__ == "__main__":
    unittest.main()
