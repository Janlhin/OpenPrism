"""自动发现并启动真实 rtc_http.py + 独立端口/数据目录的网关进程。

- 缝 B 脚本路径：环境变量 RTC_HTTP_SCRIPT，或默认 ../Rules_Todo_Cron/code/rtc_http.py
  （先按 cwd 解析，再按仓库根的父目录解析）。
- 脚本不存在时不使 CI 失败：抛出 ConformanceUnavailable，由 CLI 打印清晰跳过提示并返回 0。
- 收尾对两个子进程做 terminate -> wait -> kill/taskkill -> wait，确保无残留进程。
"""

from __future__ import annotations

import contextlib
import json
import os
import signal
import socket
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Mapping

REPO_ROOT = Path(__file__).resolve().parents[2]
DEFAULT_RTC_RELATIVE = Path("..") / "Rules_Todo_Cron" / "code" / "rtc_http.py"
DEFAULT_CONTRACT_VERSION = "1.0"
STARTUP_TIMEOUT = 20.0


class ConformanceUnavailable(RuntimeError):
    """真实 RTC 缝 B 脚本不可用（用于优雅跳过，不是测试失败）。"""


@dataclass(frozen=True)
class StackConfig:
    rtc_script: Path
    data_dir: Path
    rtc_url: str
    gateway_url: str
    contract_version: str = DEFAULT_CONTRACT_VERSION
    rtc_log: Path | None = None
    gateway_log: Path | None = None


def discover_rtc_script(
    environ: Mapping[str, str] | None = None,
    *,
    cwd: Path | None = None,
    repo_root: Path | None = None,
) -> Path | None:
    """返回真实 rtc_http.py 路径；找不到返回 None。

    RTC_HTTP_SCRIPT 显式指定但文件不存在时抛 ConformanceUnavailable，
    避免静默回退到错误脚本。
    """
    env = os.environ if environ is None else environ
    explicit = str(env.get("RTC_HTTP_SCRIPT") or "").strip()
    if explicit:
        candidate = Path(explicit).expanduser()
        if not candidate.is_file():
            raise ConformanceUnavailable(f"RTC_HTTP_SCRIPT 指向的文件不存在：{candidate}")
        return candidate.resolve()

    base_cwd = Path.cwd() if cwd is None else cwd
    base_repo = REPO_ROOT if repo_root is None else repo_root
    candidates = (
        base_cwd / DEFAULT_RTC_RELATIVE,
        base_repo.parent / "Rules_Todo_Cron" / "code" / "rtc_http.py",
        base_cwd / "Rules_Todo_Cron" / "code" / "rtc_http.py",
    )
    for candidate in candidates:
        resolved = candidate.resolve()
        if resolved.is_file():
            return resolved
    return None


def require_rtc_script(
    environ: Mapping[str, str] | None = None,
    *,
    cwd: Path | None = None,
    repo_root: Path | None = None,
) -> Path:
    script = discover_rtc_script(environ, cwd=cwd, repo_root=repo_root)
    if script is None:
        raise ConformanceUnavailable(skip_message())
    return script


def skip_message() -> str:
    return (
        "[conformance] 跳过：未找到真实 rtc_http.py（默认 ../Rules_Todo_Cron/code/rtc_http.py）。"
        "设置环境变量 RTC_HTTP_SCRIPT=<rtc_http.py 绝对路径> 后重跑即可启用真实缝 B conformance；"
        "本次跳过不视为失败。"
    )


def pick_free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


def _prepend_path(existing: str | None, addition: str) -> str:
    return addition if not existing else f"{addition}{os.pathsep}{existing}"


def _http_get(url: str, timeout: float = 1.0) -> tuple[int, dict[str, Any]]:
    with urllib.request.urlopen(url, timeout=timeout) as resp:
        return int(resp.status), json.loads(resp.read().decode("utf-8"))


