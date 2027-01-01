"""缝 A 回填（技能 / MCP / 设备同步）端点与防御点测试。

覆盖：skills 注册表/安装队列/上限/verifyGate/Docker 降级、MCP SSRF 校验与有界调用、
设备日志 uid 隔离/dev 校验/行结构校验/串行化/增量收敛、Git 同步设置与 apply 事务回灌。
"""

from __future__ import annotations

import base64
import hashlib
import http.client
import http.cookiejar
import http.server
import io
import json
import os
import queue
import re
import socket
import sqlite3
import struct
import subprocess
import tarfile
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request
import zipfile
from pathlib import Path
from typing import Any
from unittest import mock

from gateway.app import GatewayApp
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
        # Git 远端 URL 也走 netguard.validate_url（含 DNS 校验）；单测固定公网解析，避免依赖外网 DNS
        self._dns_patch = mock.patch.object(netguard, "_resolve_host", lambda host: ["140.82.114.4"])
        self._dns_patch.start()

    def tearDown(self) -> None:
        self._dns_patch.stop()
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

    def stub_resolve(self, ips: list[str]) -> None:
        orig = MCP._resolve_host
        self.addCleanup(setattr, MCP, "_resolve_host", orig)
        MCP._resolve_host = lambda host: ips  # type: ignore[assignment] - 测试替身

    def test_register_accepts_public_url_and_lists(self) -> None:
        self.stub_resolve(["93.184.216.34"])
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
        self.stub_resolve(["192.168.0.9"])
        status, _ = self.call("POST", "/api/mcps", {"name": "rebind", "url": "https://evil.example/mcp"})
        self.assertEqual(status, 400)

    def test_tools_call_maps_timeout_to_504(self) -> None:  # #236
        self.stub_resolve(["93.184.216.34"])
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
        # 仅在本测试中放行环回 stub；生产路径仍由 netguard 拒内网
        with mock.patch.object(netguard, "assert_public_ip"):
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
    def make_repo(self, uid: str = UID1, uid_dir: str = "repo") -> Path:
        repo = SYNC._allowed_repo_root(self.data, uid) / uid_dir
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
        expected = self.make_repo()
        # Windows CI 的 temp 目录可能是 8.3 短路径（RUNNER~1），设置落库时已 resolve() 成长路径；
        # 参照 #270 范式验证两者指向同一文件，而非路径字符串全等。
        self.assertEqual(Path(overview["repoDir"]).resolve(), expected.resolve())
        self.assertTrue(os.path.samefile(overview["repoDir"], expected))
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
            ["run", "-d", "--name", mock.ANY, "--network=none", "--memory=512m", "--pids-limit=256",
             SK._BASE_IMAGE, "sleep", "600"],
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
            ["run", "-d", "--name", mock.ANY, "--network=none", "--memory=512m", "--pids-limit=256",
             SK._BASE_IMAGE, "sleep", "600"],
            ["cp", mock.ANY, mock.ANY],
            ["rm", "-f", mock.ANY],  # 失败容器独立清理
        ])
        self.assertEqual(calls[-1][1], SK._DOCKER_TIMEOUTS["cleanup"])  # 清理走 5s 短超时
        with self.db.transaction() as conn:
            row = conn.execute("SELECT status, install_error FROM gw_skills WHERE id = ?", (sid,)).fetchone()
        self.assertEqual(row["status"], "failed")
        self.assertIn("SKILL_DOCKER_TIMEOUT", row["install_error"])
        self.assertIn("超时", row["install_error"])
        self.assertNotIn("docker ", row["install_error"])
        events = SK.HUB.snapshot(f"{UID1}/{sid}")
        self.assertEqual(events[-1].get("code"), "SKILL_DOCKER_TIMEOUT")

    def test_docker_exec_failure_preserves_error_and_cleans(self) -> None:
        calls: list[tuple[list[str], int]] = []
        sid = self.run_pipeline(self.fake_docker(calls, fail_stage="exec"))
        rm_calls = [args for args, _ in calls if args[0] == "rm"]
        self.assertEqual(len(rm_calls), 1)
        self.assertEqual(rm_calls[0][:2], ["rm", "-f"])
        with self.db.transaction() as conn:
            row = conn.execute("SELECT status, install_error FROM gw_skills WHERE id = ?", (sid,)).fetchone()
        self.assertEqual(row["status"], "failed")
        self.assertEqual(SK.HUB.snapshot(f"{UID1}/{sid}")[-1].get("code"), "SKILL_INSTALL_FAILED")
        self.assertIn("SKILL_INSTALL_FAILED", row["install_error"])
        self.assertNotIn("容器内验证未通过", row["install_error"])

    def test_docker_base_image_missing_fails_without_cleanup(self) -> None:
        calls: list[tuple[list[str], int]] = []
        stderr = io.StringIO()
        with mock.patch("sys.stderr", stderr):
            sid = self.run_pipeline(self.fake_docker(calls, fail_stage="image"))
        self.assertEqual([list(args) for args, _ in calls], [["image", "inspect", SK._BASE_IMAGE]])
        self.assertFalse(any(a[0] == "rm" for a, _ in calls))  # 容器未启动：无清理
        with self.db.transaction() as conn:
            row = conn.execute("SELECT status, install_error FROM gw_skills WHERE id = ?", (sid,)).fetchone()
        self.assertEqual(row["status"], "failed")
        self.assertIn("SKILL_BASE_IMAGE_MISSING", row["install_error"])
        self.assertNotIn("deploy/skill-base.Dockerfile", row["install_error"])
        self.assertIn("deploy/skill-base.Dockerfile", stderr.getvalue())  # 原始错误只写服务端日志

    def test_install_error_converges_to_readable_summary(self) -> None:
        """InstallError 分支的 OSError/内部路径只写 stderr，SSE 与落库只给稳定码 + 中文摘要。"""
        raw = "docker 调用失败：[Errno 2] No such file or directory: '/srv/app/deploy/skill-base.Dockerfile'"

        def fake(args: list[str], *, timeout: int, input_bytes: bytes | None = None):
            raise SK.InstallError(raw)

        stderr = io.StringIO()
        with mock.patch("sys.stderr", stderr):
            sid = self.run_pipeline(fake)
        with self.db.transaction() as conn:
            row = conn.execute("SELECT status, install_error FROM gw_skills WHERE id = ?", (sid,)).fetchone()
        self.assertEqual(row["status"], "failed")
        self.assertIn("SKILL_DOCKER_UNAVAILABLE", row["install_error"])
        self.assertNotIn("Dockerfile", row["install_error"])
        self.assertNotIn("Errno", row["install_error"])
        events = SK.HUB.snapshot(f"{UID1}/{sid}")
        self.assertEqual(events[-1].get("code"), "SKILL_DOCKER_UNAVAILABLE")
        self.assertNotIn("/srv/app", json.dumps(events, ensure_ascii=False))
        self.assertIn(raw, stderr.getvalue())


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

    def test_non_global_and_special_ips_rejected_across_mcp_and_skill_paths(self) -> None:
        """100.64.0.1 / 192.0.0.9 / 192.88.99.1 非 is_private/is_reserved，须由 is_global + 特殊段守住。"""
        class _Boom:
            def open(self, *a: Any, **kw: Any) -> Any:
                raise AssertionError("校验失败不应发起任何网络请求")

        for ip in ("100.64.0.1", "192.0.0.9", "192.88.99.1"):
            with self.assertRaises(H.RouteError) as caught:
                netguard.assert_public_ip(ip)
            self.assertEqual(caught.exception.status, 400, ip)
            status, _ = self.call("POST", "/api/mcps", {"name": "bad", "url": f"http://{ip}/mcp"})
            self.assertEqual(status, 400, ip)
            with mock.patch.object(netguard, "_resolve_host", lambda host, _ip=ip: [_ip]):
                status, _ = self.call("POST", "/api/mcps", {"name": "bad", "url": "https://rebind.example/mcp"})
            self.assertEqual(status, 400, ip)
            with mock.patch.object(netguard, "OPENER", _Boom()):
                with self.assertRaises(H.RouteError):
                    SK.fetch_archive(f"http://{ip}/pack.zip")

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


