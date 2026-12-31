"""缝 A 回填（技能 / MCP / 设备同步）端点与防御点测试。

覆盖：skills 注册表/安装队列/上限/verifyGate/Docker 降级、MCP SSRF 校验与有界调用、
设备日志 uid 隔离/dev 校验/行结构校验/串行化/增量收敛、Git 同步设置与 apply 事务回灌。
"""

from __future__ import annotations

import hashlib
import io
import json
import os
import re
import struct
import subprocess
import tempfile
import time
import unittest
import zipfile
from pathlib import Path
from typing import Any
from unittest import mock

from gateway.config import GatewayConfig
from gateway.db import GatewayDB
from gateway.routes import dispatch
from gateway.routes import handlers as H
from gateway.routes import mcps as MCP
from gateway.routes import netguard
from gateway.routes import skills as SK
from gateway.routes import sync as SYNC
from gateway.routes.store import RouteStore
from gateway.rtc_client import RtcClient
from gateway.tests.helpers import MockRtcServer

UID1 = "user_alpha"
UID2 = "user_beta"


class SyncRoutesBaseTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.data = Path(self.tmp.name) / "data"
        self.data.mkdir(parents=True)
        self._prev_docker_env = os.environ.get("OP_SKILLS_DOCKER")
        os.environ["OP_SKILLS_DOCKER"] = "0"  # 单测无 docker 环境：走本地校验降级
        self.config = GatewayConfig(host="127.0.0.1", port=0, data_dir=self.data)
        self.db = GatewayDB(self.config.db_path)
        RouteStore(self.db)  # 幂等建扩展域表（gw_skills 等）
        self.mock = MockRtcServer()
        self.mock.__enter__()
        self.rtc = RtcClient(self.mock.url, data_dir=self.data)
        self.deps = {"db": self.db, "rtc": self.rtc, "config": self.config, "secret": "unit-test-secret"}
        for uid, name in ((UID1, "alice"), (UID2, "bob")):
            salt = hashlib.sha256(uid.encode()).hexdigest()[:32]
            self.db.insert_user(uid, name, salt, "hash", 1700000000000)

    def tearDown(self) -> None:
        self.mock.__exit__(None, None, None)
        if self._prev_docker_env is None:
            os.environ.pop("OP_SKILLS_DOCKER", None)
        else:
            os.environ["OP_SKILLS_DOCKER"] = self._prev_docker_env
        self.tmp.cleanup()

    def call(self, method: str, path: str, body: dict[str, Any] | None = None, *,
             uid: str | None = UID1, query: dict[str, list[str]] | None = None) -> tuple[int, Any]:
        return dispatch(method, path, query or {}, body or {}, uid, self.deps)  # type: ignore[return-value]

    def ctx(self, uid: str = UID1) -> Any:
        resolved = H.Deps.resolve(self.deps)
        return H.Context(uid=uid, method="POST", path="/api/skills/install-zip",
                         params={}, query={}, body={}, deps=resolved, store=RouteStore(self.db))

    def wait_terminal(self, sid: str, uid: str = UID1, *, timeout_s: float = 10.0) -> str:
        deadline = time.monotonic() + timeout_s
        while time.monotonic() < deadline:
            with self.db.transaction() as conn:
                row = conn.execute("SELECT status FROM gw_skills WHERE id = ? AND uid = ?", (sid, uid)).fetchone()
            if row and row["status"] in ("ready", "failed"):
                return row["status"]
            time.sleep(0.02)
        self.fail("安装未在时限内收敛")


def make_zip(files: dict[str, bytes]) -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as zf:
        for name, payload in files.items():
            zf.writestr(name, payload)
    return buf.getvalue()


def make_multipart(zip_bytes: bytes) -> bytes:
    """按前端 installSkillZip 的 multipart 形状包装。"""
    return (
        b"--x\r\nContent-Disposition: form-data; name=\"file\"; filename=\"skill.zip\"\r\n"
        b"Content-Type: application/zip\r\n\r\n" + zip_bytes + b"\r\n--x--\r\n"
    )


SKILL_MD = ("---\nname: demo-skill\ndescription: 演示技能\nwhen_to_use: 测试\n---\n\n# 正文\n").encode("utf-8")
GOOD_PY = b"VALUE = 1\n"
BAD_PY = b"def broken(:\n"


