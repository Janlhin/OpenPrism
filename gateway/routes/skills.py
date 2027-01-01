"""缝 A 技能端点：注册表 + 安装队列 + 进度 SSE + 产物上限 + verifyGate + Docker 生命周期。

内置旧审查防御（缺陷即需求边界）：
- #41：同一 (uid, 技能名) 重复入队返回 409；进度条目复用（保留订阅者、仅清 history）；
- #42：依赖名先过白名单校验才进入任何验证流程，且全程不用 shell 拼接命令（subprocess 数组参数）；
- #43：下载与解压流式限幅——下载字节总量、单文件/总量/条目数上限在展开前逐条检查；
- #44：任何归档校验失败都以异常收敛为 400，不逃逸成未捕获异常；
- #70：产物扫描有数量/单文件/总字节上限；
- #77 / #32：所有 docker CLI 调用带超时，失败容器用独立短超时 `rm -f` 清理；原始错误只写服务端日志，
  对用户仅给可读中文摘要 + 稳定错误码，不泄漏路径/子进程输出；
- #205：SSE 客户端断连（BrokenPipe/ConnectionReset）立即终止推送并注销订阅者，另带心跳。
"""

from __future__ import annotations

import heapq
import io
import json
import os
import queue
import re
import shutil
import subprocess
import sys
import tarfile
import threading
import time
import uuid
import zipfile
from pathlib import Path
from typing import Any, Callable, Iterator
from urllib.request import Request

from ..db import GatewayDB, now_ms
from . import netguard
from .handlers import Context, RouteError

# ── 上限（缺陷 #43/#70 的防御常量） ──────────────────────────
MAX_ZIP_BYTES = 64 * 1024 * 1024          # 上传 ZIP 原始字节
MAX_DOWNLOAD_BYTES = 64 * 1024 * 1024     # 远端来源下载字节
MAX_FILE_BYTES = 32 * 1024 * 1024         # 归档单条目展开后大小
MAX_TOTAL_BYTES = 512 * 1024 * 1024       # 归档展开总量
MAX_ENTRIES = 20_000                      # 归档条目数
MAX_PASTE_BYTES = 256 * 1024              # 粘贴安装正文
MAX_PROGRESS_HISTORY = 500                # 进度 history 内存上限
MAX_FILE_LIST = 200                       # 文件清单单页上限（#363）
MAX_FILE_LIST_SCAN = 600                  # 文件清单单次请求目录项遍历预算（#363）

_DOCKER_TIMEOUTS = {
    "exists": 30,
    "run": 60,
    "cp": 120,
    "exec": 180,
    "commit": 120,
    "cleanup": 5,
}
_BASE_IMAGE = "openprism-skill-base:1"

# npm 包名白名单（#42：非法名字直接记为失败，绝不进入命令）
_NPM_NAME_RE = re.compile(r"^(@[a-z0-9][a-z0-9._-]*/)?[A-Za-z0-9][A-Za-z0-9._-]*$")
_PY_DEP_NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]*$")

_ARCHIVE_SUFFIXES = (".zip", ".tar", ".tar.gz", ".tgz")


class ArchiveError(ValueError):
    """归档校验失败（路径不安全/超限）：统一转 400。"""


class InstallError(Exception):
    """安装管线内可预期失败：转 failed 事件而非未捕获异常。"""


# ── 进度中枢（#41/#205 + 内存上限） ──────────────────────────
_TERMINATE = object()
MAX_HUB_ENTRIES = 512                # _entries LRU 上限（防历史安装无限堆积）
HUB_ENTRY_TTL_S = 3600.0             # 条目空闲淘汰 TTL
MAX_SUBSCRIBERS_PER_ENTRY = 64       # 单条目的订阅者上限
MAX_SUBSCRIBER_QUEUE = 64            # 订阅队列 maxsize：慢订阅者主动注销


class _ProgressEntry:
    def __init__(self) -> None:
        self.history: list[dict[str, Any]] = []
        self.subscribers: list[queue.Queue[Any]] = []
        self.lock = threading.Lock()
        self.last_touch = time.monotonic()


