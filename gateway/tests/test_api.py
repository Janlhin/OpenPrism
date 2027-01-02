"""缝 A 端到端测试：真实 HTTP 网关 + mock 缝 B（标准库 urllib）。"""

from __future__ import annotations

import contextlib
import http.client
import http.cookiejar
import io
import json
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any

from gateway.app import BODY_LIMIT, GatewayApp
from gateway.config import GatewayConfig
from gateway.tests.helpers import MockRtcServer


class SeamAApiTest(unittest.TestCase):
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
        self.jar = http.cookiejar.CookieJar()
        self.opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(self.jar))
        self.anon = urllib.request.build_opener()

    def tearDown(self) -> None:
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
        headers: dict[str, str] | None = None,
        anonymous: bool = False,
    ) -> tuple[int, dict[str, Any]]:
        opener = self.anon if anonymous else self.opener
        data = json.dumps(body).encode("utf-8") if body is not None else None
        req = urllib.request.Request(
            self.base + path,
            data=data,
            method=method,
            headers={"Content-Type": "application/json", **(headers or {})},
        )
        try:
            with opener.open(req, timeout=5) as resp:
                return resp.status, json.loads(resp.read().decode("utf-8"))
        except urllib.error.HTTPError as exc:
            with exc:
                return exc.code, json.loads(exc.read().decode("utf-8"))

    def test_auth_and_protected_routes(self) -> None:
        status, body = self.req("GET", "/api/health")
        self.assertEqual(status, 200)
        self.assertTrue(body["ok"])
        status, body = self.req("GET", "/api/auth/me")
        self.assertEqual(status, 401)

        status, body = self.req("POST", "/api/auth/register", {"username": "alice", "password": "password123"})
        self.assertEqual(status, 200)
        uid = body["uid"]
        self.assertTrue((self.data / "rtc" / uid).is_dir())

        status, me = self.req("GET", "/api/auth/me")
        self.assertEqual(status, 200)
        self.assertEqual(me["username"], "alice")

        status, prof = self.req("PUT", "/api/auth/profile", {"emoji": "😀", "tzOffsetMinutes": 480})
        self.assertEqual(status, 200)
        self.assertEqual(prof["tzOffsetMinutes"], 480)

        status, body = self.req("POST", "/api/auth/logout")
        self.assertEqual(status, 200)
        self.assertTrue(body["ok"])
        status, _ = self.req("GET", "/api/auth/me")
        self.assertEqual(status, 401)
        # 重新登录
        status, body = self.req("POST", "/api/auth/login", {"username": "alice", "password": "password123"})
        self.assertEqual(status, 200)
        self.assertEqual(body["uid"], uid)

    def test_today_plans_checkin_and_rtc_overview(self) -> None:
        self.req("POST", "/api/auth/register", {"username": "bob", "password": "password123"})
        uid = self.req("GET", "/api/auth/me")[1]["uid"]

        status, today = self.req("GET", "/api/today?tz=480")
        self.assertEqual(status, 200)
        self.assertEqual(today["date"], "2026-12-31")  # 来自缝 B，非网关本地计算
        self.assertEqual(today["today"], "2026-12-31")  # S4/S5：today 显式别名，前端零换算只认服务端字段
        self.assertEqual(today["tzOffsetMinutes"], 480)  # 服务端校验后的用户时区回显
        self.assertEqual(today["plansSource"], "projection")
        self.assertEqual(self.mock.last_body["command"], "now")
        self.assertEqual(self.mock.last_body["params"], {})  # tz 属 RTC 权威，不透传
        self.assertEqual(self.mock.last_body["workspace"], str((self.data.resolve() / "rtc" / uid)))

        status, created = self.req(
            "POST", "/api/plans",
            {"title": "交报表", "scope": "deadline", "due": "2026-12-31", "details": "附 Excel"},
        )
        self.assertEqual(status, 200)
        plan_id = created["planId"]
        self.assertEqual(self.mock.last_body["command"], "create")
        self.assertTrue(self.mock.last_body["idempotencyKey"])
        self.assertEqual(self.mock.last_body["params"]["title"], "交报表")

        status, updated = self.req("PUT", f"/api/plans/{plan_id}", {"title": "交月报", "details": "附 PPT"})
        self.assertEqual(status, 200)
        self.assertEqual(updated["title"], "交月报")
        self.assertEqual(self.mock.last_body["command"], "edit")

        status, checkin = self.req("POST", "/api/checkin", {"planId": plan_id, "done": True})
        self.assertEqual(status, 200)
        self.assertTrue(checkin["ok"])
        self.assertIsInstance(checkin["seq"], int)
        self.assertEqual(self.mock.last_body["command"], "ack")
        self.assertTrue(self.mock.last_body["idempotencyKey"])

        status, today = self.req("GET", "/api/today?tz=480")
        self.assertEqual(status, 200)
        self.assertEqual(today["plans"][0]["title"], "交月报")
        self.assertTrue(today["plans"][0]["done"])

        status, overview = self.req("GET", "/api/rtc/overview")
        self.assertEqual(status, 200)
        self.assertEqual(set(overview), {"contractVersion", "tzdbVersion", "code", "params", "rev", "seq"})
        self.assertNotIn("message", overview)

    def test_tools_and_same_origin(self) -> None:
        self.req("POST", "/api/auth/register", {"username": "carol", "password": "password123"})
        status, listing = self.req("GET", "/api/tools")
        self.assertEqual(status, 200)
        self.assertEqual(len(listing["tools"]), 8)

        status, res = self.req(
            "POST", "/api/tools/rtc_create",
            {"title": "开会", "when": "明天下午三点"},
        )
        self.assertEqual(status, 200)
        self.assertTrue(res["ok"])
        self.assertEqual(res["message"], "已创建「开会」")
        self.assertEqual(self.mock.last_body["command"], "create")

        status, res = self.req("POST", "/api/tools/rtc_create", {"title": "开会", "--now": "2026-12-31"})
        self.assertEqual(status, 200)
        self.assertFalse(res["ok"])
        self.assertEqual(res["error"]["code"], "FORBIDDEN_PARAM")

        status, body = self.req(
            "POST", "/api/tools/rtc_create", {"title": "开会"},
            headers={"Origin": "http://evil.example", "Host": f"127.0.0.1:{self.port}"},
        )
        self.assertEqual(status, 403)
        self.assertEqual(body["code"], "CROSS_ORIGIN")

    def test_keep_alive_error_closes_connection_when_body_unread(self) -> None:
        """#364：未读完请求体就返回 413/401/403 时关闭连接，避免残留 body 污染下一条请求。"""
        self.req("POST", "/api/auth/register", {"username": "eve", "password": "password123"})
        cookie = "; ".join(f"{c.name}={c.value}" for c in self.jar)

        def send(method: str, path: str, body: bytes | None, headers: dict[str, str]):
            conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
            conn.request(method, path, body=body, headers={"Connection": "keep-alive", **headers})
            resp = conn.getresponse()
            payload = resp.read()
            return resp, conn, payload

        with contextlib.redirect_stderr(io.StringIO()) as logs:
            # 正常请求保持 keep-alive
            resp, conn, _ = send("GET", "/api/health", None, {})
            self.assertEqual(resp.status, 200)
            self.assertIsNone(resp.getheader("Connection"))
            conn.request("GET", "/api/health", headers={"Connection": "keep-alive"})
            self.assertEqual(conn.getresponse().status, 200)
            conn.close()

            cases = [
                ("POST", "/api/plans", b"x" * (BODY_LIMIT + 64 * 1024),
                 {"Content-Type": "application/json", "Cookie": cookie}, 413),
                ("POST", "/api/plans", b'{"title":"x"}',
                 {"Content-Type": "application/json"}, 401),
                ("POST", "/api/plans", b'{"title":"x"}',
                 {"Content-Type": "application/json", "Cookie": cookie,
                  "Origin": "http://evil.example", "Host": f"127.0.0.1:{self.port}"}, 403),
            ]
            for method, path, body, headers, expected in cases:
                resp, conn, raw = send(method, path, body, headers)
                self.assertEqual(resp.status, expected, raw)
                self.assertEqual(resp.getheader("Connection", "").lower(), "close")
                conn.close()
                resp, conn, raw = send("GET", "/api/health", None, {})
                self.assertEqual(resp.status, 200, raw)
                conn.close()

        self.assertNotIn("code 400", logs.getvalue())

    def test_rtc_error_translated_to_502(self) -> None:
        self.mock._handler = lambda _b: (400, {"isError": True, "code": "TIME_AMBIGUOUS", "message": "raw"})
        self.req("POST", "/api/auth/register", {"username": "dave", "password": "password123"})
        status, body = self.req("POST", "/api/plans", {"title": "x", "scope": "deadline", "due": "2026-12-31"})
        self.assertEqual(status, 502)
        self.assertEqual(body["code"], "TIME_AMBIGUOUS")
        self.assertNotIn("raw", body["error"])


class RegisterRaceTest(SeamAApiTest):
    def test_concurrent_same_username_one_wins_others_409(self) -> None:
        # #59：并发同名注册恰一个成功，其余 409 USERNAME_TAKEN，无 500
        import concurrent.futures

        body = json.dumps({"username": "race-user", "password": "password123"}).encode("utf-8")
        url = self.base + "/api/auth/register"

        def register_once() -> int:
            req = urllib.request.Request(
                url, data=body, method="POST", headers={"Content-Type": "application/json"}
            )
            try:
                with self.anon.open(req, timeout=10) as resp:
                    return resp.status
            except urllib.error.HTTPError as exc:
                with exc:
                    return exc.code

        with concurrent.futures.ThreadPoolExecutor(max_workers=6) as pool:
            statuses = list(pool.map(lambda _: register_once(), range(6)))
        self.assertEqual(statuses.count(200), 1, statuses)
        self.assertEqual(statuses.count(409), 5, statuses)


if __name__ == "__main__":
    unittest.main()