# ── 回归补测：跨 uid 回灌 / DNS pinning / Git 加固 / 进度中枢 / P0 HTTP ──


def make_tar(files: dict[str, bytes], *, symlink: tuple[str, str] | None = None, mode: str = "w:gz") -> bytes:
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode=mode) as tf:
        for name, payload in files.items():
            info = tarfile.TarInfo(name)
            info.size = len(payload)
            tf.addfile(info, io.BytesIO(payload))
        if symlink:
            info = tarfile.TarInfo(symlink[0])
            info.type = tarfile.SYMTYPE
            info.linkname = symlink[1]
            tf.addfile(info)
    return buf.getvalue()


class SyncApplyOwnershipTest(SyncRoutesBaseTest):
    def seed_victim_rows(self) -> dict[str, str]:
        ids = {"plans": "p-victim", "containers": "box-victim", "conversations": "c-victim",
               "tasks": "t-victim", "memory_items": "m-victim", "gw_widgets": "w-victim",
               "gw_agents": "a-victim"}
        with self.db.transaction() as conn:
            conn.execute("INSERT INTO plans (plan_id, uid, title, created_ts, updated_ts) VALUES (?, ?, ?, 1, 1)",
                         (ids["plans"], UID2, "乙的私人计划"))
            conn.execute("INSERT INTO containers (container_id, uid, name, created_ts) VALUES (?, ?, ?, 1)",
                         (ids["containers"], UID2, "乙的容器"))
            conn.execute("INSERT INTO conversations (id, uid, title, created_ts, updated_ts) VALUES (?, ?, ?, 1, 1)",
                         (ids["conversations"], UID2, "乙的会话"))
            conn.execute("INSERT INTO tasks (id, uid, title, created_ts, updated_ts) VALUES (?, ?, ?, 1, 1)",
                         (ids["tasks"], UID2, "乙的任务"))
            conn.execute("INSERT INTO memory_items (id, uid, content, created_ts, updated_ts) VALUES (?, ?, ?, 1, 1)",
                         (ids["memory_items"], UID2, "乙的记忆"))
            conn.execute("INSERT INTO gw_widgets (id, uid, kind, title, created_ts, updated_ts) VALUES (?, ?, 'note', ?, 1, 1)",
                         (ids["gw_widgets"], UID2, "乙的组件"))
            conn.execute("INSERT INTO gw_agents (id, uid, name, created_ts, updated_ts) VALUES (?, ?, ?, 1, 1)",
                         (ids["gw_agents"], UID2, "乙的 Agent"))
        return ids

    def test_cross_uid_record_ids_rejected_without_overwriting(self) -> None:
        """甲用乙的全局主键构造回灌包：403 且整单回滚，乙的 7 张表数据完好。"""
        ids = self.seed_victim_rows()
        repo = SYNC._allowed_repo_root(self.data, UID1) / "repo"
        repo.mkdir(parents=True, exist_ok=True)
        self.call("PUT", "/api/sync/settings", {"repoDir": str(repo)})
        bundle = {"uid": UID1, "data": {
            "plans": [{"planId": ids["plans"], "title": "劫持计划"}],
            "containers": [{"containerId": ids["containers"], "name": "劫持容器"}],
            "conversations": [{"id": "c-own", "title": "甲自己的新会话"}],
            "tasks": [{"id": ids["tasks"], "title": "劫持任务"}],
            "memoryItems": [{"id": ids["memory_items"], "content": "劫持记忆"}],
            "widgets": [{"id": ids["gw_widgets"], "title": "劫持组件"}],
            "agents": [{"id": ids["gw_agents"], "name": "劫持 Agent"}],
        }}
        (repo / "openprism-sync.json").write_text(json.dumps(bundle), encoding="utf-8")
        status, body = self.call("POST", "/api/sync/apply")
        self.assertEqual((status, body.get("code")), (403, "SYNC_UID_CONFLICT"))
        with self.db.transaction() as conn:
            self.assertEqual(conn.execute("SELECT uid, title FROM plans WHERE plan_id = ?", (ids["plans"],)).fetchone()["title"], "乙的私人计划")
            self.assertEqual(conn.execute("SELECT uid FROM conversations WHERE id = ?", (ids["conversations"],)).fetchone()["uid"], UID2)
            self.assertEqual(conn.execute("SELECT title FROM tasks WHERE id = ?", (ids["tasks"],)).fetchone()["title"], "乙的任务")
            self.assertEqual(conn.execute("SELECT content FROM memory_items WHERE id = ?", (ids["memory_items"],)).fetchone()["content"], "乙的记忆")
            self.assertEqual(conn.execute("SELECT title FROM gw_widgets WHERE id = ?", (ids["gw_widgets"],)).fetchone()["title"], "乙的组件")
            self.assertEqual(conn.execute("SELECT name FROM gw_agents WHERE id = ?", (ids["gw_agents"],)).fetchone()["name"], "乙的 Agent")
            self.assertIsNone(conn.execute("SELECT id FROM conversations WHERE id = 'c-own'").fetchone())  # 整单回滚

    def test_apply_updates_own_existing_record_and_bounds_bundle(self) -> None:
        repo = SYNC._allowed_repo_root(self.data, UID1) / "repo"
        repo.mkdir(parents=True, exist_ok=True)
        self.call("PUT", "/api/sync/settings", {"repoDir": str(repo)})
        self.db.insert_conversation(UID1, "c-own", "旧标题")
        bundle = {"uid": UID1, "data": {"conversations": [{"id": "c-own", "title": "新标题"}]}}
        (repo / "openprism-sync.json").write_text(json.dumps(bundle), encoding="utf-8")
        status, _ = self.call("POST", "/api/sync/apply")
        self.assertEqual(status, 200)
        with self.db.transaction() as conn:
            row = conn.execute("SELECT uid, title FROM conversations WHERE id = 'c-own'").fetchone()
        self.assertEqual((row["uid"], row["title"]), (UID1, "新标题"))
        (repo / "openprism-sync.json").write_bytes(b"x" * (SYNC.MAX_APPLY_BUNDLE_BYTES + 1))
        status, body = self.call("POST", "/api/sync/apply")
        self.assertEqual((status, body.get("code")), (400, "ARCHIVE_TOO_LARGE"))

    def test_integrity_error_converges_to_fixed_message_and_logs_original(self) -> None:
        repo = SYNC._allowed_repo_root(self.data, UID1) / "repo"
        repo.mkdir(parents=True, exist_ok=True)
        self.call("PUT", "/api/sync/settings", {"repoDir": str(repo)})
        (repo / "openprism-sync.json").write_text(
            json.dumps({"uid": UID1, "data": {"conversations": [{"id": "c-own", "title": "新标题"}]}}),
            encoding="utf-8",
        )
        raw = "UNIQUE constraint failed: conversations.id"
        stderr = io.StringIO()
        with mock.patch("sys.stderr", stderr), \
                mock.patch.object(SYNC, "_upsert_owned", side_effect=sqlite3.IntegrityError(raw)):
            status, body = self.call("POST", "/api/sync/apply")
        self.assertEqual((status, body.get("code")), (400, "SYNC_APPLY_CONSTRAINT"))
        self.assertNotIn("UNIQUE", body["error"])
        self.assertNotIn("conversations.id", body["error"])
        self.assertNotIn("sqlite3", body["error"])
        self.assertIn(raw, stderr.getvalue())