class ProgressHub:
    """安装进度：history + 订阅者广播；重复入队复用条目只清 history，不丢订阅者（#41）。

    内存有界：条目按 TTL/LRU 淘汰；订阅队列设 maxsize，满时注销慢订阅者；
    单条目订阅数设上限，防止 stalled SSE 客户端长期堆积（#205）。
    """

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._entries: dict[str, _ProgressEntry] = {}

    def _evict_locked(self) -> None:
        now = time.monotonic()
        expired = [k for k, e in self._entries.items() if now - e.last_touch > HUB_ENTRY_TTL_S]
        for key in expired:
            entry = self._entries.pop(key)
            with entry.lock:
                entry.subscribers.clear()
        while len(self._entries) > MAX_HUB_ENTRIES:
            key = min(self._entries, key=lambda k: self._entries[k].last_touch)
            entry = self._entries.pop(key)
            with entry.lock:
                entry.subscribers.clear()

    def _entry(self, key: str) -> _ProgressEntry:
        with self._lock:
            entry = self._entries.get(key)
            if entry is None:
                entry = _ProgressEntry()
                self._entries[key] = entry
            else:
                entry.last_touch = time.monotonic()
            self._evict_locked()  # 插入后再淘汰：保证 _entries 长度始终 ≤ 上限
            return entry

    def reset(self, key: str) -> None:
        """新一轮安装：复用条目、仅重置 history（#41）。"""
        entry = self._entry(key)
        with entry.lock:
            entry.history.clear()

    @staticmethod
    def _drop_slow(entry: _ProgressEntry, sub: queue.Queue[Any]) -> None:
        """队列已满：注销慢订阅者，绝不阻塞安装工作线程。"""
        with entry.lock:
            if sub in entry.subscribers:
                entry.subscribers.remove(sub)

    def emit(self, key: str, event: dict[str, Any]) -> None:
        entry = self._entry(key)
        with entry.lock:
            entry.history.append(event)
            del entry.history[:-MAX_PROGRESS_HISTORY]
            entry.last_touch = time.monotonic()
            subscribers = list(entry.subscribers)
        events = [dict(event)]
        if event.get("phase") in ("done", "failed"):
            events.append(_TERMINATE)
        for sub in subscribers:
            for item in events:
                try:
                    sub.put_nowait(item)
                except queue.Full:
                    self._drop_slow(entry, sub)
                    break

    def subscribe(self, key: str) -> queue.Queue[Any]:
        sub: queue.Queue[Any] = queue.Queue(maxsize=MAX_SUBSCRIBER_QUEUE)
        entry = self._entry(key)
        with entry.lock:
            if len(entry.subscribers) >= MAX_SUBSCRIBERS_PER_ENTRY:
                entry.subscribers.pop(0)  # 淘汰最早的订阅者，保持有界
            entry.subscribers.append(sub)
            entry.last_touch = time.monotonic()
        return sub

    def unsubscribe(self, key: str, sub: queue.Queue[Any]) -> None:
        with self._lock:
            entry = self._entries.get(key)
        if entry is None:
            return
        with entry.lock:
            if sub in entry.subscribers:
                entry.subscribers.remove(sub)

    def snapshot(self, key: str) -> list[dict[str, Any]]:
        entry = self._entry(key)
        with entry.lock:
            return list(entry.history)


HUB = ProgressHub()


# ── 安装队列（单工作线程串行链） ──────────────────────────────
class _Job:
    def __init__(self, uid: str, sid: str, *, db: GatewayDB, data_dir: Path) -> None:
        self.uid = uid
        self.sid = sid
        self.db = db
        self.data_dir = data_dir


class InstallQueue:
    """全局单工作线程：安装串行执行，绝不并发跑 docker。"""

    def __init__(self) -> None:
        self._jobs: queue.Queue[_Job] = queue.Queue()
        self._started = False
        self._lock = threading.Lock()

    def enqueue(self, job: _Job) -> None:
        with self._lock:
            if not self._started:
                thread = threading.Thread(target=self._worker, name="gw-skill-install", daemon=True)
                thread.start()
                self._started = True
        self._jobs.put(job)

    def _worker(self) -> None:
        while True:
            job = self._jobs.get()
            try:
                run_install_pipeline(job)
            except Exception as exc:  # noqa: BLE001 - 管线兜底：转 failed 事件
                # 详细异常只写服务端日志；对用户只给可读摘要 + 稳定错误码，不泄漏路径/子进程输出
                sys.stderr.write(f"[gateway] skill install pipeline failed: {exc!r}\n")
                message = "安装管线异常，请稍后重试（SKILL_INSTALL_FAILED）"
                HUB.emit(f"{job.uid}/{job.sid}", {
                    "percent": 100, "phase": "failed", "error": message,
                    "code": "SKILL_INSTALL_FAILED",
                })
                _mark_failed(job.db, job.uid, job.sid, message)


QUEUE = InstallQueue()


# ── 小工具 ───────────────────────────────────────────────────
def skill_dir(data_dir: Path, uid: str, sid: str) -> Path:
    return data_dir / "skills" / uid / sid


def _skill_row(db: GatewayDB, uid: str, sid: str) -> dict[str, Any] | None:
    with db.transaction() as conn:
        row = conn.execute("SELECT * FROM gw_skills WHERE id = ? AND uid = ?", (sid, uid)).fetchone()
        return dict(row) if row else None


def _update_skill(db: GatewayDB, uid: str, sid: str, patch: dict[str, Any]) -> None:
    allowed = {"status", "version", "enabled", "image_tag", "install_mode", "install_error", "body",
               "name", "description", "when_to_use"}
    fields = {k: v for k, v in patch.items() if k in allowed}
    if not fields:
        return
    assignments = ", ".join(f"{k} = ?" for k in fields)
    with db.transaction() as conn:
        conn.execute(
            f"UPDATE gw_skills SET {assignments}, updated_ts = ? WHERE id = ? AND uid = ?",
            (*(fields[k] for k in fields), now_ms(), sid, uid),
        )


def _mark_failed(db: GatewayDB, uid: str, sid: str, error: str) -> None:
    _update_skill(db, uid, sid, {"status": "failed", "install_error": error[:2000]})


