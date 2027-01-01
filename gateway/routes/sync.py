"""缝 A 设备同步与 Git 同步端点。

内置旧审查防御：
- #186（网关版）：设备日志按 uid 隔离，日志目录 `<data>/sync/ledger/<uid>/<dev>.jsonl`，
  ingest 只读当前 uid 的日志；
- #45：dev 白名单校验，禁止路径分隔符、`..`、NUL 与越界路径，落盘前再做 resolve 兜底断言；
- #46：行结构契约校验（dev/plan_id/seq/ts/op/patch），非法行隔离计数、不进入归并重放；
- #83：同一 uid 的 ingest 全程持锁串行，读-追加-重建投影不与并发请求交错；
- #55：每次 ingest 后按 (ts, dev, seq) 归并序**全量重建**该 uid 投影（单事务），
  迟到旧事件不会覆盖新状态，增量与全量收敛；
- #36：apply 回灌校验 `openprism-sync.json.uid` 与登录 uid 一致，且逐行校验全局主键的既有归属，
  仅在当前 uid 名下插入/更新，绝不借他人记录 ID 删除或劫持其数据；
- #40：apply 全程单事务，任一行非法即整体回滚，不留半导入状态。
"""

from __future__ import annotations

import base64
import json
import os
import re
import shutil
import sqlite3
import subprocess
import sys
import threading
import urllib.parse
import uuid
from pathlib import Path
from typing import Any, Iterable

from ..db import GatewayDB, now_ms
from . import crypto, netguard
from .handlers import Context, RouteError

DEV_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")
UID_DIR_RE = re.compile(r"^[A-Za-z0-9_-]{1,128}$")
OPS = frozenset({"append", "patch", "void"})
MAX_ENTRIES_PER_INGEST = 1000
MAX_APPLY_BUNDLE_BYTES = 8 * 1024 * 1024  # 回灌 JSON 体积上限（先限文件再解析）
SYNC_FILE_NAME = "openprism-sync.json"
GIT_TIMEOUT_S = 60
ALLOWED_GIT_SCHEMES = frozenset({"http", "https"})
APPLY_PRIMARY_KEYS = {"plans": "plan_id", "containers": "container_id"}

_INGEST_LOCKS: dict[str, threading.Lock] = {}
_INGEST_LOCKS_GUARD = threading.Lock()


def _uid_lock(uid: str) -> threading.Lock:  # #83：按 uid 串行化
    with _INGEST_LOCKS_GUARD:
        lock = _INGEST_LOCKS.get(uid)
        if lock is None:
            lock = threading.Lock()
            _INGEST_LOCKS[uid] = lock
        return lock


# ── 设备日志（#186/#45/#46） ─────────────────────────────────
def assert_dev(dev: str) -> str:
    if not isinstance(dev, str):
        raise RouteError(400, "dev 必须是字符串", "INVALID_ARGUMENT")
    dev = dev.strip()
    if not dev or not DEV_RE.match(dev) or dev in (".", ".."):
        raise RouteError(400, "dev 只允许 [A-Za-z0-9._-] 且不以点开头，长度 ≤64", "INVALID_ARGUMENT")
    return dev


def ledger_dir(data_dir: Path, uid: str) -> Path:
    if not UID_DIR_RE.match(uid):  # 双保险：uid 本身必须是安全目录名
        raise RouteError(400, "uid 不合法", "INVALID_ARGUMENT")
    return data_dir / "sync" / "ledger" / uid


def is_valid_entry(entry: Any, dev: str) -> bool:  # #46：行结构契约
    if not isinstance(entry, dict):
        return False
    if entry.get("dev") != dev or not isinstance(entry.get("plan_id"), str) or not entry["plan_id"]:
        return False
    seq = entry.get("seq")
    if isinstance(seq, bool) or not isinstance(seq, int) or seq < 0:
        return False
    ts = entry.get("ts")
    if isinstance(ts, bool) or not isinstance(ts, (int, float)):
        return False
    if not isinstance(entry.get("op"), str) or entry["op"] not in OPS:
        return False
    op = entry["op"]
    patch = entry.get("patch")
    if op in ("append", "patch"):
        if not isinstance(patch, dict):
            return False
        if op == "append" and (not isinstance(patch.get("title"), str) or not patch["title"]):
            return False
    else:  # void
        if not isinstance(entry.get("target_dev"), str) or not entry["target_dev"]:
            return False
        target_seq = entry.get("target_seq")
        if isinstance(target_seq, bool) or not isinstance(target_seq, int) or target_seq < 0:
            return False
    return True


def _pending_device(db: GatewayDB, uid: str) -> str | None:
    with db.transaction() as conn:
        row = conn.execute("SELECT dev FROM gw_sync_pending WHERE uid = ?", (uid,)).fetchone()
    return row[0] if row else None


def _read_uid_ledger(base: Path, pending_dev: str | None) -> tuple[list[dict[str, Any]], int]:
    """读取该 uid 全部设备日志；坏行隔离计数，绝不进入归并重放（#46）。"""
    entries: list[dict[str, Any]] = []
    skipped = 0
    if not base.is_dir():
        return entries, skipped
    for log_path in sorted(base.iterdir()):
        if log_path.suffix != ".jsonl":
            continue
        entry_dev = log_path.stem
        if not DEV_RE.match(entry_dev):
            continue
        # JSONL 只认 LF。逐行解码，截断的 UTF-8 不得影响下一行，标题里的 U+2028 也不是分隔符。
        recovering = entry_dev == pending_dev
        with log_path.open("r+b" if recovering else "rb") as fh:
            # 上次可能在 flush 和 fsync 之间中断。同步失败时保留标记，不能确认重试成功。
            if recovering:
                os.fsync(fh.fileno())
            for line in fh:
                if not line.strip():
                    continue
                try:
                    parsed = json.loads(line.decode("utf-8"))
                except (ValueError, RecursionError):
                    skipped += 1
                    continue
                if is_valid_entry(parsed, entry_dev):
                    entries.append(parsed)
                else:
                    skipped += 1
    return entries, skipped