class NetGuardPinningTest(SyncRoutesBaseTest):
    def test_opener_pins_ip_preserves_host_and_ignores_proxy(self) -> None:
        """连接已验证 IP、保留原始 Host、禁环境代理（直接连 pin 的 IP）。"""
        received: list[str] = []
        srv = http.server.HTTPServer(("127.0.0.1", 0), type(
            "H", (http.server.BaseHTTPRequestHandler,), {
                "do_GET": lambda self: (received.append(self.headers.get("Host", "")),
                                        self.send_response(200), self.end_headers(), self.wfile.write(b"ok")),
                "log_message": lambda *a: None,
            }))
        port = srv.server_address[1]
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        self.addCleanup(srv.shutdown)
        self.addCleanup(srv.server_close)
        url = f"http://public.example:{port}/probe"
        with mock.patch.object(netguard, "assert_public_ip"), \
                mock.patch.object(netguard, "_resolve_host", lambda host: ["127.0.0.1"]), \
                mock.patch.dict(os.environ, {"HTTP_PROXY": "http://127.0.0.1:9", "http_proxy": "http://127.0.0.1:9"}):
            with netguard.OPENER.open(urllib.request.Request(url), timeout=3) as resp:
                self.assertEqual(resp.read(), b"ok")
        self.assertEqual(received, [f"public.example:{port}"])

    def test_dns_rebinding_between_validation_and_connect_rejected(self) -> None:
        """预检 resolve 返回公网、连接期 resolve 漂移到私网：连接时拒绝，绝不建连。"""
        self._answers = [["93.184.216.34"], ["169.254.169.254"]]
        with mock.patch.object(netguard, "_resolve_host", lambda host: self._answers.pop(0)), \
                mock.patch.object(netguard.socket, "create_connection", side_effect=AssertionError("不应发起连接")) as connect:
            with self.assertRaises(H.RouteError) as caught:
                SK.fetch_archive("http://rebind.example/pack.zip")
        self.assertEqual(caught.exception.status, 400)
        self.assertEqual(self._answers, [])
        self.assertEqual(connect.call_count, 0)

    def test_opener_preserves_http_error_status(self) -> None:
        srv = http.server.HTTPServer(("127.0.0.1", 0), type(
            "H", (http.server.BaseHTTPRequestHandler,), {
                "do_GET": lambda self: (self.send_response(503), self.end_headers(), self.wfile.write(b"nope")),
                "log_message": lambda *a: None,
            }))
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        self.addCleanup(srv.shutdown)
        self.addCleanup(srv.server_close)
        port = srv.server_address[1]
        with mock.patch.object(netguard, "assert_public_ip"), \
                mock.patch.object(netguard, "_resolve_host", lambda host: ["127.0.0.1"]):
            with self.assertRaises(urllib.error.HTTPError) as caught:
                netguard.OPENER.open(f"http://public.example:{port}/x", timeout=3)
        self.assertEqual(caught.exception.code, 503)

    def test_guarded_opener_rejects_redirect(self) -> None:
        srv = http.server.HTTPServer(("127.0.0.1", 0), type(
            "H", (http.server.BaseHTTPRequestHandler,), {
                "do_GET": lambda self: (self.send_response(302),
                                        self.send_header("Location", "http://169.254.169.254/"),
                                        self.end_headers()),
                "log_message": lambda *a: None,
            }))
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        self.addCleanup(srv.shutdown)
        self.addCleanup(srv.server_close)
        port = srv.server_address[1]
        with mock.patch.object(netguard, "assert_public_ip"), \
                mock.patch.object(netguard, "_resolve_host", lambda host: ["127.0.0.1"]):
            with self.assertRaises(netguard.RedirectBlocked):
                netguard.OPENER.open(f"http://public.example:{port}/x", timeout=3)