def parse_frontmatter(content: str) -> tuple[dict[str, str], str]:
    """解析 SKILL.md frontmatter：name/description/when_to_use + 正文。"""
    meta: dict[str, str] = {}
    body = content
    if content.startswith("---"):
        end = content.find("\n---", 3)
        if end != -1:
            header = content[3:end]
            body = content[end + 4:].lstrip("\n")
            for line in header.splitlines():
                if ":" not in line:
                    continue
                key, _, value = line.partition(":")
                meta[key.strip().lower()] = value.strip()
    if "name" not in meta:
        for line in body.splitlines():
            if line.startswith("# "):
                meta["name"] = line[2:].strip()
                break
    return meta, body


def _emit(
    uid: str, sid: str, phase: str, percent: int, message: str = "", error: str = "", *, code: str = ""
) -> None:
    event: dict[str, Any] = {"phase": phase, "percent": percent}
    if message:
        event["message"] = message
    if error:
        event["error"] = error
    if code:
        event["code"] = code
    HUB.emit(f"{uid}/{sid}", event)


# ── 归档展开（#43/#44/#70：限幅先于落盘） ─────────────────────
def _safe_member_path(name: str) -> Path | None:
    normalized = name.replace("\\", "/")
    if not normalized or normalized.startswith("/") or ":" in normalized:
        return None
    parts = [p for p in normalized.split("/") if p not in ("", ".")]
    if not parts or any(p == ".." for p in parts):
        return None
    return Path(*parts)


def _precheck_entry_limit(name: str, size: int, state: dict[str, int]) -> None:
    """落盘前只读预检（不累加计数，避免与提交计数重复）。"""
    if size > MAX_FILE_BYTES:
        raise ArchiveError(f"归档条目过大：{name}")
    if state["total"] + size > MAX_TOTAL_BYTES:
        raise ArchiveError("归档展开总量超过上限")
    if state["count"] + 1 > MAX_ENTRIES:
        raise ArchiveError("归档条目数超过上限")


def _check_entry_limit(name: str, size: int, state: dict[str, int]) -> None:
    _precheck_entry_limit(name, size, state)
    state["total"] += size
    state["count"] += 1


def unpack_archive(data: bytes, dest: Path) -> list[str]:
    """把 zip/tar/tar.gz 展开到 dest；逐条目限幅，坏包抛 ArchiveError。"""
    dest.mkdir(parents=True, exist_ok=True)
    state = {"total": 0, "count": 0}
    names: list[str] = []

    def record(target: Path, size: int) -> None:
        names.append(str(target.relative_to(dest)).replace("\\", "/"))

    def write_member(member_path: Path, payload: bytes, mode: int = 0o600) -> None:
        _check_entry_limit(str(member_path), len(payload), state)
        full = dest / member_path
        full.parent.mkdir(parents=True, exist_ok=True)
        full.write_bytes(payload)
        os.chmod(full, mode)
        record(full, len(payload))

    if zipfile.is_zipfile(io.BytesIO(data)):
        with zipfile.ZipFile(io.BytesIO(data)) as zf:
            for info in zf.infolist():
                member = _safe_member_path(info.filename)
                if member is None:
                    raise ArchiveError(f"归档包含不安全路径：{info.filename}")
                if info.is_dir():
                    continue
                _precheck_entry_limit(info.filename, info.file_size, state)  # 展开前拒绝（#43）
                # 分块解压限幅：绝不把条目一次性读进内存（zip bomb 防御，与 tar 分支同标准），
                # 边解压边落盘、64KB 分块、累计超 MAX_FILE_BYTES 即拒；
                # 伪造头/CRC 损坏统一收敛为 ArchiveError（原 BadZipFile 会逃逸成 500）
                full = dest / member
                full.parent.mkdir(parents=True, exist_ok=True)
                written = 0
                try:
                    with zf.open(info) as src, open(full, "wb") as out:
                        while True:
                            chunk = src.read(64 * 1024)
                            if not chunk:
                                break
                            written += len(chunk)
                            if written > MAX_FILE_BYTES:
                                raise ArchiveError(f"归档条目过大：{info.filename}")
                            out.write(chunk)
                except zipfile.BadZipFile as exc:
                    raise ArchiveError(f"归档条目损坏：{info.filename}") from exc
                os.chmod(full, 0o600)
                _check_entry_limit(str(member), written, state)
                record(full, written)
    else:
        try:
            with tarfile.open(fileobj=io.BytesIO(data), mode="r:*") as tf:
                for member in tf.getmembers():
                    target = _safe_member_path(member.name)
                    if target is None:
                        raise ArchiveError(f"归档包含不安全路径：{member.name}")
                    if not member.isfile():
                        raise ArchiveError(f"归档包含非常规成员：{member.name}")
                    _precheck_entry_limit(member.name, member.size, state)  # 展开前拒绝（#43）
                    extracted = tf.extractfile(member)
                    if extracted is None:
                        continue
                    # 与 zip 分支同标准：流式分块解压限幅，避免 tar bomb 全量入内存；
                    # 计数只在 write_member 中累加一次（不再预检重复计数）
                    full = dest / target
                    full.parent.mkdir(parents=True, exist_ok=True)
                    written = 0
                    with extracted as src, open(full, "wb") as out:
                        while True:
                            chunk = src.read(64 * 1024)
                            if not chunk:
                                break
                            written += len(chunk)
                            if written > MAX_FILE_BYTES:
                                raise ArchiveError(f"归档条目过大：{member.name}")
                            out.write(chunk)
                    os.chmod(full, 0o600)
                    _check_entry_limit(member.name, written, state)
                    record(full, written)
        except tarfile.TarError as exc:
            raise ArchiveError(f"归档无法解析：{exc}") from exc
    return names