class SkillsEndpointsTest(SyncRoutesBaseTest):
    def test_paste_install_parse_and_lifecycle(self) -> None:
        status, skill = self.call("POST", "/api/skills", {"content": SKILL_MD.decode()})
        self.assertEqual(status, 200)
        self.assertEqual(skill["name"], "demo-skill")
        self.assertEqual(skill["status"], "ready")
        sid = skill["id"]
        status, listed = self.call("GET", "/api/skills")
        self.assertEqual(status, 200)
        self.assertEqual([s["id"] for s in listed], [sid])
        status, body = self.call("GET", f"/api/skills/{sid}/body")
        self.assertEqual(status, 200)
        self.assertIn("# 正文", body["body"])
        status, res = self.call("POST", f"/api/skills/{sid}/enable", {"enabled": False})
        self.assertEqual((status, res["enabled"]), (200, False))
        status, files = self.call("GET", f"/api/skills/{sid}/files")
        self.assertEqual((status, files["files"]), (200, []))
        status, res = self.call("DELETE", f"/api/skills/{sid}")
        self.assertEqual(status, 200)
        status, _ = self.call("GET", f"/api/skills/{sid}/body")
        self.assertEqual(status, 404)

    def test_paste_requires_name_and_content(self) -> None:
        self.assertEqual(self.call("POST", "/api/skills", {"content": ""})[0], 400)
        self.assertEqual(self.call("POST", "/api/skills", {"content": "无名字正文"})[0], 400)

    def test_zip_upload_install_local_verify(self) -> None:
        data = make_zip({"pkg/SKILL.md": SKILL_MD, "pkg/run.py": GOOD_PY})
        status, res = SK.install_zip_upload(UID1, make_multipart(data), "multipart/form-data; boundary=x", self.ctx())
        self.assertEqual(status, 200)
        sid = res["id"]
        self.assertEqual(self.wait_terminal(sid), "ready")
        status, files = self.call("GET", f"/api/skills/{sid}/files")
        self.assertEqual(files["files"], ["run.py"])
        status, view = self.call("GET", f"/api/skills/{sid}/body")
        self.assertEqual(status, 200)

    def test_zip_path_traversal_rejected(self) -> None:
        # zipfile 不允许绝对路径成员，用 tar 的场景由 unpack 的 tar 分支覆盖；这里构造 zip 内 ../ 由 writestr 可写
        data = make_zip({"SKILL.md": SKILL_MD, "../evil.txt": b"x"})
        with self.assertRaises(Exception) as caught:
            SK.install_zip_upload(UID1, make_multipart(data), "multipart/form-data; boundary=x", self.ctx())
        self.assertIn("不安全路径", str(caught.exception))

    def test_zip_oversized_entry_rejected_before_extract(self) -> None:
        big = b"\0" * (SK.MAX_FILE_BYTES + 1)
        data = make_zip({"SKILL.md": SKILL_MD, "big.bin": big})
        with self.assertRaises(H.RouteError) as caught:
            SK.install_zip_upload(UID1, make_multipart(data), "multipart/form-data; boundary=x", self.ctx())
        self.assertEqual(caught.exception.status, 400)

    def test_verify_gate_rejects_bad_python_and_bad_dep_names(self) -> None:
        data = make_zip({"SKILL.md": SKILL_MD, "bad.py": BAD_PY})
        status, res = SK.install_zip_upload(UID1, make_multipart(data), "multipart/form-data; boundary=x", self.ctx())
        sid = res["id"]
        self.assertEqual(self.wait_terminal(sid), "failed")
        with self.db.transaction() as conn:
            row = conn.execute("SELECT install_error FROM gw_skills WHERE id = ?", (sid,)).fetchone()
        self.assertIn("语法错误", row["install_error"])

    def test_verify_gate_rejects_invalid_npm_dep_name(self) -> None:
        pkg = json.dumps({"name": "x", "dependencies": {"$(touch /tmp/pwned)": "1.0.0"}}).encode()
        data = make_zip({"SKILL.md": SKILL_MD, "package.json": pkg})
        status, res = SK.install_zip_upload(UID1, make_multipart(data), "multipart/form-data; boundary=x", self.ctx())
        sid = res["id"]
        self.assertEqual(self.wait_terminal(sid), "failed")
        with self.db.transaction() as conn:
            row = conn.execute("SELECT install_error FROM gw_skills WHERE id = ?", (sid,)).fetchone()
        self.assertIn("依赖名不合规", row["install_error"])

    def test_duplicate_installing_name_rejected_409(self) -> None:  # #41
        ok = make_zip({"SKILL.md": SKILL_MD})
        status, res = SK.install_zip_upload(UID1, make_multipart(ok), "multipart/form-data; boundary=x", self.ctx())
        self.wait_terminal(res["id"])
        # 手工放一个 installing 同名行，模拟并发第二次安装
        with self.db.transaction() as conn:
            conn.execute(
                "INSERT INTO gw_skills (id, uid, name, status, created_ts, updated_ts) VALUES ('sid-dup', ?, 'demo-skill', 'installing', 1, 1)",
                (UID1,),
            )
        with self.assertRaises(H.RouteError) as caught:
            SK.install_zip_upload(UID1, make_multipart(ok), "multipart/form-data; boundary=x", self.ctx())
        self.assertEqual(caught.exception.status, 409)
        self.assertEqual(caught.exception.code, "SKILL_INSTALL_IN_PROGRESS")

    def test_install_url_requires_archive_link(self) -> None:
        self.assertEqual(self.call("POST", "/api/skills/install", {"source": "http://x/example"})[0], 400)
        self.assertEqual(self.call("POST", "/api/skills/install", {"source": "ftp://x/a.zip"})[0], 400)

    def test_skill_file_read_blocks_traversal(self) -> None:
        status, skill = self.call("POST", "/api/skills", {"content": SKILL_MD.decode()})
        sid = skill["id"]
        status, _ = self.call("GET", f"/api/skills/{sid}/file", query={"path": ["../../users.db"]})
        self.assertEqual(status, 400)

    def test_progress_stream_and_terminal_cleanup(self) -> None:  # #205/#41
        ok = make_zip({"SKILL.md": SKILL_MD})
        status, res = SK.install_zip_upload(UID1, make_multipart(ok), "multipart/form-data; boundary=x", self.ctx())
        sid = res["id"]
        gen = SK.progress_stream(UID1, sid, self.db)
        self.assertIsNotNone(gen)
        events = list(gen)
        self.assertTrue(events)
        self.assertTrue(events[-1].startswith("data: "))
        self.assertIn('"phase": "done"', events[-1])
        self.assertIsNone(SK.progress_stream(UID1, "no-such", self.db))

    def test_stale_installing_self_heals(self) -> None:
        with self.db.transaction() as conn:
            conn.execute(
                "INSERT INTO gw_skills (id, uid, name, status, created_ts, updated_ts) VALUES ('sid-old', ?, 'old', 'installing', 1, 1)",
                (UID1,),
            )
        self.assertEqual(SK.cleanup_stale_installs(self.db), 1)
        with self.db.transaction() as conn:
            row = conn.execute("SELECT status FROM gw_skills WHERE id = 'sid-old'").fetchone()
        self.assertEqual(row["status"], "failed")


