"""测试用 mock 缝 B HTTP 服务（只实现版本化 HTTP/JSON 契约）。"""

from __future__ import annotations

import json
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any, Callable


class MockRtcServer:
    def __init__(self, handler: Callable[[dict[str, Any]], tuple[int, dict[str, Any]]] | None = None) -> None:
        self.requests: list[dict[str, Any]] = []
        self._handler = handler or self._default_handler
        outer = self

        class MockHandler(BaseHTTPRequestHandler):
            def do_POST(self) -> None:
                length = int(self.headers.get("Content-Length") or 0)
                raw = self.rfile.read(length) if length else b"{}"
                try:
                    body = json.loads(raw.decode("utf-8"))
                except ValueError:
                    body = {}
                outer.requests.append({"path": self.path, "headers": dict(self.headers), "body": body})
                status, payload = outer._handler(body)
                data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
                self.send_response(status)
                self.send_header("Content-Type", "application/json; charset=utf-8")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            def log_message(self, fmt: str, *args: Any) -> None:
                pass

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), MockHandler)
        self.server.daemon_threads = True
        self.url = f"http://127.0.0.1:{self.server.server_address[1]}"
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)

    @staticmethod
    def _default_handler(body: dict[str, Any]) -> tuple[int, dict[str, Any]]:
        command = body.get("command")
        if command == "unknown":
            return 400, {"isError": True, "code": "UNKNOWN_COMMAND", "message": "unknown command"}
        if command in ("ack", "postpone", "cancel", "create", "add-window", "edit") and not body.get("idempotencyKey"):
            return 400, {"isError": True, "code": "MISSING_IDEMPOTENCY_KEY", "message": "missing key"}
        code = {
            "create": "CREATED",
            "add-window": "WINDOW_ADDED",
            "ack": "ACKED",
            "postpone": "POSTPONED",
            "cancel": "CANCELLED",
            "due": "PREVIEW",
            "status": "STATUS",
            "overview": "OVERVIEW",
        }.get(command, "STATUS")
        params = {
            "date": "2026-12-31",
            "title": body.get("params", {}).get("title", "示例提醒"),
            "planId": body.get("params", {}).get("planId", "plan-1"),
            "count": 1,
        }
        return 200, {
            "contractVersion": "1.0",
            "tzdbVersion": "2026b",
            "code": code,
            "params": params,
            "rev": 1,
            "seq": 1,
        }

    def __enter__(self) -> "MockRtcServer":
        self.thread.start()
        return self

    def __exit__(self, *args: object) -> None:
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=3)

    @property
    def last_body(self) -> dict[str, Any]:
        return self.requests[-1]["body"] if self.requests else {}