def fetch_archive(url: str) -> bytes:
    """受限下载：先过共享 netguard SSRF 校验（http(s) 白名单 + 凭据/内网/本机拒绝 +
    DNS 解析后逐 IP 校验），再经禁重定向 opener 下载，总量 MAX_DOWNLOAD_BYTES（#43）。
    失败信息不回传底层异常细节，避免成为内网拓扑探测预言机。"""
    url = netguard.validate_url(url)  # SSRF：内网/本机目标直接 400，不发任何请求
    try:
        with netguard.OPENER.open(Request(url, headers={"User-Agent": "OpenPrismGateway"}), timeout=60) as resp:
            chunks: list[bytes] = []
            total = 0
            while True:
                chunk = resp.read(256 * 1024)
                if not chunk:
                    break
                total += len(chunk)
                if total > MAX_DOWNLOAD_BYTES:
                    raise RouteError(400, "来源包超过下载上限", "ARCHIVE_TOO_LARGE")
                chunks.append(chunk)
    except RouteError:
        raise
    except netguard.RedirectBlocked as exc:
        raise RouteError(400, "来源重定向已拒绝", "INVALID_ARGUMENT") from exc
    except Exception:  # noqa: BLE001 - 网络失败统一 400，不外泄异常细节
        raise RouteError(400, "来源下载失败（目标不可达或响应异常）", "SOURCE_UNREACHABLE")
    return b"".join(chunks)


def _locate_skill_root(dest: Path) -> Path:
    """SKILL.md 可在根或唯一顶层目录。"""
    if (dest / "SKILL.md").is_file():
        return dest
    dirs = [p for p in dest.iterdir() if p.is_dir()]
    if len(dirs) == 1 and (dirs[0] / "SKILL.md").is_file():
        return dirs[0]
    raise ArchiveError("归档缺少 SKILL.md")


def validate_dependencies(root: Path) -> tuple[list[str], list[str]]:
    """verifyGate：依赖名白名单校验（#42）。返回 (合格名, 失败原因)。"""
    ok: list[str] = []
    failures: list[str] = []
    req = root / "requirements.txt"
    if req.is_file():
        for raw in req.read_text(encoding="utf-8", errors="replace").splitlines():
            line = raw.split("#", 1)[0].strip()
            if not line:
                continue
            name = re.split(r"[<>=~!\s\[]", line, 1)[0].strip()
            if _PY_DEP_NAME_RE.match(name):
                ok.append(name)
            else:
                failures.append(f"requirements.txt 依赖名不合规：{line[:120]}")
    pkg = root / "package.json"
    if pkg.is_file():
        try:
            parsed = json.loads(pkg.read_text(encoding="utf-8", errors="replace"))
        except ValueError:
            failures.append("package.json 不是合法 JSON")
            parsed = {}
        deps = {**(parsed.get("dependencies") or {}), **(parsed.get("devDependencies") or {})}
        for name in list(deps)[:50]:
            if _NPM_NAME_RE.match(str(name)):
                ok.append(str(name))
            else:
                failures.append(f"package.json 依赖名不合规：{str(name)[:120]}")
    return ok, failures


def verify_python_syntax(root: Path) -> list[str]:
    """本地校验降级：有语法错误的 .py 直接拒绝（旧 #32 的本地版）。"""
    errors: list[str] = []
    for py in sorted(root.rglob("*.py"))[:200]:
        try:
            compile(py.read_text(encoding="utf-8", errors="replace"), str(py), "exec")
        except SyntaxError as exc:
            errors.append(f"{py.relative_to(root)} 语法错误：{exc.msg}")
    return errors


# ── Docker 生命周期（#77/#32：全部带超时；无 docker 降级本地校验） ─
def _docker(args: list[str], *, timeout: int, input_bytes: bytes | None = None) -> subprocess.CompletedProcess[bytes] | None:
    exe = shutil.which("docker")
    if exe is None:
        return None
    try:
        return subprocess.run(
            [exe, *args], input=input_bytes, capture_output=True, timeout=timeout  # noqa: S603 - 固定 argv，无 shell
        )
    except subprocess.TimeoutExpired as exc:
        raise InstallError(f"docker {' '.join(args[:2])} 超时（{timeout}s）") from exc
    except OSError as exc:
        raise InstallError(f"docker 调用失败：{exc}") from exc


def _install_error_summary(exc: InstallError) -> tuple[str, str]:
    """InstallError → (稳定错误码, 可读中文摘要)；原始异常绝不回传用户。"""
    text = str(exc)
    if "超时" in text:
        return "SKILL_DOCKER_TIMEOUT", "安装环境执行超时，请稍后重试"
    if "基础镜像" in text:
        return "SKILL_BASE_IMAGE_MISSING", "安装环境未就绪，请联系管理员配置基础镜像"
    if "docker 调用失败" in text:
        return "SKILL_DOCKER_UNAVAILABLE", "安装环境不可用，请稍后重试"
    return "SKILL_INSTALL_FAILED", "技能安装失败，请稍后重试"