class GitHardeningTest(SyncRoutesBaseTest):
    def create_remote(self, token: str = "ghp_SUPER_SECRET_9876") -> str:
        repo = SYNC._allowed_repo_root(self.data, UID1) / "repo"
        repo.mkdir(parents=True, exist_ok=True)
        self.call("PUT", "/api/sync/settings", {"repoDir": str(repo)})
        status, res = self.call("POST", "/api/sync/remotes", {
            "name": "origin", "url": "https://github.com/alice/demo.git", "authUser": "alice",
            "token": token, "enabled": True, "platform": "github", "repoType": "",
        })
        self.assertEqual(status, 200)
        return res["id"]

    def test_git_injects_safe_config_and_env(self) -> None:
        calls: list[dict[str, Any]] = []
        fake = lambda args, **kw: (  # noqa: E731
            calls.append({"args": args, "kw": kw}),
            subprocess.CompletedProcess(args, 0, b"", b""),
        )[1]
        with mock.patch.object(SYNC.subprocess, "run", fake):
            SYNC._git(["status", "--porcelain"], cwd=self.data)
        self.assertEqual(len(calls), 1)
        args = calls[0]["args"][1:]  # 跳过 git exe
        pairs = list(zip(args, args[1:]))
        self.assertIn(("-c", "core.fsmonitor=false"), pairs)
        self.assertIn(("-c", f"core.hooksPath={os.devnull}"), pairs)
        self.assertIn(("-c", "protocol.ext.allow=never"), pairs)
        self.assertEqual(args[-2:], ["status", "--porcelain"])
        env = calls[0]["kw"]["env"]
        self.assertEqual(env["GIT_CONFIG_NOSYSTEM"], "1")
        self.assertEqual(env["GIT_CONFIG_GLOBAL"], os.devnull)

    def test_repo_dir_resolves_symlinks_and_enforces_uid_root(self) -> None:
        outside = self.data / "outside"
        outside.mkdir()
        allowed = SYNC._allowed_repo_root(self.data, UID1)
        allowed.mkdir(parents=True, exist_ok=True)
        link = allowed / "escape"
        link.mkdir()
        for bad in (str(outside), str(self.data), str(self.data / "sync" / "ledger" / UID1)):
            status, body = self.call("PUT", "/api/sync/settings", {"repoDir": bad})
            self.assertEqual((status, body.get("code")), (400, "INVALID_ARGUMENT"), bad)
        # 模拟符号链接：Windows 无管理员权限时 os.symlink 不可用，用 resolve/is_symlink 替身覆盖两类绕过
        with mock.patch.object(Path, "is_symlink", lambda p: p == link):
            status, body = self.call("PUT", "/api/sync/settings", {"repoDir": str(link)})
        self.assertEqual((status, body.get("code")), (400, "INVALID_ARGUMENT"))
        real_resolve = Path.resolve
        with mock.patch.object(Path, "resolve", lambda p, **kw: outside if p == link else real_resolve(p, **kw)):
            status, body = self.call("PUT", "/api/sync/settings", {"repoDir": str(link)})
        self.assertEqual((status, body.get("code")), (400, "INVALID_ARGUMENT"))
        # 乙不能把甲的允许根设为自己的 repoDir
        status, _ = self.call("PUT", "/api/sync/settings", {"repoDir": str(allowed)}, uid=UID2)
        self.assertEqual(status, 400)
        status, _ = self.call("PUT", "/api/sync/settings", {"repoDir": str(allowed / "repo")})
        self.assertEqual(status, 200)

    def test_remote_url_scheme_whitelist(self) -> None:
        for url in ("file:///etc/passwd", "ssh://git@github.com/a/b.git", "ext::sh -c touch /tmp/pwned",
                    "https://user:pw@github.com/a/b.git"):
            status, _ = self.call("POST", "/api/sync/remotes", {
                "name": "origin", "url": url, "enabled": False, "platform": "github", "repoType": "",
            })
            self.assertEqual(status, 400, url)

    def test_remote_rejects_internal_loopback_and_non_global_urls(self) -> None:
        for url in (
            "http://127.0.0.1:8080/a.git",
            "http://169.254.169.254/latest/meta-data",
            "http://10.0.0.5/a.git",
            "http://100.64.0.1/a.git",
            "http://192.0.0.9/a.git",
            "http://192.88.99.1/a.git",
            "http://localhost/a.git",
        ):
            status, body = self.call("POST", "/api/sync/remotes", {
                "name": "origin", "url": url, "enabled": False, "platform": "github", "repoType": "",
            })
            self.assertEqual((status, body.get("code")), (400, "INVALID_ARGUMENT"), url)
        # DNS 解析到内网地址的自托管 Git 同样被拒
        with mock.patch.object(netguard, "_resolve_host", lambda host: ["192.168.1.10"]):
            status, _ = self.call("POST", "/api/sync/remotes", {
                "name": "origin", "url": "https://git.internal.example/a.git",
                "enabled": False, "platform": "github", "repoType": "",
            })
        self.assertEqual(status, 400)
        with self.db.transaction() as conn:
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM gw_sync_remotes WHERE uid = ?", (UID1,)).fetchone()[0], 0)

    def test_legacy_internal_remote_row_blocked_before_git(self) -> None:
        with self.db.transaction() as conn:
            conn.execute(
                "INSERT INTO gw_sync_remotes (id, uid, name, url, branch, auth_user, token_enc, enabled,"
                " platform, repo_type, created_ts, updated_ts)"
                " VALUES ('r-ssrf', ?, 'origin', 'http://169.254.169.254/latest/meta-data', 'main', '', '', 1,"
                " 'github', '', 1, 1)",
                (UID1,),
            )
        with mock.patch.object(SYNC, "_git", side_effect=AssertionError("内网远端不应调用 git")):
            status, body = self.call("POST", "/api/sync/remotes/r-ssrf/test")
        self.assertEqual((status, body.get("code")), (400, "INVALID_ARGUMENT"))

    def test_credentials_via_extra_header_not_url(self) -> None:
        rid = self.create_remote()
        captured: list[dict[str, Any]] = []
        def fake_git(args: list[str], **kw: Any) -> str:
            captured.append({"args": args, "extra_env": kw.get("extra_env")})
            return ""
        with mock.patch.object(SYNC, "_git", fake_git):
            status, body = self.call("POST", f"/api/sync/remotes/{rid}/test")
        self.assertEqual((status, body["ok"]), (200, True))
        self.assertEqual(len(captured), 1)
        self.assertIn("https://github.com/alice/demo.git", captured[0]["args"])
        self.assertFalse(any("@" in str(a) for a in captured[0]["args"]))
        env = captured[0]["extra_env"]
        self.assertEqual(env["GIT_CONFIG_KEY_0"], "http.extraHeader")
        self.assertTrue(env["GIT_CONFIG_VALUE_0"].startswith("Authorization: Basic "))
        b64 = env["GIT_CONFIG_VALUE_0"].split("Basic ", 1)[1]
        self.assertEqual(base64.b64decode(b64).decode(), "alice:ghp_SUPER_SECRET_9876")

    def test_stderr_with_token_never_returned_or_persisted(self) -> None:
        rid = self.create_remote()
        token = "ghp_SUPER_SECRET_9876"
        with mock.patch.object(SYNC, "_git", side_effect=SYNC._GitFailure(
                "auth", f"fatal: Authentication failed for 'https://oauth2:{token}@github.com/alice/demo.git'")):
            status, body = self.call("POST", f"/api/sync/remotes/{rid}/test")
        self.assertEqual(status, 200)
        self.assertFalse(body["ok"])
        self.assertNotIn(token, json.dumps(body, ensure_ascii=False))
        self.assertIn("***@", body["error"])
        with self.db.transaction() as conn:
            last_error = conn.execute("SELECT last_error FROM gw_sync_remotes WHERE id = ?", (rid,)).fetchone()["last_error"]
        self.assertNotIn(token, last_error or "")
        self.assertIn("***@", last_error or "")
        # _git 自身对原始 stderr 也应脱敏
        proc = subprocess.CompletedProcess([], 128, b"", f"fatal: https://oauth2:{token}@github.com/a/b.git".encode())
        with mock.patch.object(SYNC.subprocess, "run", return_value=proc):
            with self.assertRaises(SYNC._GitFailure) as caught:
                SYNC._git(["ls-remote", "--", "https://github.com/a/b.git"])
        self.assertNotIn(token, str(caught.exception))
        self.assertIn("***@", str(caught.exception))