def _rebuild_projection(db: GatewayDB, uid: str, entries: list[dict[str, Any]]) -> int:
    """按 (ts, dev, seq) 归并序全量重建投影（#55：与批次划分无关地收敛），单事务（#40）。

    void 行不直接改投影状态（审计在日志里）；append/patch 折叠出计划最新状态。
    """
    entries.sort(key=lambda e: (e["ts"], e["dev"], e["seq"]))
    plans: dict[str, dict[str, Any]] = {}
    for entry in entries:
        if entry["op"] == "void":
            continue
        plan_id = entry["plan_id"]
        state = plans.setdefault(plan_id, {"title": "", "status": "todo", "patch": {}})
        patch = entry["patch"]
        if entry["op"] == "append":
            state["title"] = str(patch.get("title", ""))
            state["status"] = str(patch.get("status", "todo"))
        state["patch"].update(patch)
        title = patch.get("title")
        if isinstance(title, str) and title:
            state["title"] = title
        if isinstance(patch.get("status"), str) and patch["status"]:
            state["status"] = patch["status"]
    with db.write_transaction() as conn:
        old_ids = {r[0] for r in conn.execute("SELECT plan_id FROM gw_sync_plans WHERE uid = ?", (uid,))}
        conn.executemany("DELETE FROM gw_sync_plans WHERE uid = ? AND plan_id = ?",
                         ((uid, pid) for pid in old_ids - plans.keys()))
        # 只更新内容变化的行，重试或中断恢复不能刷新未修改计划的 updatedTs。
        for plan_id, state in plans.items():
            conn.execute(
                """INSERT INTO gw_sync_plans (uid, plan_id, title, status, payload_json, updated_ts)
                   VALUES (?, ?, ?, ?, ?, ?)
                   ON CONFLICT(uid, plan_id) DO UPDATE SET
                     title=excluded.title, status=excluded.status, payload_json=excluded.payload_json,
                     updated_ts=excluded.updated_ts
                   WHERE title<>excluded.title OR status<>excluded.status OR payload_json<>excluded.payload_json""",
                (uid, plan_id, state["title"], state["status"],
                 json.dumps(state["patch"], ensure_ascii=False), now_ms()),
            )
        # 投影与恢复标记一起提交，进程退出不会留下半个投影。
        conn.execute("DELETE FROM gw_sync_pending WHERE uid = ?", (uid,))
    return len(plans)


def _check_retry(previous: dict[str, Any], entry: dict[str, Any]) -> None:
    # Python 认为 True == 1，但两者是不同的 JSON 值。字段顺序则不影响重试。
    if json.dumps(previous, sort_keys=True) != json.dumps(entry, sort_keys=True):
        raise RouteError(409, "同一设备序号对应不同内容", "SYNC_SEQUENCE_CONFLICT")


def post_sync_ingest(ctx: Context) -> tuple[int, dict[str, Any]]:
    dev = assert_dev(str(ctx.body.get("dev") or ""))
    entries = ctx.body.get("entries")
    if not isinstance(entries, list) or len(entries) > MAX_ENTRIES_PER_INGEST:
        raise RouteError(400, f"entries 必须是数组且 ≤{MAX_ENTRIES_PER_INGEST} 条", "INVALID_ARGUMENT")
    data_dir: Path = ctx.deps.config.data_dir
    base = ledger_dir(data_dir, ctx.uid)
    with _uid_lock(ctx.uid):  # #83：整个读-追加-重放串行
        history, skipped = _read_uid_ledger(base, _pending_device(ctx.deps.db, ctx.uid))
        # 重试只补缺行。先校验整个批次，避免序号冲突时已经写入前半批。
        fresh: dict[int, dict[str, Any]] = {}
        rejected = 0
        for entry in entries:
            if not is_valid_entry(entry, dev):
                rejected += 1
                continue
            seq = entry["seq"]
            if seq in fresh:
                _check_retry(fresh[seq], entry)
            else:
                fresh[seq] = entry
        stored = set()
        for old in history:
            if old["dev"] == dev and old["seq"] in fresh:
                _check_retry(old, fresh[old["seq"]])
                stored.add(old["seq"])
        for seq in stored:
            del fresh[seq]
        if fresh:
            base.mkdir(parents=True, exist_ok=True)
            log_path = (base / f"{dev}.jsonl").resolve()
            if not log_path.is_relative_to(base.resolve()):  # #45：路径兜底断言
                raise RouteError(400, "dev 越出日志目录", "INVALID_ARGUMENT")
            if log_path.name != f"{dev}.jsonl":
                raise RouteError(409, "设备日志文件名冲突", "SYNC_DEVICE_CONFLICT")
            # 先持久化恢复标记，再追加日志。每个 uid 串行写入，只有本次设备尚未同步。
            with ctx.deps.db.write_transaction() as conn:
                conn.execute("INSERT OR REPLACE INTO gw_sync_pending (uid, dev) VALUES (?, ?)", (ctx.uid, dev))
            with log_path.open("a+b") as fh:
                fh.seek(0, os.SEEK_END)
                if fh.tell():
                    fh.seek(-1, os.SEEK_END)
                    if fh.read(1) != b"\n":
                        fh.write(b"\n")  # 保留完整末行或残片，绝不把下一条拼到它后面。
                for entry in fresh.values():
                    fh.write((json.dumps(entry, ensure_ascii=False, separators=(",", ":")) + "\n").encode())
                fh.flush()
                os.fsync(fh.fileno())
            history.extend(fresh.values())
        plans = _rebuild_projection(ctx.deps.db, ctx.uid, history)
    return 200, {"ok": True, "applied": len(fresh), "rejected": rejected,
                 "skipped": skipped, "plans": plans}


