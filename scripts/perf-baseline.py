"""网关性能基线（显式基准工具，不进入 unittest / vitest）。

测量：网关进程启动到 /api/health 就绪、热点只读路由平均耗时、
预置 1 万条事件时 /api/analytics 聚合的网关进程内存峰值，并与阈值对比。
阈值、实测命令与 CI 接入说明见 docs/perf-baseline.md。
"""

from __future__ import annotations

import argparse
import ctypes
import http.cookiejar
import json
import os
import socket
import statistics
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request
from datetime import date
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

EVENT_COUNT = 10_000
ITERATIONS = 5
STARTUP_MAX_MS = 5_000.0
PEAK_RSS_MAX_MB = 80.0
# 热点只读路由中位数耗时上限（毫秒）：阈值留约 2~3 倍余量，同时能拦住 0.5s 级退化
ROUTE_LIMITS_MS = {
    "/api/health": 150.0,
    "/api/auth/me": 250.0,
    "/api/panels": 350.0,
    "/api/tasks": 250.0,
    "/api/conversations": 250.0,
    "/api/analytics?range=30d": 1_200.0,
}
EVENT_PAYLOAD = json.dumps({"category": "perf", "value": 1, "note": "baseline"}, ensure_ascii=False)


class _RtcHandler(BaseHTTPRequestHandler):
    """缝 B 只读替身：仅供基准进程获得权威日期，不产生真实外呼。"""

    def do_POST(self) -> None:
        self.rfile.read(int(self.headers.get("Content-Length") or 0))
        data = json.dumps({
            "contractVersion": "1.0",
            "tzdbVersion": "2026b",
            "code": "STATUS",
            "params": {"date": date.today().isoformat(), "count": 1},
            "rev": 1,
            "seq": 1,
        }).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def log_message(self, fmt: str, *args: object) -> None:
        pass


def free_port() -> int:
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


def seed(data_dir: Path, events: int) -> str:
    from gateway.auth import register_user
    from gateway.config import GatewayConfig
    from gateway.db import GatewayDB, now_ms

    db = GatewayDB(GatewayConfig(data_dir=data_dir).db_path)
    uid, _ = register_user(db, "perfuser", "perf-pass-351")
    base_ts = now_ms()
    with db.transaction() as conn:
        conn.executemany(
            "INSERT INTO ledger (uid, kind, source, ts, payload_json) VALUES (?, 'event', 'ui', ?, ?)",
            [(uid, base_ts - i * 1000, EVENT_PAYLOAD) for i in range(events)],
        )
    return uid


def peak_rss_mb(pid: int) -> float:
    """读取网关子进程生命周期内的内存峰值（MB）。"""
    if sys.platform == "win32":
        class MemoryCountersEx(ctypes.Structure):
            _fields_ = [(name, ctypes.c_size_t) for name in (
                "cb", "PageFaultCount", "PeakWorkingSetSize", "WorkingSetSize",
                "QuotaPagedPoolUsage", "QuotaNonPagedPoolUsage", "PagefileUsage",
                "PeakPagefileUsage", "PrivateUsage",
            )]

        counters = MemoryCountersEx()
        counters.cb = ctypes.sizeof(counters)
        kernel32 = ctypes.windll.kernel32
        psapi = ctypes.windll.psapi
        handle = kernel32.OpenProcess(0x1000 | 0x0020, False, pid)
        if not handle:
            raise OSError(f"OpenProcess 失败: {ctypes.get_last_error()}")
        try:
            if not psapi.GetProcessMemoryInfo(handle, ctypes.byref(counters), counters.cb):
                raise OSError("GetProcessMemoryInfo 失败")
        finally:
            kernel32.CloseHandle(handle)
        return counters.PeakWorkingSetSize / (1024 * 1024)
    with open(f"/proc/{pid}/status", encoding="utf-8") as fh:
        for line in fh:
            if line.startswith("VmHWM:"):
                return int(line.split()[1]) / 1024
    raise RuntimeError("无法读取进程内存峰值")


def request(opener: urllib.request.OpenerDirector, base: str, path: str) -> tuple[int, dict[str, object]]:
    with opener.open(urllib.request.Request(base + path, method="GET"), timeout=8) as resp:
        return resp.status, json.loads(resp.read().decode("utf-8"))