class ProgressHubBoundsTest(SyncRoutesBaseTest):
    def test_entries_bounded_by_lru_and_ttl(self) -> None:
        hub = SK.ProgressHub()
        with mock.patch.object(SK, "MAX_HUB_ENTRIES", 3), mock.patch.object(SK, "HUB_ENTRY_TTL_S", 0.02):
            for i in range(8):
                hub.emit(f"u/s{i}", {"phase": "init", "percent": 0})
            self.assertLessEqual(len(hub._entries), 3)
            time.sleep(0.04)
            hub.snapshot("u/s7")  # 触发淘汰
            self.assertEqual(len(hub._entries), 1)

    def test_slow_subscriber_deregistered_and_subscriber_count_bounded(self) -> None:
        hub = SK.ProgressHub()
        with mock.patch.object(SK, "MAX_SUBSCRIBER_QUEUE", 2), \
                mock.patch.object(SK, "MAX_SUBSCRIBERS_PER_ENTRY", 3):
            subs = [hub.subscribe("u/s") for _ in range(5)]
            entry = hub._entries["u/s"]
            self.assertLessEqual(len(entry.subscribers), 3)
            for i in range(10):
                hub.emit("u/s", {"phase": "copyin", "percent": i})
            self.assertEqual(len(entry.subscribers), 0)  # 消费慢的订阅者全部注销

    def test_pipeline_exception_converges_to_readable_summary(self) -> None:
        sid = SK._create_skill_row(self.db, UID1, name="boom-skill", description="",
                                   when_to_use="", body="x", status="installing", install_mode="local")
        job = SK._Job(UID1, sid, db=self.db, data_dir=self.data)
        with mock.patch.object(SK, "run_install_pipeline", side_effect=RuntimeError("sensitive /tmp/secret-path leak")):
            SK.QUEUE.enqueue(job)
            time.sleep(0.5)  # 不与工作线程并发开 SQLite 连接（Windows WAL 限制）
        with self.db.transaction() as conn:
            row = conn.execute("SELECT status, install_error FROM gw_skills WHERE id = ?", (sid,)).fetchone()
        self.assertEqual(row["status"], "failed")
        self.assertIn("SKILL_INSTALL_FAILED", row["install_error"])
        self.assertNotIn("sensitive", row["install_error"])
        self.assertNotIn("/tmp/secret-path", row["install_error"])
        events = SK.HUB.snapshot(f"{UID1}/{sid}")
        self.assertTrue(events)
        self.assertEqual(events[-1].get("code"), "SKILL_INSTALL_FAILED")
        self.assertNotIn("RuntimeError", json.dumps(events, ensure_ascii=False))


