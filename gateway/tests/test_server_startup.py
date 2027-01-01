"""网关监听启动：Windows 关闭地址复用与端口占用失败提示（#370）。"""

from __future__ import annotations

import contextlib
import errno
import io
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from gateway import __main__ as gateway_main
from gateway.app import GatewayApp, GatewayHttpServer
from gateway.config import GatewayConfig


class AllowReuseAddressTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.config = GatewayConfig(
            host="127.0.0.1",
            port=0,
            data_dir=Path(self.tmp.name) / "data",
            rtc_http_url="http://127.0.0.1:8788",
        )
        with mock.patch.dict(os.environ, {"OP_SCHEDULER_DISABLED": "1"}):
            self.app = GatewayApp(self.config)

    def _make_server(self, platform: str) -> GatewayHttpServer:
        with mock.patch.object(sys, "platform", platform):
            server = self.app.make_server()
        self.addCleanup(server.server_close)
        return server

    def test_windows_disables_reuse_address(self) -> None:
        server = self._make_server("win32")
        self.assertFalse(server.allow_reuse_address)

    def test_posix_keeps_reuse_address(self) -> None:
        server = self._make_server("linux")
        self.assertTrue(server.allow_reuse_address)


class StartupFailureTest(unittest.TestCase):
    def test_main_reports_port_in_use(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            config = GatewayConfig(host="127.0.0.1", port=8787, data_dir=Path(tmp) / "data")
            stderr = io.StringIO()
            with (
                mock.patch.object(gateway_main.GatewayConfig, "from_env", return_value=config),
                mock.patch.object(gateway_main, "GatewayApp") as app_cls,
                contextlib.redirect_stderr(stderr),
            ):
                app_cls.return_value.make_server.side_effect = OSError(errno.EADDRINUSE, "Address already in use")
                code = gateway_main.main()
        self.assertEqual(code, 1)
        output = stderr.getvalue()
        self.assertIn("[gateway] startup failed", output)
        self.assertIn("127.0.0.1:8787 already in use", output)


if __name__ == "__main__":
    unittest.main()
