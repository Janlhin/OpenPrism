"""#284 缝 A → 缝 B 写幂等回归：超时重试、双击保存、同键不同参数冲突。"""

from __future__ import annotations

import hashlib
import http.cookiejar
import json
import sqlite3
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

from gateway.app import GatewayApp
from gateway.config import GatewayConfig


class StatefulRtcServer:
    """有状态假缝 B：按 (workspace, command, key) 缓存响应并校验指纹；可模拟已提交但响应丢失。"""

    def __init__(self, *, drop_first_response: bool = False) -> None:
        self.requests: list[dict[str, Any]] = []
        self.events: list[dict[str, Any]] = []
        self.cache: dict[tuple[str, str, str], tuple[int, dict[str, Any], str]] = {}
        self.drop_first_response = drop_first_response
        outer = self

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self) -> None:
                length = int(self.headers.get("Content-Length") or 0)
                body = json.loads(self.rfile.read(length).decode("utf-8") or "{}")
                outer.requests.append(body)
                fp = hashlib.sha256(json.dumps({
                    "contractVersion": body.get("contractVersion"),
                    "command": body.get("command"),
                    "workspace": body.get("workspace"),
                    "params": body.get("params"),
                }, sort_keys=True, ensure_ascii=False, separators=(",", ":")).encode("utf-8")).hexdigest()
                key = body.get("idempotencyKey")
                cache_key = (str(body.get("workspace")), str(body.get("command")), str(key)) if key else None
                if cache_key is not None and cache_key in outer.cache:
                    status, payload, saved_fp = outer.cache[cache_key]
                    if saved_fp != fp:
                        status, payload = 409, {"isError": True, "code": "E_IDEMPOTENCY_CONFLICT", "message": "conflict"}
                    outer._write(self, status, payload)
                    return
                outer.events.append(body)
                rev = len(outer.events)
                code = {
                    "create": "CREATED", "edit": "EDITED", "ack": "ACKED",
                    "cancel": "CANCELLED", "add-window": "WINDOW_ADDED", "now": "STATUS",
                }.get(str(body.get("command")), "STATUS")
                payload = {
                    "contractVersion": "1.0",
                    "tzdbVersion": "2026b",
                    "code": code,
                    "params": {
                        "planId": body.get("params", {}).get("uid") or f"plan-{rev}",
                        "title": body.get("params", {}).get("title", "示例"),
                    },
                    "rev": rev,
                    "seq": rev,
                }
                if cache_key is not None:
                    outer.cache[cache_key] = (200, payload, fp)
                if outer.drop_first_response:
                    outer.drop_first_response = False
                    self.connection.close()  # RTC 已落账，但响应超时/断连
                    return
                outer._write(self, 200, payload)

            def log_message(self, fmt: str, *args: Any) -> None:
                pass

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.server.daemon_threads = True
        self.url = f"http://127.0.0.1:{self.server.server_address[1]}"
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)

    @staticmethod
    def _write(handler: BaseHTTPRequestHandler, status: int, payload: dict[str, Any]) -> None:
        data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        handler.send_response(status)
        handler.send_header("Content-Type", "application/json; charset=utf-8")
        handler.send_header("Content-Length", str(len(data)))
        handler.end_headers()
        handler.wfile.write(data)

    def __enter__(self) -> "StatefulRtcServer":
        self.thread.start()
        return self

    def __exit__(self, *args: object) -> None:
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=3)


class RtcIdempotencyTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.data = Path(self.tmp.name) / "data"
        self.mock = StatefulRtcServer()
        self.mock.__enter__()
        self.config = GatewayConfig(
            host="127.0.0.1", port=0, data_dir=self.data,
            rtc_http_url=self.mock.url, session_ttl_seconds=3600,
        )
        self.app = GatewayApp(self.config)
        self.server = self.app.make_server()
        self.port = self.server.server_address[1]
        self.base = f"http://127.0.0.1:{self.port}"
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.jar = http.cookiejar.CookieJar()
        self.opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(self.jar))
        self.req("POST", "/api/auth/register", {"username": "idem", "password": "password123"})
        self.uid = self.req("GET", "/api/auth/me")[1]["uid"]

    def tearDown(self) -> None:
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=3)
        self.mock.__exit__(None, None, None)
        self.tmp.cleanup()

    def req(self, method: str, path: str, body: dict[str, Any] | None = None) -> tuple[int, dict[str, Any]]:
        data = json.dumps(body).encode("utf-8") if body is not None else None
        request = urllib.request.Request(
            self.base + path, data=data, method=method,
            headers={"Content-Type": "application/json"},
        )
        try:
            with self.opener.open(request, timeout=5) as resp:
                return resp.status, json.loads(resp.read().decode("utf-8"))
        except urllib.error.HTTPError as exc:
            with exc:
                return exc.code, json.loads(exc.read().decode("utf-8"))

    def _outbox(self, key: str) -> sqlite3.Row | None:
        conn = self.app.db.connect()
        try:
            return conn.execute(
                "SELECT * FROM rtc_outbox WHERE uid = ? AND command = 'create' AND idempotency_key = ?",
                (self.uid, key),
            ).fetchone()
        finally:
            conn.close()

    def test_timeout_after_rtc_commit_then_retry_reuses_key_and_response(self) -> None:
        """RTC 已提交但响应超时：outbox 先记键与指纹，重试同键取回原响应且只落一条。"""
        self.mock.drop_first_response = True
        body = {"title": "交报表", "scope": "day", "idempotencyKey": "gui-save-1"}
        status, _ = self.req("POST", "/api/plans", body)
        self.assertEqual(status, 502)
        self.assertEqual(len(self.mock.events), 1)
        row = self._outbox("gui-save-1")
        self.assertIsNotNone(row)
        self.assertTrue(row["fingerprint"])
        self.assertIsNone(row["response_json"])  # 响应超时，尚未回填

        status, created = self.req("POST", "/api/plans", body)
        self.assertEqual(status, 200)
        self.assertEqual(created["idempotencyKey"], "gui-save-1")
        self.assertEqual(len(self.mock.events), 1)  # RTC 未二次落账
        self.assertEqual([e["idempotencyKey"] for e in self.mock.requests], ["gui-save-1", "gui-save-1"])
        self.assertEqual(len(self.app.db.list_plans(self.uid)), 1)
        self.assertIsNotNone(self._outbox("gui-save-1")["response_json"])

        status, replay = self.req("POST", "/api/plans", body)
        self.assertEqual(status, 200)
        self.assertEqual(replay["planId"], created["planId"])
        self.assertEqual(len(self.mock.events), 1)

    def test_gui_double_click_without_client_key_creates_one_plan(self) -> None:
        """GUI 双击保存（无客户端键）两次相同请求只落一个计划，返回网关生成的同一键。"""
        body = {"title": "交报表", "scope": "day"}
        status, first = self.req("POST", "/api/plans", body)
        self.assertEqual(status, 200)
        self.assertTrue(first["idempotencyKey"])
        status, second = self.req("POST", "/api/plans", body)
        self.assertEqual(status, 200)
        self.assertEqual(second["planId"], first["planId"])
        self.assertEqual(second["idempotencyKey"], first["idempotencyKey"])
        self.assertEqual(len(self.mock.events), 1)
        self.assertEqual(len(self.app.db.list_plans(self.uid)), 1)
        self.assertIsNotNone(self._outbox(first["idempotencyKey"]))

    def test_same_key_different_params_returns_409(self) -> None:
        self.req("POST", "/api/plans", {"title": "甲", "scope": "day", "idempotencyKey": "same-key"})
        status, body = self.req("POST", "/api/plans", {"title": "乙", "scope": "day", "idempotencyKey": "same-key"})
        self.assertEqual(status, 409)
        self.assertEqual(body["code"], "IDEMPOTENCY_CONFLICT")
        self.assertEqual(len(self.mock.events), 1)

    def test_write_routes_pass_client_key_and_replay(self) -> None:
        """编辑/打卡/状态/时间写口透传客户端键，重放取回原响应而不重复请求缝 B。"""
        status, created = self.req("POST", "/api/plans", {"title": "交报表", "scope": "day"})
        self.assertEqual(status, 200)
        plan_id = created["planId"]

        for method, path, body, expected_key in (
            ("PUT", f"/api/plans/{plan_id}", {"title": "交月报", "idempotencyKey": "edit-1"}, "edit-1"),
            ("POST", "/api/checkin", {"planId": plan_id, "done": True, "idempotencyKey": "ack-1"}, "ack-1"),
            ("PUT", f"/api/plans/{plan_id}/status", {"status": "done", "idempotencyKey": "ack-2"}, "ack-2"),
            ("PUT", f"/api/plans/{plan_id}/times", {"deadline": "2026-12-31T18:00", "idempotencyKey": "times-1"}, "times-1"),
        ):
            before = len(self.mock.events)
            s1, r1 = self.req(method, path, body)
            self.assertEqual(s1, 200)
            self.assertEqual(r1["idempotencyKey"], expected_key)
            self.assertEqual(len(self.mock.events), before + 1)
            self.assertEqual(self.mock.requests[-1]["idempotencyKey"], expected_key)
            s2, r2 = self.req(method, path, body)
            self.assertEqual(s2, 200)
            self.assertEqual(r2["idempotencyKey"], expected_key)
            self.assertEqual(len(self.mock.events), before + 1)  # 原响应来自 outbox

        status, body = self.req("POST", "/api/plans", {"title": "x", "idempotencyKey": "bad key!"})
        self.assertEqual(status, 400)
        self.assertEqual(body["code"], "INVALID_IDEMPOTENCY_KEY")

    def test_never_touches_rtc_db(self) -> None:
        self.req("POST", "/api/plans", {"title": "交报表", "idempotencyKey": "no-rtc-db"})
        self.assertEqual(list(self.data.rglob("rtc.db")), [])


if __name__ == "__main__":
    unittest.main()
