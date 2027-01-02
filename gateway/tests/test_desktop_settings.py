"""#278 桌面壳设置 API 与网关停止端点测试。"""

from __future__ import annotations

import json
import os
import tempfile
import threading
import unittest
from pathlib import Path
from typing import Any

from gateway.app import GatewayApp
from gateway.config import GatewayConfig
from gateway.desktop_settings import DesktopSettings, load, settings_path
from gateway.tests.helpers import MockRtcServer


class DesktopSettingsApiTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.data = Path(self.tmp.name) / "data"
        self.mock = MockRtcServer()
        self.mock.__enter__()
        self.config = GatewayConfig(
            host="127.0.0.1",
            port=0,
            data_dir=self.data,
            rtc_http_url=self.mock.url,
            session_ttl_seconds=3600,
        )
        self.app = GatewayApp(self.config)
        self.server = self.app.make_server()
        self.port = self.server.server_address[1]
        self.base = f"http://127.0.0.1:{self.port}"
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        import http.cookiejar
        import urllib.request

        self.opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()))
        self.anon = urllib.request.build_opener()
        self.prev_shell = os.environ.get("OP_DESKTOP_SHELL")

    def tearDown(self) -> None:
        if self.prev_shell is None:
            os.environ.pop("OP_DESKTOP_SHELL", None)
        else:
            os.environ["OP_DESKTOP_SHELL"] = self.prev_shell
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=3)
        self.mock.__exit__(None, None, None)
        self.tmp.cleanup()

    def req(
        self,
        method: str,
        path: str,
        body: dict[str, Any] | None = None,
        *,
        anonymous: bool = False,
    ) -> tuple[int, dict[str, Any]]:
        import urllib.error
        import urllib.request

        data = json.dumps(body).encode("utf-8") if body is not None else None
        req = urllib.request.Request(
            self.base + path,
            data=data,
            method=method,
            headers={"Content-Type": "application/json"},
        )
        try:
            with (self.anon if anonymous else self.opener).open(req, timeout=5) as resp:
                return resp.status, json.loads(resp.read().decode("utf-8"))
        except urllib.error.HTTPError as exc:
            with exc:
                return exc.code, json.loads(exc.read().decode("utf-8"))

    def test_settings_auth_defaults_persistence_and_desktop_flag(self) -> None:
        status, _ = self.req("GET", "/api/desktop/settings", anonymous=True)
        self.assertEqual(status, 401)
        status, _ = self.req("PUT", "/api/desktop/settings", {"trayIcon": False}, anonymous=True)
        self.assertEqual(status, 401)

        self.req("POST", "/api/auth/register", {"username": "shell-user", "password": "password123"})
        status, _ = self.req("GET", "/api/desktop/settings")
        self.assertEqual(status, 403)
        status, _ = self.req("PUT", "/api/desktop/settings", {"trayIcon": False})
        self.assertEqual(status, 403)

        os.environ["OP_DESKTOP_SHELL"] = "1"
        status, body = self.req("GET", "/api/desktop/settings")
        self.assertEqual(status, 200)
        self.assertEqual(
            body,
            {
                "desktop": True,
                "trayIcon": True,
                "minimizeToTray": False,
                "keepGatewayOnClose": False,
                "autostart": False,
                "gatewayOnlyOnAutostart": True,
            },
        )

        status, body = self.req(
            "PUT",
            "/api/desktop/settings",
            {"trayIcon": False, "minimizeToTray": True, "autostart": True, "gatewayOnlyOnAutostart": False},
        )
        self.assertEqual(status, 200)
        self.assertEqual(
            body,
            {
                "desktop": True,
                "trayIcon": False,
                "minimizeToTray": True,
                "keepGatewayOnClose": False,
                "autostart": True,
                "gatewayOnlyOnAutostart": False,
            },
        )
        raw = json.loads(settings_path(self.data).read_text(encoding="utf-8"))
        self.assertEqual(
            raw,
            {
                "trayIcon": False,
                "minimizeToTray": True,
                "keepGatewayOnClose": False,
                "autostart": True,
                "gatewayOnlyOnAutostart": False,
            },
        )
        self.assertEqual(load(self.data), DesktopSettings(False, True, False, True, False))

        status, _ = self.req("PUT", "/api/desktop/settings", {"unknownKey": True})
        self.assertEqual(status, 400)
        status, _ = self.req("PUT", "/api/desktop/settings", {"trayIcon": "false"})
        self.assertEqual(status, 400)

    def test_gateway_stop_requires_auth_and_shuts_down(self) -> None:
        status, _ = self.req("POST", "/api/desktop/gateway/stop", anonymous=True)
        self.assertEqual(status, 401)
        self.req("POST", "/api/auth/register", {"username": "stop-user", "password": "password123"})
        status, _ = self.req("POST", "/api/desktop/gateway/stop")
        self.assertEqual(status, 403)
        os.environ["OP_DESKTOP_SHELL"] = "1"
        status, body = self.req("POST", "/api/desktop/gateway/stop")
        self.assertEqual(status, 200)
        self.assertTrue(body["ok"])
        self.thread.join(timeout=5)
        self.assertFalse(self.thread.is_alive())


if __name__ == "__main__":
    unittest.main()