def run_install_pipeline(job: _Job) -> None:
    uid, sid = job.uid, job.sid
    root = skill_dir(job.data_dir, uid, sid)
    if not (root / "SKILL.md").is_file():
        _mark_failed(job.db, uid, sid, "技能目录缺少 SKILL.md")
        _emit(uid, sid, "failed", 100, error="技能目录缺少 SKILL.md")
        return

    docker_up = shutil.which("docker") is not None and os.environ.get("OP_SKILLS_DOCKER", "1") != "0"
    _emit(uid, sid, "container", 5, "启动安装环境" if docker_up else "无 Docker 环境，降级为本地校验")

    _emit(uid, sid, "verify", 70, "验证门：依赖名与脚本语法检查")
    dep_ok, dep_failures = validate_dependencies(root)
    syntax_errors = verify_python_syntax(root)
    if dep_failures or syntax_errors:
        error = "；".join(dep_failures + syntax_errors)[:2000]
        _mark_failed(job.db, uid, sid, error)
        _emit(uid, sid, "failed", 100, error=error)
        return

    if not docker_up:
        # 降级：本地校验通过即就绪，无沙箱镜像（响应与列表注明 installMode='local'）
        _update_skill(job.db, uid, sid, {"status": "ready", "install_mode": "local", "install_error": None})
        _emit(uid, sid, "done", 100, "本地校验通过（无 Docker，未固化沙箱镜像）")
        return

    cid = f"gw-skill-{sid[:8]}-{uid[:8]}"
    tag = f"gw-skill-{uid[:8]}-{sid[:8]}:1"
    container_up = False
    try:
        exists = _docker(["image", "inspect", _BASE_IMAGE], timeout=_DOCKER_TIMEOUTS["exists"])
        if exists is None or exists.returncode != 0:
            raise InstallError(f"基础镜像 {_BASE_IMAGE} 不存在，请先构建 deploy/skill-base.Dockerfile")
        started = _docker(
            ["run", "-d", "--name", cid, "--network=none", "--memory=512m", "--pids-limit=256",
             _BASE_IMAGE, "sleep", "600"],
            timeout=_DOCKER_TIMEOUTS["run"],
        )
        if started is None or started.returncode != 0:
            raise InstallError("安装容器启动失败")
        container_up = True
        _emit(uid, sid, "copyin", 25, "注入技能文件")
        copied = _docker(["cp", f"{root}/.", f"{cid}:/skill"], timeout=_DOCKER_TIMEOUTS["cp"])
        if copied is None or copied.returncode != 0:
            raise InstallError("技能文件注入失败")
        _emit(uid, sid, "agent", 50, "容器内复核依赖与脚本")
        checked = _docker(
            ["exec", cid, "python", "-c",
             "import pathlib,sys;"
             "[compile(p.read_text(),str(p),'exec') for p in pathlib.Path('/skill').rglob('*.py')]"],
            timeout=_DOCKER_TIMEOUTS["exec"],
        )
        if checked is None or checked.returncode != 0:
            raise InstallError("容器内验证未通过：脚本语法或依赖复核失败")
        _emit(uid, sid, "commit", 85, "固化技能镜像")
        committed = _docker(["commit", cid, tag], timeout=_DOCKER_TIMEOUTS["commit"])
        if committed is None or committed.returncode != 0:
            raise InstallError("技能镜像固化失败")
        _update_skill(job.db, uid, sid, {
            "status": "ready", "install_mode": "docker", "image_tag": tag, "install_error": None,
        })
        _emit(uid, sid, "done", 100, "安装完成（沙箱镜像已固化）")
    except InstallError as exc:
        # 详细异常只写服务端日志（#77）；对用户只给可读摘要 + 稳定错误码，不泄漏路径/子进程输出
        sys.stderr.write(f"[gateway] skill install failed: {exc!r}\n")
        code, summary = _install_error_summary(exc)
        message = f"{summary}（{code}）"
        _mark_failed(job.db, uid, sid, message)
        _emit(uid, sid, "failed", 100, error=message, code=code)
    finally:
        if container_up:
            # 独立短超时清理（#32）；原始失败信息仅写 stderr
            try:
                _docker(["rm", "-f", cid], timeout=_DOCKER_TIMEOUTS["cleanup"])
            except InstallError:
                pass


# ── HTTP 处理器 ──────────────────────────────────────────────
def _skill_view(row: dict[str, Any]) -> dict[str, Any]:
    return {
        "id": row["id"],
        "name": row["name"],
        "description": row["description"],
        "whenToUse": row["when_to_use"],
        "status": row["status"],
        "version": row["version"],
        "enabled": bool(row["enabled"]),
        "imageTag": row["image_tag"],
        "installMode": row["install_mode"],
        "installError": row["install_error"],
    }


def _create_skill_row(db: GatewayDB, uid: str, *, name: str, description: str, when_to_use: str,
                      body: str, status: str, install_mode: str) -> str:
    sid = uuid.uuid4().hex
    ts = now_ms()
    with db.transaction() as conn:
        conn.execute(
            """INSERT INTO gw_skills (id, uid, name, description, when_to_use, status, enabled,
               install_mode, body, created_ts, updated_ts)
               VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)""",
            (sid, uid, name, description, when_to_use, status, install_mode, body, ts, ts),
        )
    return sid