def _wait_ready(
    url: str,
    proc: subprocess.Popen[bytes],
    log_path: Path | None,
    *,
    timeout: float = STARTUP_TIMEOUT,
    check: Any = None,
    poll_interval: float = 0.25,
    request_timeout: float = 2.0,
) -> dict[str, Any]:
    deadline = time.monotonic() + timeout
    last_error: str = ""
    while time.monotonic() < deadline:
        if proc.poll() is not None:
            tail = _log_tail(log_path)
            raise RuntimeError(f"进程提前退出（rc={proc.returncode}）: {tail}")
        try:
            status, payload = _http_get(url, timeout=request_timeout)
            if 200 <= status < 300 and (check is None or check(payload)):
                return payload
        except (urllib.error.URLError, TimeoutError, OSError, ValueError) as exc:
            last_error = str(exc)
        time.sleep(poll_interval)
    tail = _log_tail(log_path)
    raise RuntimeError(f"等待 {url} 就绪超时（{timeout}s）：{last_error} {tail}")


def _log_tail(path: Path | None, lines: int = 12) -> str:
    if path is None or not path.is_file():
        return ""
    try:
        text = path.read_text(encoding="utf-8", errors="replace").splitlines()
    except OSError:
        return ""
    return " | ".join(text[-lines:])


def _terminate(proc: subprocess.Popen[bytes] | None) -> None:
    if proc is None or proc.poll() is not None:
        return
    try:
        if os.name == "posix":
            with contextlib.suppress(ProcessLookupError, PermissionError):
                os.killpg(proc.pid, signal.SIGTERM)
        else:
            proc.terminate()
        proc.wait(timeout=5)
        return
    except (subprocess.TimeoutExpired, OSError):
        pass
    # Windows 下 python -m gateway 无子进程；仍用 taskkill /T 兜底防止孙进程残留。
    if os.name == "nt":
        with contextlib.suppress(OSError):
            subprocess.run(
                ["taskkill", "/T", "/F", "/PID", str(proc.pid)],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                check=False,
                timeout=10,
            )
        try:
            proc.wait(timeout=5)
            return
        except subprocess.TimeoutExpired:
            pass
    else:
        with contextlib.suppress(ProcessLookupError, PermissionError):
            os.killpg(proc.pid, signal.SIGKILL)
    with contextlib.suppress(OSError):
        proc.kill()
    with contextlib.suppress(subprocess.TimeoutExpired):
        proc.wait(timeout=5)


@dataclass
class ServiceStack:
    """隔离的 rtc_http.py + python -m gateway 进程栈。"""

    config: StackConfig
    rtc_process: subprocess.Popen[bytes]
    gateway_process: subprocess.Popen[bytes]
    _temp: tempfile.TemporaryDirectory[str] | None = field(default=None, repr=False)
    _closed: bool = False

    @property
    def rtc_url(self) -> str:
        return self.config.rtc_url

    @property
    def gateway_url(self) -> str:
        return self.config.gateway_url

    @property
    def data_dir(self) -> Path:
        return self.config.data_dir

    @property
    def rtc_script(self) -> Path:
        return self.config.rtc_script

    def workspace(self, uid: str) -> Path:
        return self.config.data_dir / "rtc" / uid

    def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        # 先停网关，避免它继续打已停止的 RTC；随后停 RTC。
        _terminate(self.gateway_process)
        _terminate(self.rtc_process)
        for proc in (self.gateway_process, self.rtc_process):
            for stream in (proc.stdout, proc.stderr, proc.stdin):
                if stream is not None:
                    with contextlib.suppress(OSError):
                        stream.close()
        if self._temp is not None:
            with contextlib.suppress(OSError):
                self._temp.cleanup()

    def __enter__(self) -> "ServiceStack":
        return self

    def __exit__(self, *args: object) -> None:
        self.close()