class McpEndpointsTest(SyncRoutesBaseTest):
    def test_register_rejects_internal_targets(self) -> None:  # #238
        for url in ("http://127.0.0.1:8787/mcp", "http://169.254.169.254/latest/meta-data",
                    "http://10.0.0.5/mcp", "http://192.168.1.1/mcp", "http://localhost/mcp",
                    "ftp://example.com/mcp", "not-a-url"):
            status, body = self.call("POST", "/api/mcps", {"name": "bad", "url": url})
            self.assertEqual(status, 400, url)

    def test_register_accepts_public_url_and_lists(self) -> None:
        MCP._resolve_host = lambda host: ["93.184.216.34"]  # type: ignore[assignment] - 测试替身
        status, res = self.call("POST", "/api/mcps", {"name": "tavily", "url": "https://server.example/mcp"})
        self.assertEqual(status, 200)
        status, listed = self.call("GET", "/api/mcps")
        self.assertEqual([m["id"] for m in listed], [res["id"]])
        # uid 隔离：别人看不到
        status, other = self.call("GET", "/api/mcps", uid=UID2)
        self.assertEqual(other, [])
        status, _ = self.call("DELETE", f"/api/mcps/{res['id']}", uid=UID2)
        self.assertEqual(status, 404)
        status, _ = self.call("DELETE", f"/api/mcps/{res['id']}")
        self.assertEqual(status, 200)

    def test_dns_to_private_ip_rejected(self) -> None:
        MCP._resolve_host = lambda host: ["192.168.0.9"]  # type: ignore[assignment]
        status, _ = self.call("POST", "/api/mcps", {"name": "rebind", "url": "https://evil.example/mcp"})
        self.assertEqual(status, 400)

    def test_tools_call_maps_timeout_to_504(self) -> None:  # #236
        MCP._resolve_host = lambda host: ["93.184.216.34"]  # type: ignore[assignment]
        status, res = self.call("POST", "/api/mcps", {"name": "t", "url": "https://server.example/mcp"})
        mid = res["id"]
        orig = MCP.mcp_call
        MCP.mcp_call = lambda *a, **kw: (_ for _ in ()).throw(MCP.McpCallError("MCP 调用超时（30s）", "MCP_TIMEOUT"))  # type: ignore[assignment]
        try:
            status, body = self.call("POST", f"/api/mcps/{mid}/tools")
            self.assertEqual(status, 504)
            self.assertEqual(body["code"], "MCP_TIMEOUT")
        finally:
            MCP.mcp_call = orig  # type: ignore[assignment]

    def test_mcp_call_direct_has_bounded_timeout(self) -> None:
        # 挂起端点：直接以 mcp_call 验证超时会收敛（不经过注册校验，因为目标是本机测试桩）
        import socket as _socket
        import threading

        srv = _socket.socket()
        srv.bind(("127.0.0.1", 0))
        srv.listen(1)
        port = srv.getsockname()[1]

        def accept_forever() -> None:
            while True:
                try:
                    conn, _ = srv.accept()
                    threading.Event().wait(30)  # 收下连接但不响应
                except OSError:
                    return

        threading.Thread(target=accept_forever, daemon=True).start()
        start = time.monotonic()
        with self.assertRaises(MCP.McpCallError) as caught:
            MCP.mcp_call(f"http://127.0.0.1:{port}/mcp", "tools/list", {}, timeout_s=0.2)
        self.assertLess(time.monotonic() - start, 5.0)
        self.assertEqual(caught.exception.code, "MCP_TIMEOUT")
        srv.close()


