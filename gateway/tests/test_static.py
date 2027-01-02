"""静态资源缓存与 gzip 协商测试（#349，真实 HTTP 网关 + 临时 static_dir）。"""

from __future__ import annotations

import gzip
import tempfile
import threading
import unittest
from concurrent.futures import ThreadPoolExecutor
import urllib.error
import urllib.request
from pathlib import Path

from gateway.app import GatewayApp
from gateway.config import GatewayConfig
from gateway.tests.helpers import MockRtcServer


class StaticAssetsTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        root = Path(self.tmp.name)
        self.static = root / "dist"
        (self.static / "assets").mkdir(parents=True)
        self.js_raw = b"console.log('openprism');\n" * 8000  # > STATIC_CHUNK，覆盖分块写出
        self.css_raw = b"body { color: #333; }\n" * 100
        self.html_raw = b"<!doctype html><html><body>OpenPrism</body></html>"
        self.png_raw = bytes(range(256)) * 4
        (self.static / "assets" / "app-1a2b3c4d.js").write_bytes(self.js_raw)
        (self.static / "assets" / "style-9f8e7d6c.css").write_bytes(self.css_raw)
        (self.static / "assets" / "logo-12345678.png").write_bytes(self.png_raw)
        (self.static / "index.html").write_bytes(self.html_raw)
        (self.static / "manifest.webmanifest").write_bytes(b'{"name":"OpenPrism"}')
        (root / "secret.txt").write_bytes(b"TOP_SECRET")

        self.mock = MockRtcServer()
        self.mock.__enter__()
        self.config = GatewayConfig(
            host="127.0.0.1", port=0, data_dir=root / "data",
            rtc_http_url=self.mock.url, static_dir=self.static,
        )
        self.app = GatewayApp(self.config)
        self.server = self.app.make_server()
        self.base = f"http://127.0.0.1:{self.server.server_address[1]}"
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def tearDown(self) -> None:
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=3)
        self.mock.__exit__(None, None, None)
        self.tmp.cleanup()

    def req(self, path: str, headers: dict[str, str] | None = None) -> tuple[int, dict[str, str], bytes]:
        req = urllib.request.Request(self.base + path, headers=headers or {})
        try:
            with urllib.request.urlopen(req, timeout=5) as resp:
                return resp.status, dict(resp.headers.items()), resp.read()
        except urllib.error.HTTPError as exc:
            with exc:
                return exc.code, dict(exc.headers.items()), exc.read()

    def test_hashed_asset_immutable_gzip_and_cache_hit(self) -> None:
        headers = {"Accept-Encoding": "gzip"}
        status, resp_headers, body = self.req("/assets/app-1a2b3c4d.js", headers)
        self.assertEqual(status, 200)
        self.assertEqual(resp_headers.get("Cache-Control"), "public, max-age=31536000, immutable")
        self.assertEqual(resp_headers.get("Content-Encoding"), "gzip")
        self.assertEqual(resp_headers.get("Vary"), "Accept-Encoding")
        self.assertTrue(resp_headers.get("ETag"))
        self.assertEqual(int(resp_headers["Content-Length"]), len(body))
        self.assertEqual(gzip.decompress(body), self.js_raw)
        self.assertEqual(len(self.app.static_cache.entries), 1)

        status, again_headers, again_body = self.req("/assets/app-1a2b3c4d.js", headers)
        self.assertEqual(status, 200)
        self.assertEqual(again_headers["ETag"], resp_headers["ETag"])
        self.assertEqual(again_headers["Content-Encoding"], "gzip")
        self.assertEqual(int(again_headers["Content-Length"]), len(again_body))
        self.assertEqual(gzip.decompress(again_body), self.js_raw)
        self.assertEqual(len(self.app.static_cache.entries), 1)

    def test_gzip_negotiation_and_decoded_content(self) -> None:
        status, headers, body = self.req("/index.html", {"Accept-Encoding": "br, gzip"})
        self.assertEqual(status, 200)
        self.assertEqual(headers.get("Content-Encoding"), "gzip")
        self.assertEqual(gzip.decompress(body), self.html_raw)

        status, headers, body = self.req("/index.html", {"Accept-Encoding": "gzip;q=0"})
        self.assertEqual(status, 200)
        self.assertNotIn("Content-Encoding", headers)
        self.assertEqual(body, self.html_raw)

        status, headers, body = self.req("/index.html", {"Accept-Encoding": "identity"})
        self.assertEqual(status, 200)
        self.assertNotIn("Content-Encoding", headers)
        self.assertEqual(body, self.html_raw)
        self.assertEqual(int(headers["Content-Length"]), len(body))

    def test_no_cache_etag_and_304(self) -> None:
        status, headers, body = self.req("/index.html")
        self.assertEqual(status, 200)
        self.assertEqual(headers.get("Cache-Control"), "no-cache")
        self.assertTrue(headers.get("ETag"))
        self.assertEqual(body, self.html_raw)
        etag = headers["ETag"]

        status, headers, body = self.req("/index.html", {"If-None-Match": etag})
        self.assertEqual(status, 304)
        self.assertEqual(body, b"")
        self.assertEqual(headers.get("ETag"), etag)
        self.assertEqual(headers.get("Cache-Control"), "no-cache")

        status, _, body = self.req("/index.html", {"If-None-Match": '"other", ' + etag})
        self.assertEqual(status, 304)
        self.assertEqual(body, b"")

        status, headers, _ = self.req("/assets/style-9f8e7d6c.css")
        self.assertEqual(headers.get("Cache-Control"), "public, max-age=31536000, immutable")
        status, _, body = self.req("/assets/style-9f8e7d6c.css", {"If-None-Match": headers["ETag"]})
        self.assertEqual(status, 304)
        self.assertEqual(body, b"")

    def test_concurrent_gzip_requests_share_cache(self) -> None:
        def fetch(_: int) -> tuple[int, dict[str, str], bytes]:
            return self.req("/assets/app-1a2b3c4d.js", {"Accept-Encoding": "gzip"})

        with ThreadPoolExecutor(max_workers=16) as pool:
            results = list(pool.map(fetch, range(64)))
        for status, headers, body in results:
            self.assertEqual(status, 200)
            self.assertEqual(headers.get("Content-Encoding"), "gzip")
            self.assertEqual(int(headers["Content-Length"]), len(body))
            self.assertEqual(gzip.decompress(body), self.js_raw)
        self.assertEqual(len(self.app.static_cache.entries), 1)

    def test_binary_hashed_asset_not_compressed(self) -> None:
        status, headers, body = self.req("/assets/logo-12345678.png", {"Accept-Encoding": "gzip"})
        self.assertEqual(status, 200)
        self.assertEqual(headers.get("Cache-Control"), "public, max-age=31536000, immutable")
        self.assertNotIn("Content-Encoding", headers)
        self.assertNotIn("Vary", headers)
        self.assertEqual(body, self.png_raw)

    def test_path_traversal_and_spa_fallback(self) -> None:
        for path in ("/%2e%2e/secret.txt", "/assets/%2e%2e/%2e%2e/secret.txt"):
            status, _, body = self.req(path, {"Accept-Encoding": "gzip"})
            self.assertEqual(status, 403)
            self.assertNotIn(b"TOP_SECRET", body)
        status, headers, body = self.req("/some/spa/route")
        self.assertEqual(status, 200)
        self.assertEqual(headers.get("Cache-Control"), "no-cache")
        self.assertEqual(body, self.html_raw)


if __name__ == "__main__":
    unittest.main()
