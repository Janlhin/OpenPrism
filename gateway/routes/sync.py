"""缝 A 设备同步与 Git 同步端点。

内置旧审查防御：
- #186（网关版）：设备日志按 uid 隔离，日志目录 `<data>/sync/ledger/<uid>/<dev>.jsonl`，
  ingest 只读当前 uid 的日志；
- #45：dev 白名单校验，禁止路径分隔符、`..`、NUL 与越界路径，落盘前再做 resolve 兜底断言；
- #46：行结构契约校验（dev/plan_id/seq/ts/op/patch），非法行隔离计数、不进入归并重放；
- #83：同一 uid 的 ingest 全程持锁串行，读-追加-重建投影不与并发请求交错；
- #55：每次 ingest 后按 (ts, dev, seq) 归并序**全量重建**该 uid 投影（单事务），
  迟到旧事件不会覆盖新状态，增量与全量收敛；
- #36：apply 回灌校验 `openprism-sync.json.uid` 与登录 uid 一致，导入行一律归属当前 uid，
  绝不改写他人数据；
- #40：apply 全程单事务，任一行非法即整体回滚，不留半导入状态。
"""

from __future__ import annotations

import json
import os
import re
import shutil
import sqlite3
import subprocess
import threading
import uuid
from pathlib import Path
from typing import Any

from ..db import GatewayDB, now_ms
from . import crypto
from .handlers import Context, RouteError

DEV_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")
UID_DIR_RE = re.compile(r"^[A-Za-z0-9_-]{1,128}$")
OPS = frozenset({"append", "patch", "void"})
MAX_ENTRIES_PER_INGEST = 1000
SYNC_FILE_NAME = "openprism-sync.json"
GIT_TIMEOUT_S = 60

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
    if entry.get("op") not in OPS:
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


def _read_uid_ledger(data_dir: Path, uid: str) -> tuple[list[dict[str, Any]], int]:
    """读取该 uid 全部设备日志；坏行隔离计数，绝不进入归并重放（#46）。"""
    base = ledger_dir(data_dir, uid)
    entries: list[dict[str, Any]] = []
    skipped = 0
    if not base.is_dir():
        return entries, skipped
    for log_path in sorted(base.glob("*.jsonl")):
        entry_dev = log_path.stem
        if not DEV_RE.match(entry_dev):
            continue
        for line in log_path.read_text(encoding="utf-8", errors="replace").splitlines():
            line = line.strip()
            if not line:
                continue
            try:
                parsed = json.loads(line)
            except ValueError:
                skipped += 1
                continue
            if is_valid_entry(parsed, entry_dev):
                entries.append(parsed)
            else:
                skipped += 1
    return entries, skipped


def _rebuild_projection(db: GatewayDB, uid: str, data_dir: Path) -> dict[str, int]:
    """按 (ts, dev, seq) 归并序全量重建投影（#55：与批次划分无关地收敛），单事务（#40）。

    void 行不直接改投影状态（审计在日志里）；append/patch 折叠出计划最新状态。
    """
    entries, skipped = _read_uid_ledger(data_dir, uid)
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
    with db.transaction() as conn:
        conn.execute("DELETE FROM gw_sync_plans WHERE uid = ?", (uid,))
        for plan_id, state in plans.items():
            conn.execute(
                "INSERT OR REPLACE INTO gw_sync_plans (uid, plan_id, title, status, payload_json, updated_ts)"
                " VALUES (?, ?, ?, ?, ?, ?)",
                (uid, plan_id, state["title"], state["status"],
                 json.dumps(state["patch"], ensure_ascii=False), now_ms()),
            )
    return {"plans": len(plans), "skipped": skipped}


def post_sync_ingest(ctx: Context) -> tuple[int, dict[str, Any]]:
    dev = assert_dev(str(ctx.body.get("dev") or ""))
    entries = ctx.body.get("entries")
    if not isinstance(entries, list) or len(entries) > MAX_ENTRIES_PER_INGEST:
        raise RouteError(400, f"entries 必须是数组且 ≤{MAX_ENTRIES_PER_INGEST} 条", "INVALID_ARGUMENT")
    data_dir: Path = ctx.deps.config.data_dir
    base = ledger_dir(data_dir, ctx.uid)
    with _uid_lock(ctx.uid):  # #83：整个读-追加-重放串行
        valid: list[dict[str, Any]] = []
        rejected = 0
        for entry in entries:
            if is_valid_entry(entry, dev):  # #46：落盘前校验完整结构
                valid.append(entry)
            else:
                rejected += 1
        if valid:
            base.mkdir(parents=True, exist_ok=True)
            log_path = (base / f"{dev}.jsonl").resolve()
            if not log_path.is_relative_to(base.resolve()):  # #45：路径兜底断言
                raise RouteError(400, "dev 越出日志目录", "INVALID_ARGUMENT")
            with log_path.open("a", encoding="utf-8") as fh:
                for entry in valid:
                    fh.write(json.dumps(entry, ensure_ascii=False, separators=(",", ":")) + "\n")
        result = _rebuild_projection(ctx.deps.db, ctx.uid, data_dir)
    return 200, {"ok": True, "applied": len(valid), "rejected": rejected,
                 "skipped": result["skipped"], "plans": result["plans"]}