class TarArchiveTest(SyncRoutesBaseTest):
    """P0-1：tar/tar.gz 分支的路径穿越、非常规成员、坏包 400 与 tar bomb。"""

    def test_tar_path_traversal_and_symlink_rejected_as_400(self) -> None:
        for raw in (
            make_tar({"SKILL.md": SKILL_MD, "../evil.txt": b"x"}),
            make_tar({"SKILL.md": SKILL_MD}, symlink=("link", "/etc/passwd")),
            make_tar({"SKILL.md": SKILL_MD, "/abs/evil.txt": b"x"}, mode="w"),
        ):
            with self.assertRaises(SK.ArchiveError):
                SK.unpack_archive(raw, self.data / "tar-out")
            with self.assertRaises(H.RouteError) as caught:
                SK.install_zip_upload(UID1, make_multipart(raw), "multipart/form-data; boundary=x", self.ctx())
            self.assertEqual(caught.exception.status, 400)

    def test_corrupt_tar_and_zip_normalized_to_400(self) -> None:
        with self.assertRaises(H.RouteError) as caught:
            SK.install_zip_upload(UID1, make_multipart(b"not a tar nor zip"),
                                  "multipart/form-data; boundary=x", self.ctx())
        self.assertEqual(caught.exception.status, 400)

    def test_tar_bomb_and_single_count_semantics(self) -> None:
        bomb = make_tar({"SKILL.md": SKILL_MD, "bomb.bin": b"\0" * (2 * 1024 * 1024)})
        with mock.patch.object(SK, "MAX_FILE_BYTES", 1024):
            with self.assertRaises(H.RouteError) as caught:
                SK.install_zip_upload(UID1, make_multipart(bomb),
                                      "multipart/form-data; boundary=x", self.ctx())
        self.assertEqual(caught.exception.status, 400)
        # 与 zip 同标准：3 个 100B 条目在总量 250B 时应仅第 3 个触发（修复 tar 重复计数）
        three = make_tar({f"f{i}.txt": b"x" * 100 for i in range(3)}, mode="w")
        dest = self.data / "tar-count"
        with mock.patch.object(SK, "MAX_TOTAL_BYTES", 250):
            with self.assertRaises(SK.ArchiveError) as caught:
                SK.unpack_archive(three, dest)
        self.assertIn("总量", str(caught.exception))
        self.assertEqual(len(list(dest.glob("*.txt"))), 2)