def get_skills(ctx: Context) -> tuple[int, dict[str, Any]]:
    with ctx.deps.db.transaction() as conn:
        rows = conn.execute("SELECT * FROM gw_skills WHERE uid = ? ORDER BY created_ts", (ctx.uid,)).fetchall()
    return 200, [_skill_view(dict(r)) for r in rows]


def post_skills(ctx: Context) -> tuple[int, dict[str, Any]]:
    """粘贴安装：纯提示词技能，无脚本环境。"""
    content = ctx.body.get("content")
    if not isinstance(content, str) or not content.strip():
        raise RouteError(400, "content 必填", "INVALID_ARGUMENT")
    if len(content.encode("utf-8")) > MAX_PASTE_BYTES:
        raise RouteError(400, "技能正文过大", "INVALID_ARGUMENT")
    meta, body = parse_frontmatter(content)
    name = meta.get("name") or ""
    if not name:
        raise RouteError(400, "技能缺少 name（frontmatter 或一级标题）", "INVALID_ARGUMENT")
    sid = _create_skill_row(ctx.deps.db, ctx.uid, name=name[:200],
                            description=meta.get("description", "")[:1024],
                            when_to_use=meta.get("when_to_use", "")[:1024],
                            body=content, status="ready", install_mode="local")
    row = _skill_row(ctx.deps.db, ctx.uid, sid)
    return 200, _skill_view(row or {})


def _queue_after_extract(ctx: Context, *, data: bytes, source_note: str) -> tuple[int, dict[str, Any]]:
    """解包（限幅，坏包 400）→ 建行 installing → 入队验证/固化管线。"""
    dest_root = ctx.deps.config.data_dir / "skills" / "_staging" / uuid.uuid4().hex
    try:
        unpack_archive(data, dest_root)
        root = _locate_skill_root(dest_root)
        meta, _ = parse_frontmatter((root / "SKILL.md").read_text(encoding="utf-8", errors="replace"))
        name = meta.get("name") or ""
        if not name:
            raise ArchiveError("SKILL.md 缺少 name")
        with ctx.deps.db.transaction() as conn:
            dup = conn.execute(
                "SELECT id, status FROM gw_skills WHERE uid = ? AND name = ? AND status = 'installing'",
                (ctx.uid, name),
            ).fetchone()
        if dup is not None:  # #41：同名安装中拒绝重复入队
            raise RouteError(409, "同名技能正在安装，请等待完成或稍后重试", "SKILL_INSTALL_IN_PROGRESS")
        sid = _create_skill_row(ctx.deps.db, ctx.uid, name=name[:200],
                                description=meta.get("description", "")[:1024],
                                when_to_use=meta.get("when_to_use", "")[:1024],
                                body=(root / "SKILL.md").read_text(encoding="utf-8", errors="replace")[:MAX_PASTE_BYTES * 4],
                                status="installing", install_mode="local")
        skill_root = skill_dir(ctx.deps.config.data_dir, ctx.uid, sid)
        if skill_root.exists():
            shutil.rmtree(skill_root)
        skill_root.parent.mkdir(parents=True, exist_ok=True)
        shutil.move(str(root), str(skill_root))
        HUB.reset(f"{ctx.uid}/{sid}")
        _emit(ctx.uid, sid, "container", 5, source_note)
        QUEUE.enqueue(_Job(ctx.uid, sid, db=ctx.deps.db, data_dir=ctx.deps.config.data_dir))
        return 200, {"id": sid}
    finally:
        if dest_root.exists():
            shutil.rmtree(dest_root, ignore_errors=True)


def post_skills_install(ctx: Context) -> tuple[int, dict[str, Any]]:
    source = ctx.body.get("source")
    if not isinstance(source, str) or not source.strip():
        raise RouteError(400, "source 必填", "INVALID_ARGUMENT")
    source = source.strip()
    if len(source) > 2048 or not source.lower().endswith(_ARCHIVE_SUFFIXES):
        raise RouteError(400, "source 需为 zip/tar 归档直链", "INVALID_ARGUMENT")
    data = fetch_archive(source)
    try:
        return _queue_after_extract(ctx, data=data, source_note=f"来源：{source[:200]}")
    except ArchiveError as exc:  # #43/#44：归档校验失败统一收敛为 400
        raise RouteError(400, str(exc), "INVALID_ARGUMENT") from exc


def install_zip_upload(uid: str, raw: bytes, content_type: str, deps: Context) -> tuple[int, dict[str, Any]]:
    """multipart 上传（app.py 预分发：body 为原始字节）。"""
    if len(raw) > MAX_ZIP_BYTES + (1 << 20):
        raise RouteError(413, "ZIP 过大", "BODY_TOO_LARGE")
    boundary_token = ""
    for part in content_type.split(";"):
        part = part.strip()
        if part.startswith("boundary="):
            boundary_token = part[len("boundary="):].strip('"')
    if not boundary_token:
        raise RouteError(400, "缺少 multipart boundary", "INVALID_ARGUMENT")
    delim = b"--" + boundary_token.encode("utf-8")
    payload: bytes | None = None
    for segment in raw.split(delim):
        if b"filename=" not in segment[:512]:
            continue
        head, _, body_part = segment.partition(b"\r\n\r\n")
        if not body_part:
            continue
        payload = body_part[: -len(b"\r\n")] if body_part.endswith(b"\r\n") else body_part
        break
    if payload is None or not payload:
        raise RouteError(400, "缺少 ZIP 文件字段", "INVALID_ARGUMENT")
    if len(payload) > MAX_ZIP_BYTES:
        raise RouteError(400, "ZIP 超过大小上限", "ARCHIVE_TOO_LARGE")
    try:
        return _queue_after_extract(deps, data=payload, source_note="来源：ZIP 上传")
    except ArchiveError as exc:  # #43/#44：归档校验失败统一收敛为 400
        raise RouteError(400, str(exc), "INVALID_ARGUMENT") from exc