class DeviceSyncTest(SyncRoutesBaseTest):
    def entry(self, *, dev: str, seq: int, ts: float, op: str = "patch", plan_id: str = "p1", **extra: Any) -> dict[str, Any]:
        base: dict[str, Any] = {"dev": dev, "seq": seq, "ts": ts, "op": op, "plan_id": plan_id}
        if op in ("append", "patch"):
            base["patch"] = extra.get("patch", {"title": "默认"})
        else:
            base["target_dev"] = extra.get("target_dev", dev)
            base["target_seq"] = extra.get("target_seq", seq)
        return base

    def test_dev_whitelist_blocks_traversal(self) -> None:  # #45
        for dev in ("../evil", "a/b", "a\\b", "..", ".", "", "a\x00b", "x" * 65):
            status, _ = self.call("POST", "/api/sync/ingest", {"dev": dev, "entries": []})
            self.assertEqual(status, 400, dev)
        # 即便传入奇怪 dev，日志目录里也不出现越界文件
        ledger = SYNC.ledger_dir(self.data, UID1)
        self.assertTrue(str(ledger).startswith(str((self.data / "sync" / "ledger"))))

    def test_entry_structure_contract(self) -> None:  # #46
        bad = [
            {"dev": "d1", "seq": 0, "ts": "bad", "op": "patch", "plan_id": "p", "patch": {}},
            {"dev": "d1", "seq": -1, "ts": 1, "op": "patch", "plan_id": "p", "patch": {}},
            {"dev": "d1", "seq": 0, "ts": 1, "op": "nonsense", "plan_id": "p", "patch": {}},
            {"dev": "d1", "seq": 0, "ts": 1, "op": "patch", "plan_id": "p", "patch": None},
            {"dev": "d1", "seq": 0, "ts": 1, "op": "append", "plan_id": "p", "patch": {"title": ""}},
            {"dev": "wrong", "seq": 0, "ts": 1, "op": "patch", "plan_id": "p", "patch": {"title": "x"}},
            "just a string",
        ]
        status, body = self.call("POST", "/api/sync/ingest", {"dev": "d1", "entries": bad})
        self.assertEqual(status, 200)
        self.assertEqual(body["applied"], 0)
        self.assertEqual(body["rejected"], len(bad))
        with self.db.transaction() as conn:
            count = conn.execute("SELECT COUNT(*) FROM gw_sync_plans WHERE uid = ?", (UID1,)).fetchone()[0]
        self.assertEqual(count, 0)

    def test_ingest_appends_and_projects(self) -> None:
        entries = [
            self.entry(dev="d1", seq=0, ts=1000, op="append", patch={"title": "计划一", "status": "todo"}),
            self.entry(dev="d1", seq=1, ts=2000, patch={"title": "计划一改"}),
        ]
        status, body = self.call("POST", "/api/sync/ingest", {"dev": "d1", "entries": entries})
        self.assertEqual(status, 200)
        status, plans = self.call("GET", "/api/sync/plans")
        self.assertEqual(plans["plans"][0]["title"], "计划一改")
        log = SYNC.ledger_dir(self.data, UID1) / "d1.jsonl"
        self.assertTrue(log.is_file())
        self.assertEqual(len(log.read_text().splitlines()), 2)

    def test_uid_isolation(self) -> None:  # #186（网关版）
        self.call("POST", "/api/sync/ingest", {"dev": "d1", "entries": [self.entry(dev="d1", seq=0, ts=1000, op="append", patch={"title": "甲的"})]})
        # 乙 ingest 不会读到甲的日志
        status, body = self.call("POST", "/api/sync/ingest", {"dev": "d2", "entries": []}, uid=UID2)
        self.assertEqual(body["plans"], 0)
        status, plans = self.call("GET", "/api/sync/plans", uid=UID2)
        self.assertEqual(plans["plans"], [])
        # 乙不能用甲的设备名写入甲的日志：dev 目录按 uid 分层
        self.call("POST", "/api/sync/ingest", {"dev": "d1", "entries": [self.entry(dev="d1", seq=0, ts=2000, op="append", patch={"title": "乙的"})]}, uid=UID2)
        status, plans = self.call("GET", "/api/sync/plans")
        self.assertEqual(plans["plans"][0]["title"], "甲的")  # 甲投影不受乙影响

    def test_late_entry_does_not_override_newer_state(self) -> None:  # #55
        self.call("POST", "/api/sync/ingest", {"dev": "a", "entries": [self.entry(dev="a", seq=1, ts=1000, op="append", patch={"title": "新"})]})
        self.call("POST", "/api/sync/ingest", {"dev": "b", "entries": [self.entry(dev="b", seq=1, ts=500, patch={"title": "旧"})]})
        status, plans = self.call("GET", "/api/sync/plans")
        self.assertEqual(plans["plans"][0]["title"], "新")  # 归并序 (ts, dev, seq) 决定最后胜者
        # 再补一条更晚的 patch，覆盖为新状态
        self.call("POST", "/api/sync/ingest", {"dev": "a", "entries": [self.entry(dev="a", seq=2, ts=3000, patch={"title": "最新"})]})
        status, plans = self.call("GET", "/api/sync/plans")
        self.assertEqual(plans["plans"][0]["title"], "最新")

    def test_bad_line_in_log_is_skipped_not_fatal(self) -> None:  # #46 坏行隔离
        ledger = SYNC.ledger_dir(self.data, UID1)
        ledger.mkdir(parents=True, exist_ok=True)
        (ledger / "d1.jsonl").write_text(
            json.dumps(self.entry(dev="d1", seq=0, ts=1000, op="append", patch={"title": "好行"})) + "\n"
            + "{dev:'bad', seq:0}\n" + "null\n",
            encoding="utf-8",
        )
        status, body = self.call("POST", "/api/sync/ingest", {"dev": "d1", "entries": []})
        self.assertEqual(status, 200)
        self.assertGreaterEqual(body["skipped"], 2)

    def test_ingest_serialized_by_lock(self) -> None:  # #83
        seen: list[int] = []

        orig = SYNC._rebuild_projection

        def counting(db: Any, uid: str, data_dir: Path) -> dict[str, int]:
            seen.append(1)
            return orig(db, uid, data_dir)

        SYNC._rebuild_projection = counting  # type: ignore[assignment]
        try:
            import threading as _threading

            results: list[tuple[int, Any]] = []

            def worker(entries: list[dict[str, Any]]) -> None:
                results.append(self.call("POST", "/api/sync/ingest", {"dev": "d1", "entries": entries}))

            threads = [_threading.Thread(target=worker, args=([self.entry(dev="d1", seq=i, ts=1000 + i, op="append", patch={"title": f"t{i}"})],)) for i in range(4)]
            for t in threads:
                t.start()
            for t in threads:
                t.join()
            self.assertEqual(len(results), 4)
            self.assertTrue(all(r[0] == 200 for r in results))
        finally:
            SYNC._rebuild_projection = orig  # type: ignore[assignment]