def get_sync_plans(ctx: Context) -> tuple[int, dict[str, Any]]:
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


def _assert_safe_remote_row(row: dict[str, Any]) -> None:
    """git 参数注入防御：远端 name/url/branch 以 ``-`` 开头会被 git 解析为选项
    （如 ``--upload-pack=<命令>``），可达宿主机任意命令执行。入库时已拒，
    此处对历史行兜底，任何 git 使用前都必须先过这道断言。"""
    for field in ("name", "url", "branch"):
        value = str(row.get(field) or "")
        if value.startswith("-"):
            raise RouteError(400, f"远端 {field} 不合法（不允许以 - 开头）", "INVALID_ARGUMENT")


def _git(args: list[str], *, cwd: Path | None = None, timeout: int = GIT_TIMEOUT_S) -> str:
    exe = shutil.which("git")
    if exe is None:
        raise _GitFailure("git-missing", "本机未安装 Git")
    env = {**os.environ, "GIT_TERMINAL_PROMPT": "0", "LC_ALL": "C"}
    full = ["-c", "credential.helper="] + args  # 不读任何凭据助手，凭据只经 URL 临时注入
    try:
        proc = subprocess.run(  # noqa: S603 - 固定 argv，无 shell 拼接
            [exe, *full], cwd=None if cwd is None else str(cwd), capture_output=True, timeout=timeout, env=env,
        )
    except subprocess.TimeoutExpired as exc:
        raise _GitFailure("network", "git 操作超时") from exc
    except OSError as exc:
        raise _GitFailure("other", f"git 调用失败：{exc}") from exc
    if proc.returncode != 0:
        stderr = proc.stderr.decode("utf-8", errors="replace")
        raise _GitFailure(_classify_git_error(stderr), stderr.strip()[:400] or "git 命令失败")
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


def validate_repo_dir(raw: str, *, config_data_dir: Path | None = None) -> str:
    """仓库目录校验：绝对化、拒绝盘根与网关数据目录自身、拒绝 NUL。"""
    if not isinstance(raw, str) or not raw.strip():
        raise RouteError(400, "repoDir 必填", "INVALID_ARGUMENT")
    if "\x00" in raw:
        raise RouteError(400, "repoDir 含非法字符", "INVALID_ARGUMENT")
    path = Path(os.path.abspath(os.path.expanduser(raw.strip())))
    anchor = Path(path.anchor) if path.anchor else Path("/")
    if path == anchor:
        raise RouteError(400, "repoDir 不能是盘根目录", "INVALID_ARGUMENT")
    if config_data_dir is not None:
        try:
            if path == config_data_dir.resolve():
                raise RouteError(400, "repoDir 不能是网关数据目录", "INVALID_ARGUMENT")
        except OSError:
            pass
    return str(path)


def _repo_or_fail(settings: dict[str, Any]) -> Path:
    if not settings["repo_dir"]:
        raise RouteError(400, "尚未设置仓库目录", "SYNC_REPO_NOT_SET")
    repo = Path(settings["repo_dir"])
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
    repo = Path(settings["repo_dir"]) if settings["repo_dir"] else None
    branch = settings["branch"] or "main"
    dirty = False
    if repo is not None and repo.is_dir():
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
        fields["repo_dir"] = validate_repo_dir(raw, config_data_dir=ctx.deps.config.data_dir) if raw else ""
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


def _authenticated_url(db: GatewayDB, ctx: Context, row: dict[str, Any]) -> str:
    url = row["url"]
    if not url:
        raise RouteError(400, "远端未配置 URL", "INVALID_ARGUMENT")
    if not row["token_enc"] or not url.startswith("https://"):
        return url
    token = crypto.decrypt(row["token_enc"], ctx.master_key())
    rest = url[len("https://"):]
    user = row["auth_user"] or "oauth2"
    return f"https://{user}:{token}@{rest}"