def wait_health(base: str, proc: subprocess.Popen[bytes], started: float, timeout_s: float) -> float:
    anon = urllib.request.build_opener()
    while time.perf_counter() - started < timeout_s:
        if proc.poll() is not None:
            raise RuntimeError(f"网关提前退出，exit={proc.returncode}")
        try:
            status, body = request(anon, base, "/api/health")
            if status == 200 and body.get("ok"):
                return (time.perf_counter() - started) * 1000
        except (urllib.error.URLError, TimeoutError, OSError, ValueError):
            time.sleep(0.02)
    raise TimeoutError(f"网关在 {timeout_s}s 内未就绪")


def main() -> int:
    parser = argparse.ArgumentParser(description="OpenPrism 网关性能基线")
    parser.add_argument("--events", type=int, default=EVENT_COUNT, help="预置事件条数")
    parser.add_argument("--iterations", type=int, default=ITERATIONS, help="每条路由采样次数")
    parser.add_argument("--startup-max-ms", type=float, default=STARTUP_MAX_MS)
    parser.add_argument("--route-max-ms", type=float, default=None, help="统一覆盖各路由阈值（毫秒）")
    parser.add_argument("--peak-rss-max-mb", type=float, default=PEAK_RSS_MAX_MB)
    args = parser.parse_args()

    rtc = ThreadingHTTPServer(("127.0.0.1", 0), _RtcHandler)
    rtc.daemon_threads = True
    rtc_thread = threading.Thread(target=rtc.serve_forever, daemon=True)
    rtc_thread.start()
    proc: subprocess.Popen[bytes] | None = None
    try:
        with tempfile.TemporaryDirectory(prefix="op-perf-") as tmp:
            data_dir = Path(tmp) / "data"
            seed(data_dir, args.events)
            port = free_port()
            base = f"http://127.0.0.1:{port}"
            env = dict(
                os.environ,
                OP_HOST="127.0.0.1",
                OP_PORT=str(port),
                OP_DATA=str(data_dir),
                RTC_HTTP_URL=f"http://127.0.0.1:{rtc.server_address[1]}",
                OP_SCHEDULER_DISABLED="1",
            )
            started = time.perf_counter()
            proc = subprocess.Popen(
                [sys.executable, "-m", "gateway"], cwd=ROOT, env=env,
                stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            )
            startup_ms = wait_health(base, proc, started, 15.0)

            jar = http.cookiejar.CookieJar()
            opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(jar))
            login = json.dumps({"username": "perfuser", "password": "perf-pass-351"}).encode("utf-8")
            with opener.open(
                urllib.request.Request(
                    base + "/api/auth/login", data=login, method="POST",
                    headers={"Content-Type": "application/json"},
                ),
                timeout=8,
            ) as resp:
                if resp.status != 200:
                    raise RuntimeError(f"登录失败：{resp.status}")

            anon = urllib.request.build_opener()
            results: list[tuple[str, float, float, str, float | None]] = [
                ("startup:/api/health", startup_ms, args.startup_max_ms, "ms", None)
            ]
            for path, limit in ROUTE_LIMITS_MS.items():
                limit = args.route_max_ms if args.route_max_ms is not None else limit
                client = anon if path == "/api/health" else opener
                _, payload = request(client, base, path)
                if path.startswith("/api/analytics") and int(payload["overview"]["totalFlows"]) < args.events:
                    raise RuntimeError(f"analytics 未覆盖 {args.events} 条事件，基线无意义")
                samples = []
                for _ in range(args.iterations):
                    t0 = time.perf_counter()
                    _, payload = request(client, base, path)
                    samples.append((time.perf_counter() - t0) * 1000)
                results.append((path, statistics.median(samples), limit, "ms", max(samples)))
            results.append((f"peak_rss({args.events} events)", peak_rss_mb(proc.pid), args.peak_rss_max_mb, "MB", None))
    finally:
        if proc is not None:
            proc.terminate()
            try:
                proc.communicate(timeout=5)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.communicate()
        rtc.shutdown()
        rtc.server_close()
        rtc_thread.join(timeout=3)

    print("== OpenPrism 网关性能基线（显式基准工具，不进入单测）==")
    failures = []
    for name, actual, limit, unit, worst in results:
        ok = actual <= limit
        if not ok:
            failures.append(f"{name}: {actual:.1f}{unit} > {limit:.1f}{unit}")
        detail = f" (max {worst:.1f}{unit})" if worst is not None else ""
        print(f"{name:<36} {actual:>9.1f}{unit:<3} <= {limit:>8.1f}{unit:<3} {'PASS' if ok else 'FAIL'}{detail}")
    if failures:
        print("性能基线失败：" + "; ".join(failures), file=sys.stderr)
        return 1
    print("性能基线通过")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