class GitSyncTest(SyncRoutesBaseTest):
    def make_repo(self, uid_dir: str = "repo") -> Path:
        repo = self.data / uid_dir
        repo.mkdir(parents=True, exist_ok=True)
        return repo

    def test_settings_validation(self) -> None:
        status, _ = self.call("PUT", "/api/sync/settings", {"enabled": True})
        self.assertEqual(status, 400)  # 未设 repoDir 不允许启用
        status, _ = self.call("PUT", "/api/sync/settings", {"repoDir": "/"})
        self.assertEqual(status, 400)
        status, _ = self.call("PUT", "/api/sync/settings", {"repoDir": str(self.make_repo()), "branch": "main"})
        self.assertEqual(status, 200)
        status, overview = self.call("GET", "/api/sync/overview")
        self.assertEqual(status, 200)
        self.assertEqual(overview["repoDir"], str(self.make_repo()))
        self.assertFalse(overview["dirty"])

    def test_remote_crud_and_token_masking(self) -> None:
        self.call("PUT", "/api/sync/settings", {"repoDir": str(self.make_repo())})
        status, res = self.call("POST", "/api/sync/remotes", {
            "name": "origin", "url": "https://github.com/a/b.git", "authUser": "cjl",
            "token": "ghp_1234567890abcd", "enabled": True, "platform": "github", "repoType": "",
        })
        self.assertEqual(status, 200)
        rid = res["id"]
        status, listed = self.call("GET", "/api/sync/remotes")
        remote = listed["remotes"][0]
        self.assertEqual(remote["tokenLast4"], "abcd")  # 只回末四位
        self.assertNotIn("ghp_", json.dumps(listed))
        # 留空 token = 不修改
        self.call("POST", "/api/sync/remotes", {"id": rid, "name": "origin2", "url": "https://github.com/a/b.git",
                                                "enabled": True, "platform": "github", "repoType": "", "token": ""})
        status, listed = self.call("GET", "/api/sync/remotes")
        self.assertEqual(listed["remotes"][0]["name"], "origin2")
        self.assertEqual(listed["remotes"][0]["tokenLast4"], "abcd")
        status, _ = self.call("DELETE", f"/api/sync/remotes/{rid}")
        self.assertEqual(status, 200)

    def test_commit_without_git_repo_classified(self) -> None:
        self.call("PUT", "/api/sync/settings", {"repoDir": str(self.make_repo())})
        status, body = self.call("POST", "/api/sync/commit")
        self.assertEqual(status, 200)
        self.assertFalse(body["ok"])
        self.assertIn(body["reason"], ("commit-failed", "git-missing"))

    def test_apply_requires_bundle_and_uid_guard(self) -> None:  # #36
        repo = self.make_repo()
        self.call("PUT", "/api/sync/settings", {"repoDir": str(repo)})
        status, body = self.call("POST", "/api/sync/apply")
        self.assertEqual((status, body.get("code")), (400, "SYNC_BUNDLE_MISSING"))
        (repo / "openprism-sync.json").write_text(json.dumps({"uid": UID2, "data": {}}), encoding="utf-8")
        status, body = self.call("POST", "/api/sync/apply")
        self.assertEqual((status, body.get("code")), (403, "SYNC_UID_MISMATCH"))

    def test_apply_imports_and_rolls_back_on_bad_row(self) -> None:  # #40
        repo = self.make_repo()
        self.call("PUT", "/api/sync/settings", {"repoDir": str(repo)})
        bundle = {
            "uid": UID1,
            "data": {
                "conversations": [{"id": "c1", "title": "会话", "createdTs": 1, "updatedTs": 2}],
                "tasks": [{"id": "t1", "title": "任务", "createdTs": 1, "updatedTs": 2}],
                "memoryItems": [{"id": "m1", "kind": "note", "content": "记忆", "createdTs": 1, "updatedTs": 2}],
            },
        }
        (repo / "openprism-sync.json").write_text(json.dumps(bundle), encoding="utf-8")
        status, body = self.call("POST", "/api/sync/apply")
        self.assertEqual(status, 200)
        self.assertEqual((body["imported"]["conversations"], body["imported"]["tasks"], body["imported"]["memoryItems"]), (1, 1, 1))
        with self.db.transaction() as conn:
            row = conn.execute("SELECT uid FROM conversations WHERE id = 'c1'").fetchone()
        self.assertEqual(row["uid"], UID1)  # 导入行归属当前 uid
        # 损坏行：整体回滚，已有数据不变
        self.db.insert_conversation(UID1, "c-keep", "原有会话")
        bundle2 = {"uid": UID1, "data": {
            "conversations": [{"id": "c2", "title": "新会话", "createdTs": "not-a-number"}],
            "tasks": [{"id": "t2", "title": "任务"}],
        }}
        (repo / "openprism-sync.json").write_text(json.dumps(bundle2), encoding="utf-8")
        status, body = self.call("POST", "/api/sync/apply")
        self.assertEqual(status, 400)
        with self.db.transaction() as conn:
            ids = [r["id"] for r in conn.execute("SELECT id FROM conversations WHERE uid = ?", (UID1,)).fetchall()]
        self.assertNotIn("c2", ids)  # 回滚：坏行之前的写全部撤销
        self.assertIn("c-keep", ids)

    def test_remote_rejects_leading_dash_name_and_url(self) -> None:  # git 参数注入
        self.call("PUT", "/api/sync/settings", {"repoDir": str(self.make_repo())})
        for payload in (
            {"name": "-oProxyCommand=calc", "url": "https://github.com/a/b.git"},
            {"name": "origin", "url": "--upload-pack=touch /tmp/pwned"},
        ):
            status, _ = self.call("POST", "/api/sync/remotes", {
                **payload, "enabled": False, "platform": "github", "repoType": "",
            })
            self.assertEqual(status, 400, payload)

    def test_legacy_malicious_remote_row_blocked_before_git(self) -> None:
        # 历史行兜底：绕过入库校验直接插入恶意 url，git 调用前必须被拒绝
        with self.db.transaction() as conn:
            conn.execute(
                "INSERT INTO gw_sync_remotes (id, uid, name, url, branch, auth_user, token_enc, enabled,"
                " platform, repo_type, created_ts, updated_ts)"
                " VALUES ('r-evil', ?, 'origin', '--upload-pack=touch /tmp/pwned', 'main', '', '', 1,"
                " 'github', '', 1, 1)",
                (UID1,),
            )
        status, _ = self.call("POST", "/api/sync/remotes/r-evil/test")
        self.assertEqual(status, 400)