class SkillsHttpPredispatchTest(SyncRoutesBaseTest):
    """P0-2：真实 HTTP 层验证 install-zip 预分发错误码与 install-events SSE 断连注销/心跳。"""

    def setUp(self) -> None:
        super().setUp()
        self.app = GatewayApp(GatewayConfig(
            host="127.0.0.1", port=0, data_dir=self.data, rtc_http_url=self.mock.url,
        ))
        self.server = self.app.make_server()
        self.port = self.server.server_address[1]
        self.base = f"http://127.0.0.1:{self.port}"
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.jar = http.cookiejar.CookieJar()
        self.opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(self.jar))
        status, body = self.req_json("POST", "/api/auth/register", {"username": "http-alice", "password": "pw123456"})
        self.assertEqual(status, 200, body)

    def tearDown(self) -> None:
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=3)
        super().tearDown()

    def req_json(self, method: str, path: str, body: dict[str, Any] | None = None) -> tuple[int, Any]:
        data = json.dumps(body).encode("utf-8") if body is not None else None
        req = urllib.request.Request(self.base + path, data=data, method=method,
                                     headers={"Content-Type": "application/json"})
        try:
            with self.opener.open(req, timeout=5) as resp:
                return resp.status, json.loads(resp.read().decode("utf-8"))
        except urllib.error.HTTPError as exc:
            with exc:
                return exc.code, json.loads(exc.read().decode("utf-8"))

    def req_raw(self, method: str, path: str, raw: bytes, content_type: str) -> tuple[int, bytes]:
        req = urllib.request.Request(self.base + path, data=raw, method=method,
                                     headers={"Content-Type": content_type})
        try:
            with self.opener.open(req, timeout=5) as resp:
                return resp.status, resp.read()
        except urllib.error.HTTPError as exc:
            with exc:
                return exc.code, exc.read()

    def test_install_zip_http_413_400_and_success(self) -> None:
        # 超长 Content-Length 直接 413（不实际传输 65MB，避免 Windows 连接重置掩盖状态码）
        cookie = "; ".join(f"{c.name}={c.value}" for c in self.jar)
        sock = socket.create_connection(("127.0.0.1", self.port), timeout=3)
        sock.sendall((
            f"POST /api/skills/install-zip HTTP/1.1\r\nHost: 127.0.0.1:{self.port}\r\n"
            f"Cookie: {cookie}\r\nContent-Type: multipart/form-data; boundary=x\r\n"
            f"Content-Length: {SK.MAX_ZIP_BYTES + (1 << 20) + 1}\r\n\r\n"
        ).encode("ascii"))
        f = sock.makefile("rb")
        status = int(f.readline().split()[1])
        headers = {}
        while True:
            line = f.readline()
            if not line.strip():
                break
            k, _, v = line.decode("latin-1").partition(":")
            headers[k.lower()] = v.strip()
        body = f.read(int(headers.get("content-length", 0)))
        sock.close()
        self.assertEqual(status, 413)
        self.assertEqual(json.loads(body)["code"], "BODY_TOO_LARGE")
        status, body = self.req_raw("POST", "/api/skills/install-zip", b"x", "text/plain")
        self.assertEqual((status, json.loads(body)["code"]), (400, "INVALID_ARGUMENT"))
        status, body = self.req_raw("POST", "/api/skills/install-zip",
                                    make_multipart(b"not a zip"), "multipart/form-data; boundary=x")
        self.assertEqual((status, json.loads(body)["code"]), (400, "INVALID_ARGUMENT"))
        status, body = self.req_raw("POST", "/api/skills/install-zip",
                                    make_multipart(make_zip({"SKILL.md": SKILL_MD})),
                                    "multipart/form-data; boundary=x")
        self.assertEqual(status, 200)
        self.assertTrue(json.loads(body)["id"])

    def test_install_events_http_404_sse_terminal_and_no_double_json(self) -> None:
        status, body = self.req_json("GET", "/api/skills/no-such/install-events")
        self.assertEqual((status, body["code"]), (404, "NOT_FOUND"))
        status, skill = self.req_json("POST", "/api/skills", {"content": SKILL_MD.decode()})
        self.assertEqual(status, 200)
        req = urllib.request.Request(self.base + f"/api/skills/{skill['id']}/install-events", method="GET")
        with self.opener.open(req, timeout=5) as resp:
            raw = resp.read()
            self.assertEqual(resp.status, 200)
            self.assertEqual(resp.headers.get("Cache-Control"), "no-store")
            self.assertIn("text/event-stream", resp.headers.get("Content-Type", ""))
        text = raw.decode("utf-8")
        self.assertIn('"phase": "done"', text)
        self.assertNotIn("INTERNAL_ERROR", text)  # SseCompleted：无二次 JSON 补发

    def test_install_events_http_disconnect_unsubscribes(self) -> None:
        _, me = self.req_json("GET", "/api/auth/me")
        uid = me["uid"]
        sid = SK._create_skill_row(self.db, uid, name="sse-skill", description="",
                                   when_to_use="", body="x", status="installing", install_mode="local")
        key = f"{uid}/{sid}"
        SK.HUB.emit(key, {"phase": "container", "percent": 5})
        cookie = "; ".join(f"{c.name}={c.value}" for c in self.jar)
        sock = socket.create_connection(("127.0.0.1", self.port), timeout=3)
        sock.sendall((
            f"GET /api/skills/{sid}/install-events HTTP/1.1\r\n"
            f"Host: 127.0.0.1:{self.port}\r\nCookie: {cookie}\r\n\r\n"
        ).encode("ascii"))
        f = sock.makefile("rb")
        while f.readline().strip():
            pass  # 读完响应头
        first = f.readline()  # 读取首条 SSE 事件，确认服务端已进入生成器
        self.assertTrue(first.startswith(b"data: "), first)
        f.close()  # makefile 持 socket 引用，必须先关文件再关 socket
        sock.close()  # 客户端提前断连
        deadline = time.monotonic() + 3
        entry = SK.HUB._entries.get(key)
        while time.monotonic() < deadline and entry and entry.subscribers:
            time.sleep(0.02)
        self.assertTrue(entry is None or len(entry.subscribers) == 0)

    def test_sse_heartbeat_emitted_on_idle(self) -> None:
        _, me = self.req_json("GET", "/api/auth/me")
        uid = me["uid"]
        sid = SK._create_skill_row(self.db, uid, name="hb-skill", description="",
                                   when_to_use="", body="x", status="installing", install_mode="local")
        key = f"{uid}/{sid}"
        SK.HUB.emit(key, {"phase": "container", "percent": 5})

        class _FastQueue:
            def __init__(self, real: queue.Queue[Any]) -> None:
                self._real = real
                self._empty = 0

            def get(self, timeout: float | None = None) -> Any:
                if self._empty < 1:
                    self._empty += 1
                    raise queue.Empty()
                return SK._TERMINATE

        orig = SK.HUB.subscribe

        def fast_subscribe(k: str) -> Any:
            real = orig(k)
            entry = SK.HUB._entries[k]
            fast = _FastQueue(real)
            with entry.lock:
                entry.subscribers.remove(real)
                entry.subscribers.append(fast)
            return fast

        with mock.patch.object(SK.HUB, "subscribe", fast_subscribe):
            gen = SK.progress_stream(uid, sid, self.app.db)
            chunks = list(gen or [])
        self.assertIn(": ping\n\n", chunks)
        self.assertEqual(SK.HUB._entries[key].subscribers, [])


class _SyntheticDirEntry:
    """#363 确定性注入替身：模拟大目录中的目录项，不落真实文件。"""

    def __init__(self, name: str, path: str, *, is_dir: bool = False) -> None:
        self.name = name
        self.path = path
        self._is_dir = is_dir

    def is_dir(self, *, follow_symlinks: bool = False) -> bool:
        return self._is_dir

    def is_file(self, *, follow_symlinks: bool = False) -> bool:
        return not self._is_dir