def get_sync_plans(ctx: Context) -> tuple[int, dict[str, Any]]:
    with _uid_lock(ctx.uid):
        pending_dev = _pending_device(ctx.deps.db, ctx.uid)
        if pending_dev is not None:
            history, _ = _read_uid_ledger(ledger_dir(ctx.deps.config.data_dir, ctx.uid), pending_dev)
            _rebuild_projection(ctx.deps.db, ctx.uid, history)
    with ctx.deps.db.transaction() as conn:
        rows = conn.execute(
            "SELECT plan_id, title, status, payload_json, updated_ts FROM gw_sync_plans WHERE uid = ? ORDER BY plan_id",
            (ctx.uid,),
        ).fetchall()
    return 200, {"plans": [
        {"planId": r["plan_id"], "title": r["title"], "status": r["status"],
         "patch": json.loads(r["payload_json"]), "updatedTs": r["updated_ts"]}
        for r in rows
    ]}


# ── Git 同步（前端 SyncPanel 契约） ──────────────────────────
class _GitFailure(Exception):
    def __init__(self, reason: str, message: str) -> None:
        super().__init__(message)
        self.reason = reason


def _classify_git_error(stderr: str) -> str:
    low = stderr.lower()
    if "non-fast-forward" in low or "fetch first" in low or "rejected" in low:
        return "rejected"
    if "authentication" in low or "could not read username" in low or "403" in low or "401" in low:
        return "auth"
    if "not found" in low or "does not appear to be a git repository" in low:
        return "notfound"
    if "permission denied" in low or "pre-receive hook declined" in low or "insufficient permission" in low:
        return "write"
    if "could not resolve host" in low or "connection refused" in low or "timed out" in low or "network" in low:
        return "network"
    return "other"


def _sanitize_git_error(text: str, secrets: Iterable[str] = ()) -> str:
    """git stderr 脱敏：移除已知 token、URL userinfo 与 Basic 凭据后再回传/落库。"""
    out = str(text or "")
    for secret in secrets:
        if isinstance(secret, str) and len(secret) >= 4:
            out = out.replace(secret, "***")
    out = re.sub(r"(https?://)([^/\s:@]+):([^/\s@]+)@", r"\1\2:***@", out)
    out = re.sub(r"(?i)(authorization:\s*basic\s+)[A-Za-z0-9+/=]+", r"\1***", out)
    out = re.sub(r"(?i)(token|password|secret)=[^\s&'\"]+", r"\1=***", out)
    return out.strip()[:400]


def _assert_safe_remote_row(row: dict[str, Any]) -> None:
    """git 参数注入与远端 scheme 防御：name/url/branch 以 ``-`` 开头会被 git
    解析为选项（如 ``--upload-pack=<命令>``）；url 只收 http(s) 且不含内嵌凭据。
    入库时已拒，此处对历史行兜底，任何 git 使用前都必须先过这道断言。"""
    for field in ("name", "url", "branch"):
        value = str(row.get(field) or "")
        if value.startswith("-"):
            raise RouteError(400, f"远端 {field} 不合法（不允许以 - 开头）", "INVALID_ARGUMENT")
    url = str(row.get("url") or "")
    if url:
        _assert_safe_remote_url(url)


def _assert_safe_remote_url(url: str) -> None:
    parsed = urllib.parse.urlsplit(url)
    if parsed.scheme not in ALLOWED_GIT_SCHEMES or not parsed.netloc or parsed.username or parsed.password:
        raise RouteError(400, "url 仅允许不含凭据的 http(s) 地址", "INVALID_ARGUMENT")
    # git ls-remote/fetch/push 由服务端代发请求：必须过共享 netguard（含 DNS 全解析与 IP pinning 口径）
    netguard.validate_url(url)


def _git(
    args: list[str], *, cwd: Path | None = None, timeout: int = GIT_TIMEOUT_S,
    extra_env: dict[str, str] | None = None, secrets: Iterable[str] = (),
) -> str:
    exe = shutil.which("git")
    if exe is None:
        raise _GitFailure("git-missing", "本机未安装 Git")
    env = {
        **os.environ,
        "GIT_TERMINAL_PROMPT": "0",
        "LC_ALL": "C",
        "GIT_CONFIG_NOSYSTEM": "1",
        "GIT_CONFIG_GLOBAL": os.devnull,
    }
    if extra_env:
        env.update(extra_env)
    # 固定注入：禁用仓库级 fsmonitor / hooks / 外部协议与凭据助手，
    # 防恶意 .git/config 与 core.hooksPath 在网关进程内执行命令。
    static = [
        "-c", "core.fsmonitor=false",
        "-c", f"core.hooksPath={os.devnull}",
        "-c", "core.pager=cat",
        "-c", "protocol.ext.allow=never",
        "-c", "http.followRedirects=false",  # 防 Authorization extraHeader 被重定向外带
        "-c", "credential.helper=",
        "-c", "safe.directory=*",
    ]
    full = static + list(args)
    all_secrets = [s for s in secrets if isinstance(s, str) and s]
    if extra_env:
        all_secrets.extend(v for k, v in extra_env.items() if k.startswith("GIT_CONFIG_VALUE_"))
    try:
        proc = subprocess.run(  # noqa: S603 - 固定 argv，无 shell 拼接
            [exe, *full], cwd=None if cwd is None else str(cwd), capture_output=True, timeout=timeout, env=env,
        )
    except subprocess.TimeoutExpired as exc:
        raise _GitFailure("network", "git 操作超时") from exc
    except OSError as exc:
        raise _GitFailure("other", _sanitize_git_error(f"git 调用失败：{exc}", all_secrets)) from exc
    if proc.returncode != 0:
        stderr = proc.stderr.decode("utf-8", errors="replace")
        raise _GitFailure(
            _classify_git_error(stderr),
            _sanitize_git_error(stderr, all_secrets) or "git 命令失败",
        )
    return proc.stdout.decode("utf-8", errors="replace")


def _settings_row(db: GatewayDB, uid: str) -> dict[str, Any]:
    with db.transaction() as conn:
        row = conn.execute("SELECT * FROM gw_sync_settings WHERE uid = ?", (uid,)).fetchone()
    if row:
        return dict(row)
    return {"uid": uid, "repo_dir": "", "branch": "main", "author_name": "", "author_email": "",
            "enabled": 0, "last_sync_ts": None, "updated_ts": 0}