class SkillsDockerPipelineTest(SyncRoutesBaseTest):
    """Docker 安装管线测试（此前全程 OP_SKILLS_DOCKER=0 零覆盖）。

    注入 fake `_docker` 函数 + 假 docker 可执行路径，验证 inspect→run→cp→exec→commit
    成功链、各阶段超时/失败转 failed、失败容器的独立 rm -f 清理且保留原始错误。
    """

    def setUp(self) -> None:
        super().setUp()
        os.environ["OP_SKILLS_DOCKER"] = "1"  # 本类强制启用 docker 分支（fake 执行器）

    def make_installing_skill(self) -> tuple[str, Path, SK._Job]:
        sid = SK._create_skill_row(self.db, UID1, name="docker-skill", description="",
                                   when_to_use="", body="x", status="installing", install_mode="local")
        root = SK.skill_dir(self.data, UID1, sid)
        root.mkdir(parents=True)
        (root / "SKILL.md").write_bytes(SKILL_MD)
        (root / "run.py").write_bytes(GOOD_PY)
        return sid, root, SK._Job(UID1, sid, db=self.db, data_dir=self.data)

    def fake_docker(self, calls: list[tuple[list[str], int]], *,
                    fail_stage: str | None = None, timeout_stage: str | None = None):
        def fake(args: list[str], *, timeout: int, input_bytes: bytes | None = None):
            calls.append((list(args), timeout))
            if args[0] == timeout_stage:
                # 模拟 SK._docker 对 TimeoutExpired 的收敛行为
                raise SK.InstallError(f"docker {' '.join(args[:2])} 超时（{timeout}s）")
            if args[0] == fail_stage:
                return subprocess.CompletedProcess(args, 1, b"", b"boom")
            return subprocess.CompletedProcess(args, 0, b"ok", b"")
        return fake

    def run_pipeline(self, fake) -> None:
        sid, root, job = self.make_installing_skill()
        with mock.patch.object(SK, "_docker", fake), \
                mock.patch.object(SK.shutil, "which", return_value="/fake/docker"):
            SK.run_install_pipeline(job)
        return sid

    def test_docker_pipeline_success_chain(self) -> None:
        calls: list[tuple[list[str], int]] = []
        sid = self.run_pipeline(self.fake_docker(calls))
        stages = [list(args) for args, _ in calls]
        self.assertEqual(stages, [
            ["image", "inspect", SK._BASE_IMAGE],
            ["run", "-d", "--name", mock.ANY, SK._BASE_IMAGE, "sleep", "600"],
            ["cp", mock.ANY, mock.ANY],
            ["exec", mock.ANY, "python", "-c", mock.ANY],
            ["commit", mock.ANY, mock.ANY],
            ["rm", "-f", mock.ANY],  # 成功链也清理临时容器（#32）
        ])
        timeouts = {args[0]: t for args, t in calls}
        self.assertEqual(timeouts, {"image": 30, "run": 60, "cp": 120, "exec": 180, "commit": 120, "rm": 5})
        with self.db.transaction() as conn:
            row = conn.execute("SELECT status, install_mode, image_tag, install_error FROM gw_skills WHERE id = ?", (sid,)).fetchone()
        self.assertEqual(row["status"], "ready")
        self.assertEqual(row["install_mode"], "docker")
        self.assertEqual(row["image_tag"], f"gw-skill-{UID1[:8]}-{sid[:8]}:1")
        self.assertIsNone(row["install_error"])

    def test_docker_stage_timeout_marks_failed_and_cleans_container(self) -> None:
        calls: list[tuple[list[str], int]] = []
        sid = self.run_pipeline(self.fake_docker(calls, timeout_stage="cp"))
        stages = [list(args) for args, _ in calls]
        self.assertEqual(stages, [
            ["image", "inspect", SK._BASE_IMAGE],
            ["run", "-d", "--name", mock.ANY, SK._BASE_IMAGE, "sleep", "600"],
            ["cp", mock.ANY, mock.ANY],
            ["rm", "-f", mock.ANY],  # 失败容器独立清理
        ])
        self.assertEqual(calls[-1][1], SK._DOCKER_TIMEOUTS["cleanup"])  # 清理走 5s 短超时
        with self.db.transaction() as conn:
            row = conn.execute("SELECT status, install_error FROM gw_skills WHERE id = ?", (sid,)).fetchone()
        self.assertEqual(row["status"], "failed")
        self.assertIn("超时", row["install_error"])  # 保留原始错误

    def test_docker_exec_failure_preserves_error_and_cleans(self) -> None:
        calls: list[tuple[list[str], int]] = []
        sid = self.run_pipeline(self.fake_docker(calls, fail_stage="exec"))
        rm_calls = [args for args, _ in calls if args[0] == "rm"]
        self.assertEqual(len(rm_calls), 1)
        self.assertEqual(rm_calls[0][:2], ["rm", "-f"])
        with self.db.transaction() as conn:
            row = conn.execute("SELECT status, install_error FROM gw_skills WHERE id = ?", (sid,)).fetchone()
        self.assertEqual(row["status"], "failed")
        self.assertIn("容器内验证未通过", row["install_error"])

    def test_docker_base_image_missing_fails_without_cleanup(self) -> None:
        calls: list[tuple[list[str], int]] = []
        sid = self.run_pipeline(self.fake_docker(calls, fail_stage="image"))
        self.assertEqual([list(args) for args, _ in calls], [["image", "inspect", SK._BASE_IMAGE]])
        self.assertFalse(any(a[0] == "rm" for a, _ in calls))  # 容器未启动：无清理
        with self.db.transaction() as conn:
            row = conn.execute("SELECT status, install_error FROM gw_skills WHERE id = ?", (sid,)).fetchone()
        self.assertEqual(row["status"], "failed")
        self.assertIn("基础镜像", row["install_error"])