def _record_remote_result(db: GatewayDB, uid: str, remote_id: str, ok: bool, error: str | None) -> None:
    with db.transaction() as conn:
        conn.execute(
            "UPDATE gw_sync_remotes SET last_ok = ?, last_ts = ?, last_error = ?, updated_ts = ? WHERE id = ? AND uid = ?",
            (1 if ok else 0, now_ms(), error, now_ms(), remote_id, uid),
        )


def _sync_result(ok: bool, error: str | None = None, reason: str | None = None) -> dict[str, Any]:
    result: dict[str, Any] = {"ok": ok}
    if error:
        result["error"] = error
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
    repo = _repo_or_fail(_settings_row(ctx.deps.db, ctx.uid))
    try:
        _git(args_builder(row, repo), cwd=repo)
    except _GitFailure as exc:
        _record_remote_result(ctx.deps.db, ctx.uid, row["id"], False, str(exc)[:400])
        return 200, _sync_result(False, str(exc), exc.reason)
    _record_remote_result(ctx.deps.db, ctx.uid, row["id"], True, None)
    return 200, _sync_result(True)


def post_sync_remote_test(ctx: Context) -> tuple[int, dict[str, Any]]:
    def build(row: dict[str, Any], repo: Path) -> list[str]:
        # ``--`` 分隔符：即使历史行漏过校验，url 也不会被解析为 git 选项
        return ["ls-remote", "--", _authenticated_url(ctx.deps.db, ctx, row)]
    return _run_remote_action(ctx, build)


def post_sync_remote_push(ctx: Context) -> tuple[int, dict[str, Any]]:
    force = bool(ctx.body.get("force"))
    if force and ctx.body.get("confirm") is not True:  # 强推必须显式确认
        raise RouteError(400, "强制推送需要 confirm", "INVALID_ARGUMENT")
    settings = _settings_row(ctx.deps.db, ctx.uid)
    branch = settings["branch"] or "main"

    def build(row: dict[str, Any], repo: Path) -> list[str]:
        head = _git(["rev-parse", "--abbrev-ref", "HEAD"], cwd=repo).strip() or "main"
        args = ["push", "--", _authenticated_url(ctx.deps.db, ctx, row), f"{head}:{row['branch'] or branch}"]
        if force:
            args.insert(1, "--force")
        return args
    return _run_remote_action(ctx, build)


def post_sync_commit(ctx: Context) -> tuple[int, dict[str, Any]]:
    settings = _settings_row(ctx.deps.db, ctx.uid)
    repo = _repo_or_fail(settings)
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
        return 200, {"ok": False, "reason": reason, "error": str(exc)[:400]}
    return 200, {"ok": True, "sha": sha, "files": files[:200]}


def post_sync_pull(ctx: Context) -> tuple[int, dict[str, Any]]:
    if ctx.body.get("confirm") is not True:
        raise RouteError(400, "拉取可能覆盖本机未提交改动，需要 confirm", "INVALID_ARGUMENT")
    remote_id = str(ctx.body.get("remoteId") or "").strip()
    settings = _settings_row(ctx.deps.db, ctx.uid)
    repo = _repo_or_fail(settings)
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
    try:
        url = _authenticated_url(ctx.deps.db, ctx, remote)
        settings_branch = settings["branch"] or "main"
        _git(["fetch", "--", url, remote["branch"] or settings_branch], cwd=repo, timeout=120)
        _git(["merge", "FETCH_HEAD", "--ff-only"], cwd=repo, timeout=60)
    except _GitFailure as exc:
        _record_remote_result(ctx.deps.db, ctx.uid, remote["id"], False, str(exc)[:400])
        return 200, _sync_result(False, str(exc), exc.reason)
    _record_remote_result(ctx.deps.db, ctx.uid, remote["id"], True, None)
    _save_settings(ctx.deps.db, ctx.uid, {"last_sync_ts": now_ms()})
    return 200, _sync_result(True)


# ── apply 回灌（#36/#40） ────────────────────────────────────
def _ts_or_now(value: Any) -> int:
    if value is None:
        return now_ms()
    if isinstance(value, bool) or not isinstance(value, (int, float)) or value != value:
        raise RouteError(400, "时间戳必须是数字", "INVALID_ARGUMENT")
    return int(value)