def _save_settings(db: GatewayDB, uid: str, fields: dict[str, Any]) -> None:
    allowed = {"repo_dir", "branch", "author_name", "author_email", "enabled", "last_sync_ts"}
    set_fields = {k: v for k, v in fields.items() if k in allowed}
    set_fields["updated_ts"] = now_ms()
    assignments = ", ".join(f"{k} = ?" for k in set_fields)
    with db.transaction() as conn:
        conn.execute(
            "INSERT OR IGNORE INTO gw_sync_settings (uid, repo_dir, branch, author_name, author_email, enabled, updated_ts)"
            " VALUES (?, '', 'main', '', '', 0, ?)",
            (uid, now_ms()),
        )
        conn.execute(
            f"UPDATE gw_sync_settings SET {assignments} WHERE uid = ?",
            (*[set_fields[k] for k in set_fields], uid),
        )


def _allowed_repo_root(data_dir: Path, uid: str) -> Path:
    """按 uid 隔离的仓库允许根：`<data>/sync/repos/<uid>`。"""
    if not UID_DIR_RE.match(uid):
        raise RouteError(400, "uid 不合法", "INVALID_ARGUMENT")
    return data_dir / "sync" / "repos" / uid


def validate_repo_dir(
    raw: str, *, config_data_dir: Path | None = None, uid: str | None = None
) -> str:
    """仓库目录校验：resolve 解析软链、拒绝路径中符号链接、拒绝盘根与数据目录，
    并限定在 uid 专属允许根内（防符号链接绕过与跨用户目录访问）。"""
    if not isinstance(raw, str) or not raw.strip():
        raise RouteError(400, "repoDir 必填", "INVALID_ARGUMENT")
    if "\x00" in raw:
        raise RouteError(400, "repoDir 含非法字符", "INVALID_ARGUMENT")
    expanded = Path(os.path.expanduser(raw.strip()))
    try:
        path = expanded.resolve(strict=False)
        anchor = Path(path.anchor) if path.anchor else Path("/")
        if path == anchor:
            raise RouteError(400, "repoDir 不能是盘根目录", "INVALID_ARGUMENT")
        if config_data_dir is not None:
            data_root = config_data_dir.resolve(strict=False)
            if path == data_root or path.is_relative_to(data_root / "sync" / "ledger"):
                raise RouteError(400, "repoDir 不能是网关数据目录", "INVALID_ARGUMENT")
            if uid is not None:
                allowed = _allowed_repo_root(config_data_dir, uid).resolve(strict=False)
                if not path.is_relative_to(allowed):
                    raise RouteError(400, "repoDir 必须位于当前用户的专属目录内", "INVALID_ARGUMENT")
                # 先查原始路径各级是否含软链（resolve 会把软链指向 allowed 内的成员洗白）
                for part in (expanded, *expanded.parents):
                    if part.is_symlink():
                        raise RouteError(400, "repoDir 不允许包含符号链接", "INVALID_ARGUMENT")
    except (OSError, RuntimeError) as exc:
        raise RouteError(400, "repoDir 不合法", "INVALID_ARGUMENT") from exc
    return str(path)


def _repo_or_fail(settings: dict[str, Any], ctx: Context) -> Path:
    if not settings["repo_dir"]:
        raise RouteError(400, "尚未设置仓库目录", "SYNC_REPO_NOT_SET")
    checked = validate_repo_dir(
        settings["repo_dir"], config_data_dir=ctx.deps.config.data_dir, uid=ctx.uid
    )
    repo = Path(checked)
    if not repo.is_dir():
        raise RouteError(400, "仓库目录不存在", "SYNC_REPO_NOT_FOUND")
    return repo


def _remote_row(db: GatewayDB, uid: str, remote_id: str) -> dict[str, Any] | None:
    with db.transaction() as conn:
        row = conn.execute("SELECT * FROM gw_sync_remotes WHERE id = ? AND uid = ?", (remote_id, uid)).fetchone()
    return dict(row) if row else None


def _remote_view(row: dict[str, Any]) -> dict[str, Any]:
    return {
        "id": row["id"], "name": row["name"], "url": row["url"], "branch": row["branch"],
        "authUser": row["auth_user"], "tokenLast4": "",
        "enabled": bool(row["enabled"]), "platform": row["platform"], "repoType": row["repo_type"],
        "lastOk": None if row["last_ok"] is None else bool(row["last_ok"]),
        "lastTs": row["last_ts"], "lastError": row["last_error"],
        "ahead": None, "behind": None, "hasUnpushed": False,
    }


def _remote_view_masked(db: GatewayDB, ctx: Context, row: dict[str, Any]) -> dict[str, Any]:
    view = _remote_view(row)
    if row["token_enc"]:
        try:
            token = crypto.decrypt(row["token_enc"], ctx.master_key())
            view["tokenLast4"] = token[-4:] if len(token) >= 4 else "****"
        except (ValueError, OSError):
            view["tokenLast4"] = "****"
    return view


def _with_remote_state(row: dict[str, Any], repo: Path) -> dict[str, Any]:
    """overview 补 ahead/behind/hasUnpushed（尽力而为，失败不拖垮整个响应）。"""
    view = _remote_view(row)
    if str(row["name"]).startswith("-") or str(row["branch"] or "").startswith("-"):
        return view  # 不安全历史行：跳过 rev-list 探测（防 git 参数注入）
    branch = row["branch"] or "main"
    try:
        parts = _git(["rev-list", "--left-right", "--count", f"{row['name']}/{branch}...HEAD"], cwd=repo, timeout=15).split()
        behind, ahead = int(parts[0]), int(parts[1])
        view["behind"], view["ahead"], view["hasUnpushed"] = behind, ahead, ahead > 0
    except (_GitFailure, ValueError, IndexError):
        pass
    return view