class NetGuardSecurityTest(SyncRoutesBaseTest):
    """fetch_archive 共享 SSRF 防御 + zip bomb 有界解压 + git 参数注入回归。"""

    def test_fetch_archive_rejects_internal_targets_without_request(self) -> None:
        class _Boom:
            def open(self, *a: Any, **kw: Any) -> Any:
                raise AssertionError("校验失败不应发起任何网络请求")

        with mock.patch.object(netguard, "_resolve_host", lambda host: ["192.168.0.9"]), \
                mock.patch.object(netguard, "OPENER", _Boom()):
            for url in ("http://rebind.example/pack.zip",  # DNS 解析到私网
                        "http://127.0.0.1:9/pack.zip",     # IP 直写环回
                        "http://169.254.169.254/pack.zip",  # 链路本地
                        "http://user:pw@example.com/pack.zip",  # 内嵌凭据
                        "ftp://example.com/pack.zip"):
                with self.assertRaises(H.RouteError) as caught:
                    SK.fetch_archive(url)
                self.assertEqual(caught.exception.status, 400, url)

    def test_fetch_archive_rejects_redirect(self) -> None:
        class _RedirectOpener:
            def open(self, *a: Any, **kw: Any) -> Any:
                raise netguard.RedirectBlocked("目标返回重定向，已拒绝")

        with mock.patch.object(netguard, "OPENER", _RedirectOpener()):
            with self.assertRaises(H.RouteError) as caught:
                SK.fetch_archive("https://public.example/pack.zip")
            self.assertEqual(caught.exception.status, 400)

    def test_install_url_rejects_private_source(self) -> None:
        with mock.patch.object(netguard, "_resolve_host", lambda host: ["10.0.0.5"]):
            status, body = self.call("POST", "/api/skills/install", {"source": "http://rebind.example/pack.zip"})
            self.assertEqual(status, 400)

    def test_zip_bomb_with_forged_header_rejected(self) -> None:
        # 构造声明 file_size=10、实际解压 2MB 的炸弹：改写本地头与中央目录的 uncompressed size。
        # 旧实现 zf.read(info) 会把伪造头的损坏包炸成未捕获 BadZipFile（500）；
        # 新实现分块流式落盘 + CRC 损坏统一收敛 ArchiveError → 400
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
            zf.writestr("SKILL.md", SKILL_MD)
            zf.writestr("bomb.bin", b"\0" * (2 * 1024 * 1024))
        raw = bytearray(buf.getvalue())
        lie = struct.pack("<I", 10)
        cds = [m.start() for m in re.finditer(b"PK\x01\x02", bytes(raw))]
        lfhs = [m.start() for m in re.finditer(b"PK\x03\x04", bytes(raw))]
        raw[cds[1] + 24:cds[1] + 28] = lie
        raw[lfhs[1] + 22:lfhs[1] + 26] = lie
        with self.assertRaises(H.RouteError) as caught:
            SK.install_zip_upload(UID1, make_multipart(bytes(raw)),
                                  "multipart/form-data; boundary=x", self.ctx())
        self.assertEqual(caught.exception.status, 400)

    def test_zip_chunked_read_rejects_over_limit_member(self) -> None:
        # 收紧单文件上限，验证超大成员解压被拒且收敛为 400（上限回归）
        data = make_zip({"SKILL.md": SKILL_MD, "big.bin": b"\0" * (2 * 1024 * 1024)})
        with mock.patch.object(SK, "MAX_FILE_BYTES", 1024):
            with self.assertRaises(H.RouteError) as caught:
                SK.install_zip_upload(UID1, make_multipart(data),
                                      "multipart/form-data; boundary=x", self.ctx())
        self.assertEqual(caught.exception.status, 400)