def start_stack(
    *,
    rtc_script: Path | str | None = None,
    data_dir: Path | str | None = None,
    environ: Mapping[str, str] | None = None,
    rtc_extra_env: Mapping[str, str] | None = None,
    gateway_extra_env: Mapping[str, str] | None = None,
    startup_timeout: float = STARTUP_TIMEOUT,
) -> ServiceStack:
    """启动真实缝 B 与 gateway 子进程；任何启动失败都会可靠回收已起进程与临时目录。"""
    env = os.environ if environ is None else environ
    script = (
        Path(rtc_script).expanduser().resolve()
        if rtc_script is not None
        else require_rtc_script(env)
    )
    if not script.is_file():
        raise ConformanceUnavailable(f"RTC_HTTP_SCRIPT 指向的文件不存在：{script}")

    temp: tempfile.TemporaryDirectory[str] | None = None
    if data_dir is None:
        temp = tempfile.TemporaryDirectory(prefix="op-conformance-")
        root = Path(temp.name).resolve()
    else:
        root = Path(data_dir).expanduser().resolve()
        root.mkdir(parents=True, exist_ok=True)
    logs = root / "logs"
    logs.mkdir(parents=True, exist_ok=True)
    rtc_log, gateway_log = logs / "rtc_http.log", logs / "gateway.log"

    rtc_port, gw_port = pick_free_port(), pick_free_port()
    rtc_url, gateway_url = f"http://127.0.0.1:{rtc_port}", f"http://127.0.0.1:{gw_port}"
    base_env = {k: v for k, v in env.items() if not k.startswith("OP_") and k != "RTC_HTTP_PORT"}
    rtc_env = {
        **base_env,
        "RTC_HTTP_HOST": "127.0.0.1",
        "RTC_HTTP_PORT": str(rtc_port),
        # RTC 侧 fail-closed 校验（Rules_Todo_Cron #387 起）：/rpc 要求 RTC_HTTP_ROOT，
        # 且所有 workspace（<dataDir>/rtc/<uid>）必须严格位于 ROOT 之内且 ≠ ROOT，
        # 故 ROOT 取 dataDir（即 root），不能取 rtc 目录本身。
        "RTC_HTTP_ROOT": str(root),
        "PYTHONPATH": _prepend_path(env.get("PYTHONPATH"), str(script.parent)),
        **(dict(rtc_extra_env) if rtc_extra_env else {}),
    }
    gateway_env = {
        **base_env,
        "OP_HOST": "127.0.0.1",
        "OP_PORT": str(gw_port),
        "OP_DATA": str(root),
        "RTC_HTTP_URL": rtc_url,
        "OP_CONTRACT_VERSION": DEFAULT_CONTRACT_VERSION,
        "OP_RTC_TIMEOUT": "60",
        "OP_IM_CHANNELS": "",
        "PYTHONPATH": _prepend_path(env.get("PYTHONPATH"), str(REPO_ROOT)),
        **(dict(gateway_extra_env) if gateway_extra_env else {}),
    }
    config = StackConfig(
        rtc_script=script,
        data_dir=root,
        rtc_url=rtc_url,
        gateway_url=gateway_url,
        rtc_log=rtc_log,
        gateway_log=gateway_log,
    )
    rtc_proc: subprocess.Popen[bytes] | None = None
    gw_proc: subprocess.Popen[bytes] | None = None
    try:
        with rtc_log.open("wb") as rtc_out, gateway_log.open("wb") as gw_out:
            rtc_proc = subprocess.Popen(
                [sys.executable, str(script)],
                env=rtc_env,
                cwd=str(script.parent),
                stdout=rtc_out,
                stderr=subprocess.STDOUT,
                start_new_session=os.name == "posix",
            )
            _wait_ready(
                f"{rtc_url}/health",
                rtc_proc,
                rtc_log,
                timeout=startup_timeout,
                check=lambda p: p.get("contractVersion") == DEFAULT_CONTRACT_VERSION,
            )
            gw_proc = subprocess.Popen(
                [sys.executable, "-m", "gateway"],
                env=gateway_env,
                cwd=str(REPO_ROOT),
                stdout=gw_out,
                stderr=subprocess.STDOUT,
                start_new_session=os.name == "posix",
            )
            # 就绪探测只用免 RTC 调用的 /api/health，避免高频轮询打满缝 B 串行锁；
            # 就绪后再做一次 checkRtc=1 验证缝 B 双向连通。
            _wait_ready(
                f"{gateway_url}/api/health",
                gw_proc,
                gateway_log,
                timeout=startup_timeout,
                check=lambda p: bool(p.get("ok")),
            )
        status, health = _http_get(f"{gateway_url}/api/health?checkRtc=1", timeout=30.0)
        if status != 200 or not health.get("rtc", {}).get("reachable"):
            raise RuntimeError(f"网关到缝 B 连通性检查失败: {status} {health}")
        stack = ServiceStack(config, rtc_proc, gw_proc, _temp=temp)
        temp = None  # 所有权移交 ServiceStack
        return stack
    except Exception:
        _terminate(gw_proc)
        _terminate(rtc_proc)
        if temp is not None:
            with contextlib.suppress(OSError):
                temp.cleanup()
        raise