def get_sync_overview(ctx: Context) -> tuple[int, dict[str, Any]]:
    settings = _settings_row(ctx.deps.db, ctx.uid)
    with ctx.deps.db.transaction() as conn:
        rows = [dict(r) for r in conn.execute(
            "SELECT * FROM gw_sync_remotes WHERE uid = ? ORDER BY created_ts", (ctx.uid,)
        ).fetchall()]
    repo: Path | None = None
    if settings["repo_dir"]:
        try:
            repo = _repo_or_fail(settings, ctx)
        except RouteError:
            repo = None  # 历史非法 repoDir：只读展示设置，绝不执行 git
    branch = settings["branch"] or "main"
    dirty = False
    if repo is not None:
        try:
            _git(["rev-parse", "--git-dir"], cwd=repo, timeout=10)
            dirty = _git(["status", "--porcelain"], cwd=repo, timeout=10).strip() != ""
            remotes = [_with_remote_state(row, repo) for row in rows]
        except _GitFailure:
            remotes = [_remote_view(row) for row in rows]
    else:
        remotes = [_remote_view(row) for row in rows]
    return 200, {
        "enabled": bool(settings["enabled"]),
        "repoDir": settings["repo_dir"],
        "branch": branch,
        "dirty": dirty,
        "lastSyncTs": settings["last_sync_ts"],
        "authorName": settings["author_name"],
        "authorEmail": settings["author_email"],
        "remotes": remotes,
    }


def put_sync_settings(ctx: Context) -> tuple[int, dict[str, Any]]:
    settings = _settings_row(ctx.deps.db, ctx.uid)
    fields: dict[str, Any] = {}
    if "repoDir" in ctx.body:
        raw = str(ctx.body["repoDir"] or "").strip()
        fields["repo_dir"] = validate_repo_dir(
            raw, config_data_dir=ctx.deps.config.data_dir, uid=ctx.uid
        ) if raw else ""
    if "branch" in ctx.body:
        branch = str(ctx.body["branch"] or "").strip()
        if branch and (len(branch) > 120 or branch.startswith("-") or ".." in branch):
            raise RouteError(400, "branch 不合法", "INVALID_ARGUMENT")
        fields["branch"] = branch or "main"
    for key_in, key_db in (("authorName", "author_name"), ("authorEmail", "author_email")):
        if key_in in ctx.body:
            value = str(ctx.body[key_in] or "").strip()
            if len(value) > 200:
                raise RouteError(400, f"{key_in} 过长", "INVALID_ARGUMENT")
            fields[key_db] = value
    if "enabled" in ctx.body:
        if not isinstance(ctx.body["enabled"], bool):
            raise RouteError(400, "enabled 必须是布尔值", "INVALID_ARGUMENT")
        if ctx.body["enabled"] and not (fields.get("repo_dir") or settings["repo_dir"]):
            raise RouteError(400, "启用同步前需要先设置仓库目录", "INVALID_ARGUMENT")
        fields["enabled"] = 1 if ctx.body["enabled"] else 0
    _save_settings(ctx.deps.db, ctx.uid, fields)
    return 200, {"ok": True}


def list_sync_remotes(ctx: Context) -> tuple[int, dict[str, Any]]:
    with ctx.deps.db.transaction() as conn:
        rows = [dict(r) for r in conn.execute(
            "SELECT * FROM gw_sync_remotes WHERE uid = ? ORDER BY created_ts", (ctx.uid,)
        ).fetchall()]
    return 200, {"remotes": [_remote_view_masked(ctx.deps.db, ctx, row) for row in rows]}


_PLATFORMS = frozenset({"github", "gitlab", "huggingface"})
_REPO_TYPES = frozenset({"", "model", "dataset", "space"})