def _require_own_skill(ctx: Context) -> dict[str, Any]:
    row = _skill_row(ctx.deps.db, ctx.uid, ctx.params.get("id", ""))
    if row is None:
        raise RouteError(404, "技能不存在", "NOT_FOUND")
    return row


def post_skill_retry(ctx: Context) -> tuple[int, dict[str, Any]]:
    row = _require_own_skill(ctx)
    if row["status"] == "installing":
        raise RouteError(409, "技能正在安装", "SKILL_INSTALL_IN_PROGRESS")
    _update_skill(ctx.deps.db, ctx.uid, row["id"], {"status": "installing", "install_error": None})
    HUB.reset(f"{ctx.uid}/{row['id']}")
    _emit(ctx.uid, row["id"], "container", 5, "重试安装")
    QUEUE.enqueue(_Job(ctx.uid, row["id"], db=ctx.deps.db, data_dir=ctx.deps.config.data_dir))
    return 200, {"id": row["id"]}


def post_skill_enable(ctx: Context) -> tuple[int, dict[str, Any]]:
    row = _require_own_skill(ctx)
    enabled = ctx.body.get("enabled")
    if not isinstance(enabled, bool):
        raise RouteError(400, "enabled 必须是布尔值", "INVALID_ARGUMENT")
    _update_skill(ctx.deps.db, ctx.uid, row["id"], {"enabled": 1 if enabled else 0})
    return 200, {"ok": True, "id": row["id"], "enabled": enabled}


def _query_int(ctx: Context, name: str, default: int, minimum: int, maximum: int | None = None) -> int:
    raw = ctx.q(name)
    if not raw:
        return default
    try:
        val = int(raw)
    except ValueError as exc:
        raise RouteError(400, f"{name} 必须是整数", "INVALID_ARGUMENT") from exc
    if val < minimum or (maximum is not None and val > maximum):
        raise RouteError(400, f"{name} 超出范围", "INVALID_ARGUMENT")
    return val


def _list_skill_files(root: Path, start: Path, offset: int, limit: int) -> tuple[list[str], bool]:
    """按 sorted(root.rglob('*')) 顺序惰性遍历 start 子树，返回 (页内文件相对路径, 是否提前停止)。

    最小堆按 normcase 后的相对路径分量排序（与 Path.__lt__ 一致）；每个目录只读到堆当前需要的条目，
    收集满 offset+limit 或耗尽 MAX_FILE_LIST_SCAN 预算即停，不整目录排序、不读无关子树。
    """
    rel_start = start.relative_to(root)
    heap: list[tuple[tuple[str, ...], os.DirEntry[str], Iterator[os.DirEntry[str]], Path]] = []
    scanners: list[Iterator[os.DirEntry[str]]] = []
    scanned = 0
    files: list[str] = []
    needed = offset + limit
    truncated = False

    def push(scanner: Iterator[os.DirEntry[str]], rel_dir: Path, entry: os.DirEntry[str]) -> bool:
        nonlocal scanned
        if scanned >= MAX_FILE_LIST_SCAN:
            return False
        scanned += 1
        key = tuple(os.path.normcase(p) for p in rel_dir.parts) + (os.path.normcase(entry.name),)
        heapq.heappush(heap, (key, entry, scanner, rel_dir))
        return True

    try:
        if start.is_dir():
            scanner = os.scandir(start)
            scanners.append(scanner)
            first = next(scanner, None)
            if first is not None:
                push(scanner, rel_start, first)
        while heap:
            if scanned >= MAX_FILE_LIST_SCAN:
                truncated = True
                break
            _, entry, scanner, rel_dir = heapq.heappop(heap)
            rel = (rel_dir / entry.name).as_posix()
            if entry.is_dir(follow_symlinks=False):
                sub = os.scandir(Path(entry.path))
                scanners.append(sub)
                sub_first = next(sub, None)
                if sub_first is not None and not push(sub, rel_dir / entry.name, sub_first):
                    truncated = True
                    break
            elif entry.is_file(follow_symlinks=False) and rel != "SKILL.md":
                if len(files) >= needed:
                    truncated = True
                    break
                files.append(rel)
            nxt = next(scanner, None)
            if nxt is not None and not push(scanner, rel_dir, nxt):
                truncated = True
                break
    finally:
        for scanner in scanners:
            scanner.close()
    return files[offset:], truncated