class McpRebindingTest(SyncRoutesBaseTest):
    """MCP 调用期 DNS rebinding 回归：注册公网合法、调用时解析漂移到私网 → 拒绝。"""

    def test_tools_call_rechecks_url_at_call_time(self) -> None:
        orig_resolve = MCP._resolve_host
        self.addCleanup(setattr, MCP, "_resolve_host", orig_resolve)
        MCP._resolve_host = lambda host: ["93.184.216.34"]  # 注册时解析为公网
        status, res = self.call("POST", "/api/mcps", {"name": "rebind", "url": "https://rebind.example/mcp"})
        self.assertEqual(status, 200)
        mid = res["id"]
        MCP._resolve_host = lambda host: ["10.0.0.9"]  # 调用期 DNS 漂移到私网
        calls: list[Any] = []
        orig_call = MCP.mcp_call

        def spy(*a: Any, **kw: Any) -> Any:
            calls.append(1)
            return orig_call(*a, **kw)

        MCP.mcp_call = spy  # type: ignore[assignment]
        try:
            status, body = self.call("POST", f"/api/mcps/{mid}/tools")
        finally:
            MCP.mcp_call = orig_call  # type: ignore[assignment]
        self.assertEqual(status, 400)  # 与注册期拒绝语义一致（INVALID_ARGUMENT 400）
        self.assertEqual(calls, [])  # 校验未通过绝不发起远端调用


if __name__ == "__main__":
    unittest.main()