def post_sync_remote(ctx: Context) -> tuple[int, dict[str, Any]]:
    name = str(ctx.body.get("name") or "").strip()
    url = str(ctx.body.get("url") or "").strip()
    if not name:
        raise RouteError(400, "name 必填", "INVALID_ARGUMENT")
    if len(name) > 120:
        raise RouteError(400, "name 过长", "INVALID_ARGUMENT")
    if len(url) > 2048:
        raise RouteError(400, "url 过长", "INVALID_ARGUMENT")
    if name.startswith("-") or url.startswith("-"):
        raise RouteError(400, "name/url 不允许以 - 开头（防 git 参数注入）", "INVALID_ARGUMENT")
    if url:
        _assert_safe_remote_url(url)
    platform = str(ctx.body.get("platform") or "github")
    if platform not in _PLATFORMS:
        raise RouteError(400, "platform 不合法", "INVALID_ARGUMENT")
    repo_type = str(ctx.body.get("repoType") or "")
    if repo_type not in _REPO_TYPES:
        raise RouteError(400, "repoType 不合法", "INVALID_ARGUMENT")
    if platform == "huggingface":
        repo_type = repo_type or "model"
    else:
        repo_type = ""
    branch = str(ctx.body.get("branch") or "").strip()
    if branch and (len(branch) > 120 or branch.startswith("-")):
        raise RouteError(400, "branch 不合法", "INVALID_ARGUMENT")
    auth_user = str(ctx.body.get("authUser") or "").strip()[:200]
    enabled = ctx.body.get("enabled")
    if not isinstance(enabled, bool):
        raise RouteError(400, "enabled 必须是布尔值", "INVALID_ARGUMENT")
    token = str(ctx.body.get("token") or "").strip()
    if any(c in auth_user + token for c in ("\r", "\n")):
        raise RouteError(400, "authUser/token 不允许换行", "INVALID_ARGUMENT")

    remote_id = str(ctx.body.get("id") or "").strip()
    existing = _remote_row(ctx.deps.db, ctx.uid, remote_id) if remote_id else None
    if remote_id and existing is None:
        raise RouteError(404, "远端不存在", "NOT_FOUND")
    ts = now_ms()
    token_enc = crypto.encrypt(token, ctx.master_key()) if token else None
    with ctx.deps.db.transaction() as conn:
        if existing is None:
            remote_id = uuid.uuid4().hex
            conn.execute(
                """INSERT INTO gw_sync_remotes (id, uid, name, url, branch, auth_user, token_enc, enabled,
                   platform, repo_type, created_ts, updated_ts) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                (remote_id, ctx.uid, name, url, branch, auth_user, token_enc or "", 1 if enabled else 0,
                 platform, repo_type, ts, ts),
            )
        else:
            assignments = ["name = ?", "url = ?", "branch = ?", "auth_user = ?", "enabled = ?",
                           "platform = ?", "repo_type = ?", "updated_ts = ?"]
            values: list[Any] = [name, url, branch, auth_user, 1 if enabled else 0, platform, repo_type, ts]
            if token_enc is not None:  # Token 留空 = 不修改已存 Token
                assignments.append("token_enc = ?")
                values.append(token_enc)
            conn.execute(
                f"UPDATE gw_sync_remotes SET {', '.join(assignments)} WHERE id = ? AND uid = ?",
                (*values, remote_id, ctx.uid),
            )
    return 200, {"id": remote_id, "ok": True}


def delete_sync_remote(ctx: Context) -> tuple[int, dict[str, Any]]:
    row = _remote_row(ctx.deps.db, ctx.uid, ctx.params.get("id", ""))
    if row is None:
        raise RouteError(404, "远端不存在", "NOT_FOUND")
    with ctx.deps.db.transaction() as conn:
        conn.execute("DELETE FROM gw_sync_remotes WHERE id = ? AND uid = ?", (row["id"], ctx.uid))
    return 200, {"ok": True}


def _remote_token(db: GatewayDB, ctx: Context, row: dict[str, Any]) -> str:
    if not row["token_enc"]:
        return ""
    try:
        return str(crypto.decrypt(row["token_enc"], ctx.master_key()))
    except (ValueError, OSError):
        return ""


def _remote_auth_env(db: GatewayDB, ctx: Context, row: dict[str, Any]) -> dict[str, str]:
    """凭据经 git env config `http.extraHeader` 传递，绝不拼进 URL userinfo。"""
    url = str(row["url"] or "")
    if not url:
        raise RouteError(400, "远端未配置 URL", "INVALID_ARGUMENT")
    token = _remote_token(db, ctx, row)
    if not token or not url.startswith("https://"):
        return {}
    user = re.sub(r"[\r\n]", "", str(row["auth_user"] or "oauth2"))
    token = re.sub(r"[\r\n]", "", token)
    basic = base64.b64encode(f"{user}:{token}".encode("utf-8")).decode("ascii")
    return {
        "GIT_CONFIG_COUNT": "1",
        "GIT_CONFIG_KEY_0": "http.extraHeader",
        "GIT_CONFIG_VALUE_0": f"Authorization: Basic {basic}",
    }


def _record_remote_result(
    db: GatewayDB, uid: str, remote_id: str, ok: bool, error: str | None,
    *, secrets: Iterable[str] = (),
) -> None:
    clean = None if error is None else _sanitize_git_error(error, secrets)
    with db.transaction() as conn:
        conn.execute(
            "UPDATE gw_sync_remotes SET last_ok = ?, last_ts = ?, last_error = ?, updated_ts = ? WHERE id = ? AND uid = ?",
            (1 if ok else 0, now_ms(), clean, now_ms(), remote_id, uid),
        )


def _sync_result(
    ok: bool, error: str | None = None, reason: str | None = None, *, secrets: Iterable[str] = ()
) -> dict[str, Any]:
    result: dict[str, Any] = {"ok": ok}
    if error:
        result["error"] = _sanitize_git_error(error, secrets)
    if reason:
        result["reason"] = reason
    return result


def _run_remote_action(ctx: Context, args_builder) -> tuple[int, dict[str, Any]]:
    row = _remote_row(ctx.deps.db, ctx.uid, ctx.params.get("id", ""))
    if row is None:
        raise RouteError(404, "远端不存在", "NOT_FOUND")
    _assert_safe_remote_row(row)
    if not bool(row["enabled"]):
        return 200, _sync_result(False, "远端已停用", "other")
    repo = _repo_or_fail(_settings_row(ctx.deps.db, ctx.uid), ctx)
    auth_env = _remote_auth_env(ctx.deps.db, ctx, row)
    token = _remote_token(ctx.deps.db, ctx, row)
    try:
        _git(args_builder(row, repo), cwd=repo, extra_env=auth_env, secrets=(token,))
    except _GitFailure as exc:
        _record_remote_result(ctx.deps.db, ctx.uid, row["id"], False, str(exc), secrets=(token,))
        return 200, _sync_result(False, str(exc), exc.reason, secrets=(token,))
    _record_remote_result(ctx.deps.db, ctx.uid, row["id"], True, None)
    return 200, _sync_result(True)


def post_sync_remote_test(ctx: Context) -> tuple[int, dict[str, Any]]:
    def build(row: dict[str, Any], repo: Path) -> list[str]:
        # ``--`` 分隔符：即使历史行漏过校验，url 也不会被解析为 git 选项；凭据只走 extraHeader
        return ["ls-remote", "--", row["url"]]
    return _run_remote_action(ctx, build)


def post_sync_remote_push(ctx: Context) -> tuple[int, dict[str, Any]]:
    force = bool(ctx.body.get("force"))
    if force and ctx.body.get("confirm") is not True:  # 强推必须显式确认
        raise RouteError(400, "强制推送需要 confirm", "INVALID_ARGUMENT")
    settings = _settings_row(ctx.deps.db, ctx.uid)
    branch = settings["branch"] or "main"

    def build(row: dict[str, Any], repo: Path) -> list[str]:
        head = _git(["rev-parse", "--abbrev-ref", "HEAD"], cwd=repo).strip() or "main"
        args = ["push", "--", row["url"], f"{head}:{row['branch'] or branch}"]
        if force:
            args.insert(1, "--force")
        return args
    return _run_remote_action(ctx, build)


def post_sync_commit(ctx: Context) -> tuple[int, dict[str, Any]]:
    settings = _settings_row(ctx.deps.db, ctx.uid)
    repo = _repo_or_fail(settings, ctx)
    try:
        _git(["rev-parse", "--git-dir"], cwd=repo, timeout=10)
        _git(["add", "-A"], cwd=repo)
        files = [line for line in _git(["diff", "--cached", "--name-only"], cwd=repo).splitlines() if line.strip()]
        if not files:
            return 200, {"ok": True, "noChanges": True}
        name = settings["author_name"] or "OpenPrism"
        email = settings["author_email"] or "openprism@local"
        _git(["-c", f"user.name={name}", "-c", f"user.email={email}", "commit", "-m", "sync: gateway commit"], cwd=repo)
        sha = _git(["rev-parse", "HEAD"], cwd=repo).strip()
    except _GitFailure as exc:
        reason = "git-missing" if exc.reason == "git-missing" else "commit-failed"
        return 200, {"ok": False, "reason": reason, "error": _sanitize_git_error(str(exc))}
    return 200, {"ok": True, "sha": sha, "files": files[:200]}


def post_sync_pull(ctx: Context) -> tuple[int, dict[str, Any]]:
    if ctx.body.get("confirm") is not True:
        raise RouteError(400, "拉取可能覆盖本机未提交改动，需要 confirm", "INVALID_ARGUMENT")
    remote_id = str(ctx.body.get("remoteId") or "").strip()
    settings = _settings_row(ctx.deps.db, ctx.uid)
    repo = _repo_or_fail(settings, ctx)
    with ctx.deps.db.transaction() as conn:
        if remote_id:
            row = conn.execute(
                "SELECT * FROM gw_sync_remotes WHERE uid = ? AND id = ?", (ctx.uid, remote_id)
            ).fetchone()
        else:
            row = conn.execute(
                "SELECT * FROM gw_sync_remotes WHERE uid = ? AND enabled = 1 ORDER BY created_ts LIMIT 1",
                (ctx.uid,),
            ).fetchone()
    if row is None:
        return 200, _sync_result(False, "没有可用的启用远端", "other")
    remote = dict(row)
    _assert_safe_remote_row(remote)
    auth_env = _remote_auth_env(ctx.deps.db, ctx, remote)
    token = _remote_token(ctx.deps.db, ctx, remote)
    try:
        settings_branch = settings["branch"] or "main"
        _git(["fetch", "--", remote["url"], remote["branch"] or settings_branch],
             cwd=repo, timeout=120, extra_env=auth_env, secrets=(token,))
        _git(["merge", "FETCH_HEAD", "--ff-only"], cwd=repo, timeout=60)
    except _GitFailure as exc:
        _record_remote_result(ctx.deps.db, ctx.uid, remote["id"], False, str(exc), secrets=(token,))
        return 200, _sync_result(False, str(exc), exc.reason, secrets=(token,))
    _record_remote_result(ctx.deps.db, ctx.uid, remote["id"], True, None)
    _save_settings(ctx.deps.db, ctx.uid, {"last_sync_ts": now_ms()})
    return 200, _sync_result(True)


# ── apply 回灌（#36/#40 + 跨 uid 归属守卫） ──────────────────
def _ts_or_now(value: Any) -> int:
    if value is None:
        return now_ms()
    if isinstance(value, bool) or not isinstance(value, (int, float)) or value != value:
        raise RouteError(400, "时间戳必须是数字", "INVALID_ARGUMENT")
    return int(value)


def _upsert_owned(conn: sqlite3.Connection, table: str, pk: str, values: dict[str, Any]) -> None:
    """按全局主键 upsert，仅在已存在行归属当前 uid 时允许更新（双保险）。"""
    cols = list(values)
    assignments = ", ".join(f"{c} = excluded.{c}" for c in cols if c not in (pk, "uid"))
    sql = (
        f"INSERT INTO {table} ({', '.join(cols)}) VALUES ({', '.join('?' for _ in cols)})"
        f" ON CONFLICT({pk}) DO UPDATE SET {assignments} WHERE {table}.uid = excluded.uid"
    )
    conn.execute(sql, tuple(values[c] for c in cols))


def post_sync_apply(ctx: Context) -> tuple[int, dict[str, Any]]:
    settings = _settings_row(ctx.deps.db, ctx.uid)
    repo = _repo_or_fail(settings, ctx)
    bundle_path = repo / SYNC_FILE_NAME
    if not bundle_path.is_file():
        raise RouteError(400, f"仓库缺少 {SYNC_FILE_NAME}，无法回灌", "SYNC_BUNDLE_MISSING")
    if bundle_path.stat().st_size > MAX_APPLY_BUNDLE_BYTES:
        raise RouteError(400, f"{SYNC_FILE_NAME} 超过大小上限", "ARCHIVE_TOO_LARGE")
    try:
        bundle = json.loads(bundle_path.read_text(encoding="utf-8", errors="replace"))
    except ValueError as exc:
        raise RouteError(400, f"{SYNC_FILE_NAME} 不是合法 JSON", "INVALID_ARGUMENT") from exc
    if not isinstance(bundle, dict):
        raise RouteError(400, f"{SYNC_FILE_NAME} 必须是 JSON 对象", "INVALID_ARGUMENT")
    if str(bundle.get("uid") or "") != ctx.uid:  # #36：uid 归属守卫
        raise RouteError(403, "回灌包不属于当前用户，已拒绝", "SYNC_UID_MISMATCH")
    data = bundle["data"] if isinstance(bundle.get("data"), dict) else bundle

    # 先全量解析校验，再进事务写库（#40：中途失败整体回滚，不留半导入）
    table_map = {
        "plans": "plans", "containers": "containers", "conversations": "conversations",
        "tasks": "tasks", "memoryItems": "memory_items", "widgets": "gw_widgets", "agents": "gw_agents",
    }
    id_fields = {"plans": "planId", "containers": "containerId"}
    parsed: dict[str, list[dict[str, Any]]] = {}
    for key, table in table_map.items():
        rows = data.get(key)
        if rows is None:
            continue
        if not isinstance(rows, list):
            raise RouteError(400, f"{key} 必须是数组", "INVALID_ARGUMENT")
        if len(rows) > 10_000:
            raise RouteError(400, f"{key} 行数超过上限", "INVALID_ARGUMENT")
        id_field = id_fields.get(key, "id")
        bucket = parsed.setdefault(table, [])
        for raw_row in rows:
            if not isinstance(raw_row, dict):
                raise RouteError(400, f"{key} 行必须是对象", "INVALID_ARGUMENT")
            row_id = raw_row.get(id_field)
            if not isinstance(row_id, str) or not row_id:
                raise RouteError(400, f"{key} 行缺 {id_field}", "INVALID_ARGUMENT")
            bucket.append(raw_row)

    imported = {"conversations": 0, "tasks": 0, "taskRuns": 0, "memoryItems": 0, "topics": 0}
    try:
        with ctx.deps.db.transaction() as conn:  # 单事务：异常即 ROLLBACK（#40）
            # 写前归属校验：全局主键若已属于他人，整单 403 拒绝，绝不删除/劫持其记录
            for table, rows in parsed.items():
                pk = APPLY_PRIMARY_KEYS.get(table, "id")
                id_field = id_fields.get(table, "id")
                for row in rows:
                    existing = conn.execute(
                        f"SELECT uid FROM {table} WHERE {pk} = ?", (row[id_field],)
                    ).fetchone()
                    if existing is not None and existing["uid"] != ctx.uid:
                        raise RouteError(403, "回灌包含其他用户的数据记录，已拒绝", "SYNC_UID_CONFLICT")
            for table, rows in parsed.items():
                pk = APPLY_PRIMARY_KEYS.get(table, "id")
                id_field = id_fields.get(table, "id")
                for row in rows:
                    row_id = row[id_field]
                    if table == "plans":
                        values = {
                            "plan_id": row_id, "uid": ctx.uid, "title": str(row.get("title", "")),
                            "scope": str(row.get("scope", "day")), "due": row.get("due"),
                            "status": str(row.get("status", "todo")), "done": 1 if row.get("done") else 0,
                            "details": row.get("details"),
                            "meta_json": json.dumps(row.get("meta") or {}, ensure_ascii=False),
                            "created_ts": _ts_or_now(row.get("createdTs")),
                            "updated_ts": _ts_or_now(row.get("updatedTs")),
                        }
                    elif table == "containers":
                        values = {
                            "container_id": row_id, "uid": ctx.uid, "name": str(row.get("name", "")),
                            "created_ts": _ts_or_now(row.get("createdTs")),
                        }
                    elif table == "conversations":
                        values = {
                            "id": row_id, "uid": ctx.uid, "title": str(row.get("title", "")),
                            "pinned": 1 if row.get("pinned") else 0, "scene": row.get("scene"),
                            "created_ts": _ts_or_now(row.get("createdTs")),
                            "updated_ts": _ts_or_now(row.get("updatedTs")),
                        }
                        imported["conversations"] += 1
                    elif table == "tasks":
                        values = {
                            "id": row_id, "uid": ctx.uid, "title": str(row.get("title", "")),
                            "instruction": str(row.get("instruction", "")),
                            "trigger_json": json.dumps(row.get("trigger") or {}, ensure_ascii=False),
                            "enabled": 1 if row.get("enabled", True) else 0,
                            "created_ts": _ts_or_now(row.get("createdTs")),
                            "updated_ts": _ts_or_now(row.get("updatedTs")),
                        }
                        imported["tasks"] += 1
                    elif table == "memory_items":
                        values = {
                            "id": row_id, "uid": ctx.uid, "kind": str(row.get("kind", "note")),
                            "status": str(row.get("status", "active")), "topic": str(row.get("topic", "")),
                            "content": str(row.get("content", "")), "importance": int(row.get("importance") or 0),
                            "created_ts": _ts_or_now(row.get("createdTs")),
                            "updated_ts": _ts_or_now(row.get("updatedTs")),
                        }
                        imported["memoryItems"] += 1
                    elif table == "gw_widgets":
                        values = {
                            "id": row_id, "uid": ctx.uid, "kind": str(row.get("kind", "note")),
                            "title": str(row.get("title", "")),
                            "payload_json": json.dumps(row.get("payload") or {}, ensure_ascii=False),
                            "sort": int(row.get("sort") or 0),
                            "created_ts": _ts_or_now(row.get("createdTs")),
                            "updated_ts": _ts_or_now(row.get("updatedTs")),
                        }
                    else:  # gw_agents
                        values = {
                            "id": row_id, "uid": ctx.uid, "name": str(row.get("name", "")),
                            "persona": str(row.get("persona", "")),
                            "identity_json": json.dumps(row.get("identity") or {}, ensure_ascii=False),
                            "binding_json": json.dumps(row.get("binding") or {"skills": [], "mcps": []}, ensure_ascii=False),
                            "created_ts": _ts_or_now(row.get("createdTs")),
                            "updated_ts": _ts_or_now(row.get("updatedTs")),
                        }
                    _upsert_owned(conn, table, pk, values)
            # 不可在此事务内再开 db.transaction()（SQLite 单写者会锁库）；last_sync_ts 在事务外落
    except RouteError:
        raise
    except sqlite3.IntegrityError as exc:
        # 原始约束错误含表名/唯一键等内部结构，只写服务端日志；用户仅见固定文案与稳定错误码
        sys.stderr.write(f"[gateway] sync apply integrity error: {exc!r}\n")
        raise RouteError(400, "回灌数据违反约束，已整体回滚（SYNC_APPLY_CONSTRAINT）", "SYNC_APPLY_CONSTRAINT") from exc
    _save_settings(ctx.deps.db, ctx.uid, {"last_sync_ts": now_ms()})
    return 200, {"ok": True, "imported": imported}