class SkillFilesListingTest(SyncRoutesBaseTest):
    """#363：文件清单按前缀剪枝、有界遍历与分页语义。"""

    def _ready_skill(self, sid: str = "files_skill", uid: str = UID1) -> Path:
        with self.db.transaction() as conn:
            conn.execute(
                "INSERT INTO gw_skills (id, uid, name, created_ts, updated_ts) VALUES (?, ?, ?, ?, ?)",
                (sid, uid, "files-demo", 1700000000000, 1700000000000),
            )
        root = SK.skill_dir(self.config.data_dir, uid, sid)
        root.mkdir(parents=True, exist_ok=True)
        return root

    def _count_scandir(self):
        """包裹真实 os.scandir，统计实际打开目录数与读取目录项数。"""
        real = os.scandir
        stats: dict[str, Any] = {"dirs": [], "entries": 0}

        def counted(path):
            stats["dirs"].append(Path(path))
            it = real(path)
            try:
                for entry in it:
                    stats["entries"] += 1
                    yield entry
            finally:
                it.close()

        return stats, counted

    def test_files_sorted_first_200_with_bounded_scan(self) -> None:
        root = self._ready_skill()
        (root / "SKILL.md").write_text("---\nname: x\n---\n", encoding="utf-8")
        for i in range(260):
            (root / f"f{i:03d}.txt").write_text("x", encoding="utf-8")
        (root / "a-b.txt").write_text("x", encoding="utf-8")
        a_dir = root / "a"
        a_dir.mkdir()
        (a_dir / "nested.txt").write_text("x", encoding="utf-8")
        big = root / "zzz_big"
        big.mkdir()
        for i in range(300):
            (big / f"b{i:03d}.txt").write_text("x", encoding="utf-8")
        deep = root / "zzz_deep"
        for i in range(25):
            deep = deep / f"d{i:02d}"
        deep.mkdir(parents=True)
        (deep / "leaf.txt").write_text("x", encoding="utf-8")

        expected = [
            str(p.relative_to(root)).replace("\\", "/")
            for p in sorted(root.rglob("*"))
            if p.is_file() and not p.is_symlink()
            and str(p.relative_to(root)).replace("\\", "/") != "SKILL.md"
        ][:200]
        stats, counted = self._count_scandir()
        with mock.patch.object(SK.os, "scandir", side_effect=counted):
            status, body = self.call("GET", "/api/skills/files_skill/files")
        self.assertEqual(status, 200)
        self.assertEqual(body["files"], expected)
        self.assertEqual((body["limit"], body["offset"], body["truncated"]), (200, 0, True))
        self.assertLessEqual(stats["entries"], SK.MAX_FILE_LIST_SCAN)
        self.assertLess(stats["entries"], 500)
        self.assertNotIn(big, stats["dirs"])
        self.assertEqual([d for d in stats["dirs"] if d.is_relative_to(root / "zzz_deep")], [])

    def test_files_prefix_prunes_traversal_and_guards_boundary(self) -> None:
        root = self._ready_skill()
        (root / "SKILL.md").write_text("x", encoding="utf-8")
        keep = root / "keep"
        (keep / "sub").mkdir(parents=True)
        (keep / "a.txt").write_text("x", encoding="utf-8")
        (keep / "sub" / "b.txt").write_text("x", encoding="utf-8")
        other = root / "other"
        other.mkdir()
        for i in range(300):
            (other / f"o{i:03d}.txt").write_text("x", encoding="utf-8")

        stats, counted = self._count_scandir()
        with mock.patch.object(SK.os, "scandir", side_effect=counted):
            status, body = self.call("GET", "/api/skills/files_skill/files",
                                     query={"path": ["keep"]})
        self.assertEqual(status, 200)
        self.assertEqual(body["files"], ["keep/a.txt", "keep/sub/b.txt"])
        self.assertFalse(body["truncated"])
        self.assertEqual(set(stats["dirs"]), {keep, keep / "sub"})
        self.assertEqual(stats["entries"], 3)
        self.assertEqual(self.call("GET", "/api/skills/files_skill/files",
                                   query={"path": ["../.."]})[0], 400)
        self.assertEqual(self.call("GET", "/api/skills/files_skill/files",
                                   query={"path": ["missing"]})[0], 404)
        self.assertEqual(self.call("GET", "/api/skills/files_skill/files", uid=UID2)[0], 404)

    def test_files_prefix_rejects_symlink(self) -> None:
        root = self._ready_skill()
        (root / "real").mkdir()
        (root / "real" / "a.txt").write_text("x", encoding="utf-8")
        try:
            os.symlink(root / "real", root / "link", target_is_directory=True)
        except OSError as exc:
            self.skipTest(f"当前平台不允许创建符号链接：{exc}")
        self.assertEqual(self.call("GET", "/api/skills/files_skill/files",
                                   query={"path": ["link"]})[0], 400)
        self.assertEqual(self.call("GET", "/api/skills/files_skill/files",
                                   query={"path": ["link/sub"]})[0], 400)

    def test_files_pagination_and_param_validation(self) -> None:
        root = self._ready_skill()
        for i in range(12):
            (root / f"f{i:02d}.txt").write_text("x", encoding="utf-8")
        url = "/api/skills/files_skill/files"
        all_files = [f"f{i:02d}.txt" for i in range(12)]
        status, first = self.call("GET", url, query={"limit": ["5"]})
        self.assertEqual((status, first["files"], first["truncated"]), (200, all_files[:5], True))
        status, page2 = self.call("GET", url, query={"limit": ["5"], "offset": ["5"]})
        self.assertEqual((status, page2["files"], page2["truncated"]), (200, all_files[5:10], True))
        status, last = self.call("GET", url, query={"limit": ["5"], "offset": ["10"]})
        self.assertEqual((status, last["files"], last["truncated"]), (200, all_files[10:], False))
        for query in ({"limit": ["0"]}, {"limit": ["201"]}, {"offset": ["-1"]}, {"limit": ["abc"]}):
            self.assertEqual(self.call("GET", url, query=query)[0], 400)

    def test_files_20k_entries_scan_budget_deterministic(self) -> None:
        root = self._ready_skill()
        (root / "SKILL.md").write_text("x", encoding="utf-8")
        (root / "a").mkdir()
        (root / "a" / "x.txt").write_text("x", encoding="utf-8")
        (root / "a" / "y.txt").write_text("x", encoding="utf-8")
        synthetic = [
            _SyntheticDirEntry(f"f{i:05d}.txt", str(root / f"f{i:05d}.txt"))
            for i in range(20_000)
        ]
        expected = ["a/x.txt", "a/y.txt"] + [f"f{i:05d}.txt" for i in range(198)]
        real = os.scandir
        stats: dict[str, Any] = {"entries": 0}

        def counted(path):
            it = real(path)
            try:
                for entry in it:
                    stats["entries"] += 1
                    yield entry
                if Path(path) == root:
                    for entry in synthetic:
                        stats["entries"] += 1
                        yield entry
            finally:
                it.close()

        with mock.patch.object(SK.os, "scandir", side_effect=counted):
            status, body = self.call("GET", "/api/skills/files_skill/files")
        self.assertEqual(status, 200)
        self.assertEqual(body["files"], expected)
        self.assertTrue(body["truncated"])
        self.assertLessEqual(stats["entries"], SK.MAX_FILE_LIST_SCAN)


if __name__ == "__main__":
    unittest.main()