def get_skill_files(ctx: Context) -> tuple[int, dict[str, Any]]:
    row = _require_own_skill(ctx)
    root = skill_dir(ctx.deps.config.data_dir, ctx.uid, row["id"]).resolve()
    prefix = ctx.q("path").replace("\\", "/").strip("/")
    start = root
    if prefix:
        start = (root / prefix).resolve()
        if not start.is_relative_to(root):  # 路径穿越防御
            raise RouteError(400, "path 越出技能目录", "INVALID_ARGUMENT")
        cur = root
        for part in start.relative_to(root).parts:
            cur = cur / part
            if cur.is_symlink():  # 与文件清单排除符号链接的语义保持一致
                raise RouteError(400, "path 不允许符号链接", "INVALID_ARGUMENT")
        if not start.is_dir():
            raise RouteError(404, "目录不存在", "NOT_FOUND")
    limit = _query_int(ctx, "limit", MAX_FILE_LIST, 1, MAX_FILE_LIST)
    offset = _query_int(ctx, "offset", 0, 0)
    files, truncated = _list_skill_files(root, start, offset, limit)
    return 200, {"files": files, "limit": limit, "offset": offset, "truncated": truncated}


def get_skill_file(ctx: Context) -> tuple[int, dict[str, Any]]:
    row = _require_own_skill(ctx)
    rel = ctx.q("path")
    root = skill_dir(ctx.deps.config.data_dir, ctx.uid, row["id"]).resolve()
    target = (root / rel).resolve()
    if not target.is_relative_to(root):  # 路径穿越防御
        raise RouteError(400, "path 越出技能目录", "INVALID_ARGUMENT")
    if not target.is_file() or target.is_symlink():
        raise RouteError(404, "文件不存在", "NOT_FOUND")
    if target.stat().st_size > (4 << 20):
        raise RouteError(400, "文件过大，不支持在线预览", "INVALID_ARGUMENT")
    return 200, {"content": target.read_text(encoding="utf-8", errors="replace")}


def get_skill_body(ctx: Context) -> tuple[int, dict[str, Any]]:
    row = _require_own_skill(ctx)
    return 200, {"body": row["body"]}


def delete_skill(ctx: Context) -> tuple[int, dict[str, Any]]:
    row = _require_own_skill(ctx)
    with ctx.deps.db.transaction() as conn:
        conn.execute("DELETE FROM gw_skills WHERE id = ? AND uid = ?", (row["id"], ctx.uid))
    root = skill_dir(ctx.deps.config.data_dir, ctx.uid, row["id"])
    if root.exists():
        shutil.rmtree(root, ignore_errors=True)
    return 200, {"ok": True}


def progress_stream(
    uid: str, sid: str, db: GatewayDB, *, client_alive: Callable[[], bool] | None = None
) -> Iterator[str] | None:
    """SSE 事件流：无技能返回 None（404）；终态后结束；15s 心跳与断连检测（#205）。

    HTTP 层传入 client_alive 后每 1s 探测对端是否关闭，断连立即 return 注销订阅者，
    不等下一个 15s 心跳周期；无 client_alive 时保持原有 15s 超时心跳语义。
    """
    row = _skill_row(db, uid, sid)
    if row is None:
        return None
    key = f"{uid}/{sid}"
    history = HUB.snapshot(key)
    if row["status"] in ("ready", "failed") and not any(
        e.get("phase") in ("done", "failed") for e in history
    ):
        # 已终态但无历史进度（如粘贴安装/进程重启）：直接补发终态事件并关闭，避免 SSE 空等心跳
        terminal = {"phase": "done" if row["status"] == "ready" else "failed", "percent": 100}
        return iter([f"data: {json.dumps(terminal, ensure_ascii=False)}\n\n"])

    def gen() -> Iterator[str]:
        sub = HUB.subscribe(key)
        last_ping = time.monotonic()
        try:
            for event in HUB.snapshot(key):
                yield f"data: {json.dumps(event, ensure_ascii=False)}\n\n"
                if event.get("phase") in ("done", "failed"):
                    return
            while True:
                try:
                    item = sub.get(timeout=1.0 if client_alive is not None else 15.0)
                except queue.Empty:
                    if client_alive is not None and not client_alive():
                        return  # 断连立即注销订阅者（#205）
                    if client_alive is None or time.monotonic() - last_ping >= 15.0:
                        last_ping = time.monotonic()
                        yield ": ping\n\n"  # 心跳保活（#205）
                    continue
                if item is _TERMINATE:
                    return
                yield f"data: {json.dumps(item, ensure_ascii=False)}\n\n"
                if isinstance(item, dict) and item.get("phase") in ("done", "failed"):
                    return
        finally:
            HUB.unsubscribe(key, sub)  # #205：断连/终态都注销订阅者

    return gen()


def cleanup_stale_installs(db: GatewayDB, *, stale_ms: int = 6 * 3600 * 1000) -> int:
    """启动/巡检兜底：把长期卡在 installing 的技能标记失败（进程重启后的自愈）。"""
    cutoff = now_ms() - stale_ms
    with db.transaction() as conn:
        rows = conn.execute(
            "SELECT id, uid FROM gw_skills WHERE status = 'installing' AND updated_ts < ?", (cutoff,)
        ).fetchall()
        for row in rows:
            conn.execute(
                "UPDATE gw_skills SET status = 'failed', install_error = ?, updated_ts = ? WHERE id = ? AND uid = ?",
                ("安装超时（网关重启或管线停滞）", now_ms(), row["id"], row["uid"]),
            )
    return len(rows)