def post_sync_apply(ctx: Context) -> tuple[int, dict[str, Any]]:
    settings = _settings_row(ctx.deps.db, ctx.uid)
    repo = _repo_or_fail(settings)
    bundle_path = repo / SYNC_FILE_NAME
    if not bundle_path.is_file():
        raise RouteError(400, f"仓库缺少 {SYNC_FILE_NAME}，无法回灌", "SYNC_BUNDLE_MISSING")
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
            for table, rows in parsed.items():
                for row in rows:
                    row_id = row[id_fields.get(table, "id")]
                    if table == "plans":
                        conn.execute(
                            "INSERT OR REPLACE INTO plans (plan_id, uid, title, scope, due, status, done, details, meta_json, created_ts, updated_ts)"
                            " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                            (row_id, ctx.uid, str(row.get("title", "")), str(row.get("scope", "day")),
                             row.get("due"), str(row.get("status", "todo")), 1 if row.get("done") else 0,
                             row.get("details"), json.dumps(row.get("meta") or {}, ensure_ascii=False),
                             _ts_or_now(row.get("createdTs")), _ts_or_now(row.get("updatedTs"))),
                        )
                    elif table == "containers":
                        conn.execute(
                            "INSERT OR REPLACE INTO containers (container_id, uid, name, created_ts) VALUES (?, ?, ?, ?)",
                            (row_id, ctx.uid, str(row.get("name", "")), _ts_or_now(row.get("createdTs"))),
                        )
                    elif table == "conversations":
                        conn.execute(
                            "INSERT OR REPLACE INTO conversations (id, uid, title, pinned, scene, created_ts, updated_ts)"
                            " VALUES (?, ?, ?, ?, ?, ?, ?)",
                            (row_id, ctx.uid, str(row.get("title", "")), 1 if row.get("pinned") else 0,
                             row.get("scene"), _ts_or_now(row.get("createdTs")), _ts_or_now(row.get("updatedTs"))),
                        )
                        imported["conversations"] += 1
                    elif table == "tasks":
                        conn.execute(
                            "INSERT OR REPLACE INTO tasks (id, uid, title, instruction, trigger_json, enabled, created_ts, updated_ts)"
                            " VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                            (row_id, ctx.uid, str(row.get("title", "")), str(row.get("instruction", "")),
                             json.dumps(row.get("trigger") or {}, ensure_ascii=False),
                             1 if row.get("enabled", True) else 0,
                             _ts_or_now(row.get("createdTs")), _ts_or_now(row.get("updatedTs"))),
                        )
                        imported["tasks"] += 1
                    elif table == "memory_items":
                        conn.execute(
                            "INSERT OR REPLACE INTO memory_items (id, uid, kind, status, topic, content, importance, created_ts, updated_ts)"
                            " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                            (row_id, ctx.uid, str(row.get("kind", "note")), str(row.get("status", "active")),
                             str(row.get("topic", "")), str(row.get("content", "")), int(row.get("importance") or 0),
                             _ts_or_now(row.get("createdTs")), _ts_or_now(row.get("updatedTs"))),
                        )
                        imported["memoryItems"] += 1
                    elif table == "gw_widgets":
                        conn.execute(
                            "INSERT OR REPLACE INTO gw_widgets (id, uid, kind, title, payload_json, sort, created_ts, updated_ts)"
                            " VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                            (row_id, ctx.uid, str(row.get("kind", "note")), str(row.get("title", "")),
                             json.dumps(row.get("payload") or {}, ensure_ascii=False), int(row.get("sort") or 0),
                             _ts_or_now(row.get("createdTs")), _ts_or_now(row.get("updatedTs"))),
                        )
                    elif table == "gw_agents":
                        conn.execute(
                            "INSERT OR REPLACE INTO gw_agents (id, uid, name, persona, identity_json, binding_json, created_ts, updated_ts)"
                            " VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                            (row_id, ctx.uid, str(row.get("name", "")), str(row.get("persona", "")),
                             json.dumps(row.get("identity") or {}, ensure_ascii=False),
                             json.dumps(row.get("binding") or {"skills": [], "mcps": []}, ensure_ascii=False),
                             _ts_or_now(row.get("createdTs")), _ts_or_now(row.get("updatedTs"))),
                        )
            # 不可在此事务内再开 db.transaction()（SQLite 单写者会锁库）；last_sync_ts 在事务外落
    except sqlite3.IntegrityError as exc:
        raise RouteError(400, f"回灌数据违反约束，已整体回滚：{exc}", "INVALID_ARGUMENT") from exc
    _save_settings(ctx.deps.db, ctx.uid, {"last_sync_ts": now_ms()})
    return 200, {"ok": True, "imported": imported}
