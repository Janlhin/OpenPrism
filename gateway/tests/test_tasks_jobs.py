"""缝 A 回填：任务与定时任务端点测试 + 调度数学单元测试。

端到端部分对齐 test_api.py 风格（真实 HTTP 网关 + mock 缝 B）；
调度数学覆盖旧缺陷教训：#131 分钟取整、#120 周字段、#126 月末截断、#136 输入校验。
"""

from __future__ import annotations

import io
import json
import socket
import tempfile
import unittest
from contextlib import redirect_stderr
from datetime import datetime, timezone
from pathlib import Path
from typing import Any
from unittest import mock

from gateway.app import GatewayApp
from gateway.config import GatewayConfig
from gateway.db import GatewayDB
from gateway.routes.store import RouteStore
from gateway.schedule import TriggerError, next_due, parse_cron, validate_trigger, validate_tz_offset
from gateway.scheduler import Scheduler
from gateway.tests.helpers import MockRtcServer


def ts(iso: str) -> int:
    return int(datetime.fromisoformat(iso).replace(tzinfo=timezone.utc).timestamp() * 1000)


class ScheduleSemanticsTest(unittest.TestCase):
    """调度数学单元测试（纯函数，无 IO）。"""

    def test_cron_never_returns_at_or_before_anchor(self) -> None:
        # #131：锚点秒/毫秒非零时，nextDue 必须严格大于锚点，同分钟不重复触发
        anchor = ts("2026-07-01T10:01:00.020000")
        due = next_due({"kind": "cron", "expr": "* * * * *"}, anchor, 0)
        self.assertEqual(due, ts("2026-07-01T10:02:00"))
        self.assertGreater(due, anchor)

    def test_cron_weekday_zero_seven_and_step(self) -> None:
        # #120：0-6 合法且覆盖周日；*/2 周日不漏
        parse_cron("0 9 * * 0-6")
        fields = parse_cron("0 9 * * */2")
        self.assertIn(7, fields["dow"])
        self.assertEqual(fields["dow"], frozenset({2, 4, 6, 7}))
        # 从周一 00:30 起算，下一次是周二 09:00（周日归一为 7 后仍参与匹配）
        due = next_due({"kind": "cron", "expr": "0 9 * * */2"}, ts("2026-06-29T00:30:00"), 0)
        self.assertEqual(due, ts("2026-06-30T09:00:00"))

    def test_month_end_clamp(self) -> None:
        # #126：1 月 31 日 → 2 月 28 日（截断，不溢出到 3 月）
        trigger = {"kind": "monthly", "day": 31, "time": "08:00"}
        due = next_due(trigger, ts("2026-01-31T08:00:00"), 0)
        self.assertEqual(due, ts("2026-02-28T08:00:00"))
        # 闰年 2/29 在平年截断为 2/28
        yearly = validate_trigger({"kind": "yearly", "month": 2, "day": 29, "time": "09:00"})
        self.assertEqual(yearly["day"], 28)
        due = next_due(yearly, ts("2026-02-28T09:00:00"), 0)
        self.assertEqual(due, ts("2027-02-28T09:00:00"))

    def test_daily_weekly_next(self) -> None:
        due = next_due({"kind": "daily", "time": "08:00"}, ts("2026-12-31T09:00:00"), 0)
        self.assertEqual(due, ts("2027-01-01T08:00:00"))
        # 周字段含 0（周日）与 7 等价
        due = next_due({"kind": "weekly", "days": [0], "time": "09:00"}, ts("2026-12-30T10:00:00"), 0)
        self.assertEqual(due, ts("2027-01-03T09:00:00"))  # 2027-01-03 是周日

    def test_interval_bounds(self) -> None:
        trigger = validate_trigger({"kind": "interval", "every": 30, "unit": "minute", "startTs": ts("2026-12-31T00:00:00")})
        due = next_due(trigger, ts("2026-12-31T10:15:00"), 0)
        self.assertEqual(due, ts("2026-12-31T10:30:00"))
        ended = validate_trigger({"kind": "interval", "every": 1, "unit": "day", "startTs": ts("2026-12-01T00:00:00"), "endTs": ts("2026-12-05T23:59:59")})
        self.assertIsNone(next_due(ended, ts("2026-12-06T00:00:00"), 0))

    def test_next_due_with_nonzero_tz(self) -> None:
        # P0（#272 测试缺口）：tz≠0 的换日与归星期——此前调度数学几乎全部 tz=0
        from datetime import timedelta

        def local_at(ms: int, tz: int) -> datetime:
            return datetime.fromtimestamp(ms / 1000, tz=timezone(timedelta(minutes=tz)))

        # tz=480（UTC+8）：cron "5 0 * * *" 本地 00:05 = UTC 前一日 16:05，跨午夜换日
        due = next_due({"kind": "cron", "expr": "5 0 * * *"}, ts("2026-06-10T10:00:00"), 480)
        self.assertEqual(due, ts("2026-06-10T16:05:00"))
        self.assertEqual(local_at(due, 480).strftime("%Y-%m-%d %H:%M"), "2026-06-11 00:05")

        # tz=480：weekly days=[1]（周一）本地 00:30 = UTC 周日 16:30——按 UTC 归星期会错一天
        due = next_due({"kind": "weekly", "days": [1], "time": "00:30"}, ts("2026-06-08T12:00:00"), 480)
        self.assertEqual(due, ts("2026-06-14T16:30:00"))
        self.assertEqual(local_at(due, 480).isoweekday(), 1)  # 本地是周一
        self.assertEqual(local_at(due, 0).isoweekday(), 7)  # UTC 是周日

        # tz=-720 极值：daily 08:00 本地 = UTC 同日 20:00
        due = next_due({"kind": "daily", "time": "08:00"}, ts("2026-06-10T05:00:00"), -720)
        self.assertEqual(due, ts("2026-06-10T20:00:00"))
        self.assertEqual(local_at(due, -720).strftime("%Y-%m-%d %H:%M"), "2026-06-10 08:00")

        # tz=-720：weekly days=[7]（周日）本地 23:00 = UTC 次日 11:00——跨日归星期
        due = next_due({"kind": "weekly", "days": [7], "time": "23:00"}, ts("2026-06-08T10:00:00"), -720)
        self.assertEqual(due, ts("2026-06-08T11:00:00"))
        self.assertEqual(local_at(due, -720).isoweekday(), 7)
        self.assertEqual(local_at(due, 0).isoweekday(), 1)

    def test_input_validation_rejects_bad_values(self) -> None:
        # #136：非法 tz / enabled / 触发器在写入前拒绝
        with self.assertRaises(TriggerError):
            validate_tz_offset("abc")
        with self.assertRaises(TriggerError):
            validate_tz_offset(999_999_999)
        with self.assertRaises(TriggerError):
            validate_tz_offset(True)
        self.assertEqual(validate_tz_offset(480), 480)
        self.assertEqual(validate_tz_offset(-720), -720)
        with self.assertRaises(TriggerError):
            validate_trigger({"kind": "weekly", "days": [], "time": "08:00"})
        with self.assertRaises(TriggerError):
            validate_trigger({"kind": "cron", "expr": "61 * * * *"})
        with self.assertRaises(TriggerError):
            validate_trigger({"kind": "cron", "expr": "* * *"})
        # #120 修复后：标准 5 段 0-6 可创建
        ok = validate_trigger({"kind": "cron", "expr": "0 9 * * 0-6"})
        self.assertEqual(ok["expr"], "0 9 * * 0-6")


class SeamTasksJobsTest(unittest.TestCase):
    """任务 / 定时任务端到端：真实 HTTP 网关 + mock 缝 B。"""

    def setUp(self) -> None:
        import os

        self._prev_env = os.environ.get("OP_SCHEDULER_DISABLED")
        os.environ["OP_SCHEDULER_DISABLED"] = "1"  # 测试禁用后台 tick，调度验证走确定性单元测试
        self.tmp = tempfile.TemporaryDirectory()
        self.data = Path(self.tmp.name) / "data"
        self.mock = MockRtcServer()
        self.mock.__enter__()
        self.config = GatewayConfig(
            host="127.0.0.1",
            port=0,
            data_dir=self.data,
            rtc_http_url=self.mock.url,
            session_ttl_seconds=3600,
        )
        self.app = GatewayApp(self.config)
        self.server = self.app.make_server()
        self.port = self.server.server_address[1]
        self.base = f"http://127.0.0.1:{self.port}"
        import threading

        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        import http.cookiejar
        import urllib.request

        self.jar = http.cookiejar.CookieJar()
        self.opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(self.jar))
        self._register()
        self.store = RouteStore(self.app.db)

    def tearDown(self) -> None:
        import os

        self.app.scheduler.stop()
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=3)
        self.mock.__exit__(None, None, None)
        self.tmp.cleanup()
        if self._prev_env is None:
            os.environ.pop("OP_SCHEDULER_DISABLED", None)
        else:
            os.environ["OP_SCHEDULER_DISABLED"] = self._prev_env

    def req(self, method: str, path: str, body: dict[str, Any] | None = None) -> tuple[int, Any]:
        import urllib.error
        import urllib.request

        data = json.dumps(body).encode("utf-8") if body is not None else None
        req = urllib.request.Request(
            self.base + path, data=data, method=method,
            headers={"Content-Type": "application/json"},
        )
        try:
            with self.opener.open(req, timeout=5) as resp:
                return resp.status, json.loads(resp.read().decode("utf-8"))
        except urllib.error.HTTPError as exc:
            with exc:
                return exc.code, json.loads(exc.read().decode("utf-8"))

    def _register(self) -> None:
        status, _ = self.req("POST", "/api/auth/register", {"username": "eve", "password": "password123"})
        assert status == 200

    def seed_job(self, *, output_dir: str | None = None, sources: list[str] | None = None, disabled_sources: list[str] | None = None) -> dict[str, Any]:
        from gateway.routes.handlers import _job_output_root

        if output_dir is None:
            output_dir = str(_job_output_root(self.app.config.data_dir, self.req_uid))
        job = self.store.insert_job(
            self.req_uid,
            "job-test-1",
            {
                "title": "晨间简报",
                "promptTemplate": "汇总下列来源，写 200 字简报",
                "toolAllowlist": ["fetch_url"],
                "outputDir": output_dir,
                "requireReview": True,
                "cron": "30 8 * * *",
                "sources": sources or [],
            },
        )
        for url in disabled_sources or []:
            self.store.insert_job_source(self.req_uid, job["jobId"], url, enabled=False)
        return job

    @property
    def req_uid(self) -> str:
        return self.req("GET", "/api/auth/me")[1]["uid"]

    # ── tasks ────────────────────────────────────────────────
    def test_task_crud_lifecycle(self) -> None:
        status, task = self.req("POST", "/api/tasks", {
            "title": "睡觉提醒", "instruction": "提醒用户睡觉",
            "trigger": {"kind": "daily", "time": "23:00"},
            "tzOffsetMinutes": 480, "notifyChannel": "inapp",
        })
        self.assertEqual(status, 200)
        self.assertEqual(task["trigger"], {"kind": "daily", "time": "23:00"})
        self.assertTrue(task["enabled"])
        tid = task["id"]

        status, listing = self.req("GET", "/api/tasks")
        self.assertEqual(status, 200)
        self.assertEqual(len(listing), 1)
        self.assertEqual(listing[0]["id"], tid)

        status, updated = self.req("PUT", f"/api/tasks/{tid}", {
            "trigger": {"kind": "weekly", "days": [0, 6], "time": "09:30"},
        })
        self.assertEqual(status, 200)
        self.assertEqual(updated["trigger"]["days"], [6, 7])  # #120：0 归一为 7

        status, body = self.req("DELETE", f"/api/tasks/{tid}")
        self.assertEqual(status, 200)
        self.assertTrue(body["ok"])
        self.assertEqual(self.req("GET", "/api/tasks")[1], [])

    def test_task_validation_rejects_bad_input(self) -> None:
        # #136：非法 tz 拒绝
        status, body = self.req("POST", "/api/tasks", {
            "title": "x", "instruction": "y",
            "trigger": {"kind": "daily", "time": "08:00"}, "tzOffsetMinutes": "abc",
        })
        self.assertEqual(status, 400)
        # #120/#131 落实后标准表达式可通过；坏表达式拒绝
        status, body = self.req("POST", "/api/tasks", {
            "title": "x", "instruction": "y",
            "trigger": {"kind": "cron", "expr": "0 9 * * 0-6"}, "tzOffsetMinutes": 0,
        })
        self.assertEqual(status, 200)
        task_id = body["id"]
        status, _ = self.req("PUT", f"/api/tasks/{task_id}", {"enabled": "false"})
        self.assertEqual(status, 400)  # #136：enabled 必须布尔
        status, _ = self.req("PUT", f"/api/tasks/{task_id}", {"trigger": {"kind": "cron", "expr": "61 * * * *"}})
        self.assertEqual(status, 400)

    def test_task_run_and_runs(self) -> None:
        _, task = self.req("POST", "/api/tasks", {
            "title": "呼吸提醒", "instruction": "深呼吸",
            "trigger": {"kind": "cron", "expr": "0 * * * *"}, "tzOffsetMinutes": 480,
        })
        tid = task["id"]
        status, body = self.req("POST", f"/api/tasks/{tid}/run")
        self.assertEqual(status, 200)
        self.assertTrue(body["ok"])
        status, runs = self.req("GET", f"/api/tasks/{tid}/runs")
        self.assertEqual(status, 200)
        self.assertEqual(len(runs), 1)
        self.assertEqual(runs[0]["status"], "ran")
        # 通知已落站内通道
        self.assertGreaterEqual(len(self.store.list_notifications(self.req_uid)), 1)

    def test_task_templates_and_recipes(self) -> None:
        status, templates = self.req("GET", "/api/tasks/templates")
        self.assertEqual(status, 200)
        builtins = {t["builtin"] for t in templates}
        self.assertEqual(builtins, {"daily-brief", "daily-report", "weekly-review"})
        status, recipes = self.req("GET", "/api/tasks/recipes")
        self.assertEqual(status, 200)
        self.assertIsInstance(recipes, list)
        # 内置任务恢复默认文案
        _, task = self.req("POST", "/api/tasks", {
            "title": "每日晨间简报", "instruction": "改过的指令",
            "trigger": {"kind": "daily", "time": "08:30"}, "tzOffsetMinutes": 0,
            "builtin": "daily-brief",
        })
        status, updated = self.req("PUT", f"/api/tasks/{task['id']}", {"resetInstruction": True})
        self.assertEqual(status, 200)
        self.assertEqual(updated["instruction"], "汇总昨天的事件流水与今日计划，给用户一份简短晨报。")

    # ── jobs ─────────────────────────────────────────────────
    def test_jobs_list_enable_and_run(self) -> None:
        from gateway.routes.handlers import _job_output_root

        output_dir = _job_output_root(self.app.config.data_dir, self.req_uid)
        job = self.seed_job(output_dir=str(output_dir))
        status, listing = self.req("GET", "/api/jobs")
        self.assertEqual(status, 200)
        self.assertEqual(len(listing), 1)
        self.assertEqual(listing[0]["jobId"], job["jobId"])
        self.assertEqual(listing[0]["title"], "晨间简报")
        self.assertTrue(listing[0]["enabled"])
        self.assertIsNotNone(listing[0].get("nextRunAt"))

        status, toggled = self.req("POST", f"/api/jobs/{job['jobId']}/enable", {"enabled": False})
        self.assertEqual(status, 200)
        self.assertFalse(toggled["enabled"])

        status, body = self.req("POST", f"/api/jobs/{job['jobId']}/enable", {"enabled": "yes"})
        self.assertEqual(status, 400)

        status, _ = self.req("POST", f"/api/jobs/{job['jobId']}/enable", {"enabled": True})
        self.assertEqual(status, 200)
        status, run = self.req("POST", f"/api/jobs/{job['jobId']}/run")
        self.assertEqual(status, 200)
        self.assertEqual(run["status"], "pending_review")  # requireReview
        self.assertEqual(run["jobId"], job["jobId"])
        output = Path(run["outputPath"])
        self.assertEqual(output.parent, output_dir / job["jobId"])  # #97：按任务子目录隔离
        self.assertTrue(output.exists())
        text = output.read_text(encoding="utf-8")
        self.assertIn("晨间简报", text)
        self.assertIn("汇总下列来源", text)

        status, runs = self.req("GET", f"/api/jobs/{job['jobId']}/runs")
        self.assertEqual(status, 200)
        self.assertEqual(len(runs), 1)

    def test_jobs_next_run_at_uses_user_timezone(self) -> None:
        # 🟠 272-2：nextRunAt 与 _dispatch_jobs 同用用户 tz_offset_minutes
        from gateway.schedule import next_due, validate_trigger

        self.seed_job()
        uid = self.req_uid
        self.app.db.update_user_profile(uid, {"tz_offset_minutes": 480})  # UTC+8
        anchor = ts("2026-12-31T00:00:00")
        with self.app.db.transaction() as conn:
            conn.execute("UPDATE gw_jobs SET updated_ts = ? WHERE uid = ?", (anchor, uid))
        status, listing = self.req("GET", "/api/jobs")
        self.assertEqual(status, 200)
        # cron "30 8 * * *" 本地 08:30（UTC+8）= UTC 00:30；tz=0 会错算成 UTC 08:30
        self.assertEqual(listing[0]["nextRunAt"], ts("2026-12-31T00:30:00"))
        self.assertEqual(
            listing[0]["nextRunAt"],
            next_due(validate_trigger({"kind": "cron", "expr": "30 8 * * *"}), anchor, 480),
        )
        # UTC-5：本地 08:30 = UTC 13:30
        self.app.db.update_user_profile(uid, {"tz_offset_minutes": -300})
        status, listing = self.req("GET", "/api/jobs")
        self.assertEqual(status, 200)
        self.assertEqual(listing[0]["nextRunAt"], ts("2026-12-31T13:30:00"))

    def test_job_run_skips_disabled_sources(self) -> None:
        # #113：禁用源不抓取、不计入缺源说明
        self.seed_job(
            sources=["http://127.0.0.1:1/unreachable"],
            disabled_sources=["http://127.0.0.1:1/disabled"],
        )
        job_id = "job-test-1"
        status, run = self.req("POST", f"/api/jobs/{job_id}/run")
        self.assertEqual(status, 200)
        self.assertEqual(run["status"], "partial")
        self.assertEqual(run["errorCode"], "SOURCES_PARTIAL")
        self.assertNotIn("disabled", run.get("outputPath") or "")

    def test_job_run_conflict_on_running(self) -> None:
        # #109：同 (job, runDate) 已有 running 行时 409
        # （running 行需新鲜：超 30 分钟的遗留行按 stale 自愈转 failed，见 JobGuardrailsTest）
        from gateway.db import now_ms

        self.seed_job()
        uid = self.req_uid
        # run_date 由服务端按当前时间取本地日期，不能用固定日期，否则跨天后冲突检查对不上
        run_date = datetime.now(timezone.utc).strftime("%Y-%m-%d")
        self.store.begin_job_run(uid, "job-test-1", run_date, "run-running", now_ms() - 60_000)
        status, body = self.req("POST", "/api/jobs/job-test-1/run")
        self.assertEqual(status, 409)
        self.assertEqual(body["code"], "RUN_CONFLICT")

    def test_concurrent_http_job_run_only_one_wins(self) -> None:
        # PR #272 评审发现：手动 /run 与调度 tick 并发时 BEGIN IMMEDIATE + 部分唯一索引
        # 保证仅一次执行，其余返回 409 RUN_CONFLICT（不得 SQLITE_BUSY/500）
        import threading
        import urllib.error
        import urllib.request

        import time
        from unittest import mock

        self.seed_job(sources=["http://public.example/slow"])
        cookie = "; ".join(f"{c.name}={c.value}" for c in self.jar)
        url = self.base + "/api/jobs/job-test-1/run"
        barrier = threading.Barrier(4)
        results: list[tuple[int, Any]] = []

        def run_once() -> None:
            req = urllib.request.Request(url, data=b"", method="POST", headers={"Cookie": cookie})
            barrier.wait(timeout=5)
            try:
                with urllib.request.urlopen(req, timeout=10) as resp:
                    results.append((resp.status, json.loads(resp.read().decode("utf-8"))))
            except urllib.error.HTTPError as exc:
                with exc:
                    results.append((exc.code, json.loads(exc.read().decode("utf-8"))))

        # 让首个 run 持 running 行约 0.4s，确保其余并发请求都落在同一冲突窗口内
        with mock.patch("gateway.routes.handlers._fetch_source", side_effect=lambda url: (time.sleep(0.4), "ok")[1]):
            threads = [threading.Thread(target=run_once) for _ in range(4)]
            for t in threads:
                t.start()
            for t in threads:
                t.join(timeout=15)
                self.assertFalse(t.is_alive())
        self.assertEqual(len(results), 4)
        self.assertEqual(sorted(status for status, _ in results), [200, 409, 409, 409])
        for status, body in results:
            if status == 409:
                self.assertEqual(body["code"], "RUN_CONFLICT")
        self.assertEqual(len(self.store.list_job_runs(self.req_uid, "job-test-1")), 1)


class SchedulerDispatchTest(unittest.TestCase):
    """调度器 tick 的确定性验证（不依赖真实时钟）。"""

    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.db = GatewayDB(Path(self.tmp.name) / "data" / "gateway.db")
        self.store = RouteStore(self.db)
        self.scheduler = Scheduler(self.db)

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def test_task_overdue_beyond_24h_is_skipped(self) -> None:
        created = ts("2026-12-30T00:00:00")
        row = self.db.insert_task("u1", "旧任务", "指令", {"kind": "daily", "time": "08:00"})
        self.store.put_task_meta("u1", row["id"], tz_offset_minutes=0)
        with self.db.transaction() as conn:
            conn.execute("UPDATE tasks SET created_ts = ?, enabled = 1 WHERE id = ?", (created, row["id"]))
        now = ts("2027-01-02T09:00:00")  # 锚 = created（2026-12-30），距 now 超 24h
        summary = self.scheduler.tick(now)
        runs = self.store.list_task_runs("u1", row["id"])
        self.assertGreaterEqual(summary["tasksSkipped"] + summary["tasksRan"], 1)
        self.assertEqual(len(runs), 1)
        self.assertEqual(runs[0]["status"], "skipped")  # created 距 now 超 24h：跳过留痕
        with self.db.transaction() as conn:
            last = conn.execute("SELECT last_run_ts FROM tasks WHERE id = ?", (row["id"],)).fetchone()[0]
        self.assertEqual(last, now)  # 锚点推进，防连环补跑

    def test_task_due_within_window_runs(self) -> None:
        row = self.db.insert_task("u2", "准时任务", "指令", {"kind": "daily", "time": "08:00"})
        self.store.put_task_meta("u2", row["id"], tz_offset_minutes=0)
        now = ts("2026-12-31T08:00:30")
        # created_ts 默认为真实 now（未来相对测试锚点）——显式锚定到窗口内
        with self.db.transaction() as conn:
            conn.execute("UPDATE tasks SET created_ts = ? WHERE id = ?", (ts("2026-12-30T08:00:00"), row["id"]))
        summary = self.scheduler.tick(now)
        self.assertEqual(summary["tasksRan"], 1)
        runs = self.store.list_task_runs("u2", row["id"])
        self.assertEqual(runs[0]["status"], "ran")

    def test_invalid_trigger_is_disabled_not_looped(self) -> None:
        # #136：非法触发器绝不进入调度器——记 failed 并停用，不无限重复触发
        row = self.db.insert_task("u3", "坏触发器", "指令", {"kind": "daily", "time": "99:99"})
        self.store.put_task_meta("u3", row["id"], tz_offset_minutes=0)
        with self.db.transaction() as conn:
            conn.execute("UPDATE tasks SET created_ts = ? WHERE id = ?", (ts("2026-12-30T00:00:00"), row["id"]))
        summary = self.scheduler.tick(ts("2026-12-31T09:00:00"))
        self.assertEqual(summary["tasksRan"], 0)
        runs = self.store.list_task_runs("u3", row["id"])
        self.assertEqual(runs[0]["status"], "failed")
        with self.db.transaction() as conn:
            enabled = conn.execute("SELECT enabled FROM tasks WHERE id = ?", (row["id"],)).fetchone()[0]
        self.assertEqual(enabled, 0)

    def test_job_dispatch_writes_output(self) -> None:
        from gateway.routes.handlers import _job_output_root

        output_dir = _job_output_root(self.db.path.parent, "u4")
        self.store.insert_job("u4", "job-sched", {
            "title": "调度简报", "outputDir": str(output_dir), "cron": "0 9 * * *",
        })
        with self.db.transaction() as conn:
            conn.execute("UPDATE gw_jobs SET updated_ts = ? WHERE job_id = 'job-sched'", (ts("2026-12-30T09:00:00"),))
        now = ts("2026-12-31T09:01:00")
        summary = self.scheduler.tick(now)
        self.assertEqual(summary["jobsRan"], 1)
        produced = list((output_dir / "job-sched").glob("*.md"))
        self.assertEqual(len(produced), 1)
        self.assertEqual(produced[0].name, "2026-12-31.md")
        # 再次 tick：锚点已推进到 run 记录，不重复触发
        summary = self.scheduler.tick(now + 60_000)
        self.assertEqual(summary["jobsRan"], 0)

    def test_job_catchup_window_skips_old_dues_and_runs_today_once(self) -> None:
        # 🟠 272-1：停机 3 天后只补当日一次，超时日 skipped 留痕并推进锚点
        from gateway.routes.handlers import _job_output_root

        uid = "u5"
        output_dir = _job_output_root(self.db.path.parent, uid)
        self.store.insert_job(uid, "job-catchup", {
            "title": "停机补跑验证", "outputDir": str(output_dir), "cron": "0 9 * * *",
        })
        with self.db.transaction() as conn:
            conn.execute(
                "UPDATE gw_jobs SET updated_ts = ? WHERE job_id = 'job-catchup'",
                (ts("2026-12-29T09:00:00"),),
            )
        now = ts("2027-01-01T09:01:00")  # 停机 3 天；当日 09:00 due 落在 24h 窗口内
        summary = self.scheduler.tick(now)
        self.assertEqual(summary["jobsRan"], 1)
        runs = sorted(self.store.list_job_runs(uid, "job-catchup"), key=lambda r: r["runDate"])
        self.assertEqual([r["status"] for r in runs], ["skipped", "skipped", "ok"])
        self.assertEqual([r["runDate"] for r in runs], ["2026-12-30", "2026-12-31", "2027-01-01"])
        produced = list((output_dir / "job-catchup").glob("*.md"))
        self.assertEqual([p.name for p in produced], ["2027-01-01.md"])
        # 锚点已推进到 now，下一 tick 不再补跑或重复留痕
        self.assertEqual(self.scheduler.tick(now + 60_000)["jobsRan"], 0)
        self.assertEqual(len(self.store.list_job_runs(uid, "job-catchup")), 3)

    def test_job_catchup_skips_are_bounded_for_minutely_cron(self) -> None:
        # 分钟级 cron + 停机 3 天：skipped 留痕有硬上限，防磁盘堆积
        from gateway.routes.handlers import _job_output_root
        from gateway.scheduler import _MAX_JOB_CATCHUP_SKIPS

        uid = "u6"
        output_dir = _job_output_root(self.db.path.parent, uid)
        self.store.insert_job(uid, "job-storm", {
            "title": "风暴验证", "outputDir": str(output_dir), "cron": "* * * * *",
        })
        with self.db.transaction() as conn:
            conn.execute(
                "UPDATE gw_jobs SET updated_ts = ? WHERE job_id = 'job-storm'",
                (ts("2026-12-29T09:00:00"),),
            )
        now = ts("2027-01-01T09:01:00")
        summary = self.scheduler.tick(now)
        self.assertEqual(summary["jobsRan"], 1)
        runs = self.store.list_job_runs(uid, "job-storm")
        self.assertEqual(len(runs), _MAX_JOB_CATCHUP_SKIPS + 1)
        self.assertEqual(sum(1 for r in runs if r["status"] == "skipped"), _MAX_JOB_CATCHUP_SKIPS)
        produced = list((output_dir / "job-storm").glob("*.md"))
        self.assertEqual([p.name for p in produced], ["2027-01-01.md"])

    # ── #321：tick 失败留痕 ──────────────────────────────────
    def _drive_loop(self, scheduler: Scheduler, tick_side_effect: Any) -> str:
        """确定性驱动 _loop：wait 注入为立即检查 stop 标志，tick 行为由用例给定。"""
        scheduler._stop.clear()
        stderr = io.StringIO()
        with mock.patch.object(scheduler._stop, "wait", side_effect=lambda _t: scheduler._stop.is_set()), \
                mock.patch.object(scheduler, "tick", side_effect=tick_side_effect), \
                redirect_stderr(stderr):
            scheduler._loop()
        return stderr.getvalue()

    def _scheduler_events(self) -> list[dict[str, Any]]:
        with self.db.transaction() as conn:
            rows = conn.execute("SELECT ts, kind, detail FROM gw_scheduler_events ORDER BY seq").fetchall()
        return [{"ts": r["ts"], "kind": r["kind"], "detail": r["detail"]} for r in rows]

    def test_consecutive_failures_trace_then_recover(self) -> None:
        # #321：连续失败达阈值落一条 failed 留痕（之后失败不重复落），恢复正常落 recovered 并清零
        scheduler = self.scheduler
        calls = {"n": 0}

        def fake_tick(now: int | None = None) -> dict[str, int]:
            calls["n"] += 1
            if calls["n"] <= 4:
                raise RuntimeError("database is locked")
            scheduler._stop.set()  # 第 5 次 tick 恢复正常，循环随后退出
            return {"tasksRan": 0, "tasksSkipped": 0, "jobsRan": 0}

        stderr = self._drive_loop(scheduler, fake_tick)
        self.assertEqual(calls["n"], 5)
        # 每次失败都有 stderr 留痕，且第 3 次起不再重复落 failed
        self.assertIn("连续第 1 次", stderr)
        self.assertIn("连续第 3 次", stderr)
        self.assertIn("连续第 4 次", stderr)
        self.assertIn("database is locked", stderr)
        events = self._scheduler_events()
        self.assertEqual([e["kind"] for e in events], ["failed", "recovered"])
        self.assertIn("连续失败 3 次", events[0]["detail"])
        self.assertIn("database is locked", events[0]["detail"])
        self.assertIn("恢复正常", events[1]["detail"])
        self.assertIn("此前连续失败 4 次", events[1]["detail"])
        # 计数已清零：新一轮偶发单次失败不再写库

        def single_failure(now: int | None = None) -> dict[str, int]:
            scheduler._stop.set()
            raise RuntimeError("偶发")

        stderr = self._drive_loop(scheduler, single_failure)
        self.assertIn("连续第 1 次", stderr)
        self.assertEqual([e["kind"] for e in self._scheduler_events()], ["failed", "recovered"])

    def test_single_sporadic_failure_does_not_write_trace(self) -> None:
        # #321：偶发单次异常只写 stderr，不写库，避免写爆
        scheduler = self.scheduler
        calls = {"n": 0}

        def flaky_tick(now: int | None = None) -> dict[str, int]:
            calls["n"] += 1
            if calls["n"] == 1:
                raise RuntimeError("偶发抖动")
            scheduler._stop.set()
            return {"tasksRan": 0, "tasksSkipped": 0, "jobsRan": 0}

        stderr = self._drive_loop(scheduler, flaky_tick)
        self.assertEqual(calls["n"], 2)
        self.assertIn("连续第 1 次", stderr)
        self.assertEqual(self._scheduler_events(), [])

    def test_failed_trace_write_failure_still_recovers(self) -> None:
        # #321：阈值当次 failed 留痕写库失败（如库被锁）不重写 failed、恢复仍落 recovered，防不对称记录
        scheduler = self.scheduler
        real_insert = scheduler.db.insert_scheduler_event
        calls = {"tick": 0, "insert": 0}

        def flaky_insert(kind: str, detail: str) -> None:
            if calls["insert"] == 0:
                calls["insert"] += 1
                raise RuntimeError("留痕写库被锁")
            real_insert(kind, detail)

        def fake_tick(now: int | None = None) -> dict[str, int]:
            calls["tick"] += 1
            if calls["tick"] <= 4:
                raise RuntimeError("database is locked")
            scheduler._stop.set()
            return {"tasksRan": 0, "tasksSkipped": 0, "jobsRan": 0}

        with mock.patch.object(scheduler.db, "insert_scheduler_event", side_effect=flaky_insert):
            stderr = self._drive_loop(scheduler, fake_tick)
        self.assertEqual(calls["tick"], 5)
        self.assertEqual(calls["insert"], 1)  # failed 留痕只尝试一次，后续失败不重复写库
        self.assertIn("留痕写入失败（kind=failed）", stderr)
        self.assertIn("连续第 3 次", stderr)
        self.assertEqual([e["kind"] for e in self._scheduler_events()], ["recovered"])


class JobGuardrailsTest(unittest.TestCase):
    """PR #272 评审发现回归：SSRF 守卫 / outputDir 收敛 / jobId 白名单 / stale running 自愈。"""

    def _make_store(self) -> tuple[RouteStore, Path]:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        data = Path(tmp.name) / "data"
        db = GatewayDB(data / "gateway.db")
        store = RouteStore(db)
        return store, data

    def test_fetch_source_rejects_non_http_schemes(self) -> None:
        # 🟠 #272：file:// 可经 urlopen 读本地文件写进产出 md——仅放行 http/https
        from gateway.routes.handlers import _fetch_source

        for url in ("file:///etc/passwd", "file:///C:/Windows/win.ini", "ftp://example.com/x", "", "C:/boot.ini"):
            with self.assertRaises(ValueError, msg=url):
                _fetch_source(url)

    def test_fetch_source_rejects_internal_http_targets(self) -> None:
        # P0-3：环回 / 云元数据 / RFC1918 / localhost / IPv6 环回，必须在建连前拒绝
        from gateway.routes.handlers import _fetch_source

        for url in (
            "http://127.0.0.1:8787/x",
            "http://169.254.169.254/latest/meta-data",
            "http://10.0.0.5/x",
            "http://localhost/x",
            "http://[::1]/x",
            "http://0.0.0.0/x",
            "http://[::ffff:127.0.0.1]/x",
            "http://192.168.1.1/x",
            "http://172.16.0.1/x",
            "file:///etc/passwd",
        ):
            with self.assertRaises(ValueError, msg=url):
                _fetch_source(url)

    def test_fetch_source_rejects_dns_resolving_to_private_ip(self) -> None:
        from unittest import mock

        from gateway.routes.handlers import _fetch_source

        answers = [
            (socket.AF_INET, socket.SOCK_STREAM, 6, "", ("93.184.216.34", 80)),
            (socket.AF_INET, socket.SOCK_STREAM, 6, "", ("10.0.0.5", 80)),
        ]
        with mock.patch("socket.getaddrinfo", return_value=answers) as dns, \
                mock.patch("socket.create_connection") as connect:
            with self.assertRaises(ValueError):
                _fetch_source("http://public.example/x")
            dns.assert_called_once()
            connect.assert_not_called()

    def test_fetch_source_rejects_redirect_without_second_request(self) -> None:
        import http.server
        import os
        import threading
        from unittest import mock

        from gateway.routes.handlers import _fetch_source

        hits: list[str] = []

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, *args: Any) -> None:
                return

            def do_GET(self) -> None:
                hits.append(self.path)
                self.send_response(302)
                self.send_header("Location", "http://169.254.169.254/latest/meta-data")
                self.end_headers()

        server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        t = threading.Thread(target=server.serve_forever, daemon=True)
        t.start()
        self.addCleanup(server.server_close)
        try:
            real_connect = socket.create_connection
            real_getaddrinfo = socket.getaddrinfo
            answers = [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("93.184.216.34", 80))]

            def fake_dns(host: str, port: Any, *args: Any, **kwargs: Any) -> Any:
                if host == "public.example":
                    return answers
                return real_getaddrinfo(host, port, *args, **kwargs)

            def redirect_connect(address: Any, timeout: Any = None, source_address: Any = None) -> Any:
                return real_connect(("127.0.0.1", server.server_address[1]), timeout, source_address)

            with mock.patch("socket.getaddrinfo", side_effect=fake_dns), \
                    mock.patch("socket.create_connection", side_effect=redirect_connect), \
                    mock.patch.dict(os.environ, {"HTTP_PROXY": "http://127.0.0.1:9", "http_proxy": "http://127.0.0.1:9"}):
                with self.assertRaises(ValueError):
                    _fetch_source("http://public.example/start")
            self.assertEqual(hits, ["/start"])
        finally:
            server.shutdown()
            t.join(timeout=3)

    def test_fetch_source_pins_public_ip_preserves_host_and_ignores_proxy(self) -> None:
        import http.server
        import os
        import threading
        from unittest import mock

        from gateway.routes.handlers import _fetch_source

        seen: list[tuple[str, str | None]] = []

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, *args: Any) -> None:
                return

            def do_GET(self) -> None:
                seen.append((self.path, self.headers.get("Host")))
                body = "公网源内容 OK".encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

        server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        t = threading.Thread(target=server.serve_forever, daemon=True)
        t.start()
        self.addCleanup(server.server_close)
        try:
            real_connect = socket.create_connection
            real_getaddrinfo = socket.getaddrinfo
            pinned: list[Any] = []
            answers = [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("93.184.216.34", 80))]

            def fake_dns(host: str, port: Any, *args: Any, **kwargs: Any) -> Any:
                if host == "public.example":
                    return answers
                return real_getaddrinfo(host, port, *args, **kwargs)

            def redirect_connect(address: Any, timeout: Any = None, source_address: Any = None) -> Any:
                pinned.append(address)
                return real_connect(("127.0.0.1", server.server_address[1]), timeout, source_address)

            with mock.patch("socket.getaddrinfo", side_effect=fake_dns), \
                    mock.patch("socket.create_connection", side_effect=redirect_connect), \
                    mock.patch.dict(os.environ, {"HTTP_PROXY": "http://127.0.0.1:9", "http_proxy": "http://127.0.0.1:9"}):
                text = _fetch_source("http://public.example/news")
            self.assertEqual(text, "公网源内容 OK")
            self.assertEqual(seen, [("/news", "public.example")])  # 原始 Host 保留
            self.assertEqual([host for host, _port in pinned], ["93.184.216.34"])  # pin 已校验 IP，绕过代理
        finally:
            server.shutdown()
            t.join(timeout=3)

    def test_pinned_https_connection_preserves_sni(self) -> None:
        import http.client
        import ssl
        from unittest import mock

        from gateway.routes.handlers import _pinned_connection_class

        conn = _pinned_connection_class(http.client.HTTPSConnection, "93.184.216.34")("public.example", timeout=5)
        sock = mock.MagicMock()
        with mock.patch("socket.create_connection", return_value=sock) as connect, \
                mock.patch.object(ssl.SSLContext, "wrap_socket", return_value=sock) as wrap:
            conn.connect()
        connect.assert_called_once_with(("93.184.216.34", 443), 5, None)
        self.assertEqual(wrap.call_args.kwargs["server_hostname"], "public.example")

    def test_run_job_rejects_unsafe_output_dir_and_bad_job_id(self) -> None:
        # 🟠 #272：outputDir 收敛至按 uid 固定根、拒符号链接，jobId 限安全字符集
        from gateway.routes.handlers import _job_output_root, run_job

        store, data = self._make_store()
        now = ts("2026-12-31T09:00:00")
        root = _job_output_root(data, "u1")
        assert root is not None
        root.mkdir(parents=True, exist_ok=True)
        outside = data.parent / "outside-secret"
        outside.mkdir(exist_ok=True)
        link = root / "escape-link"
        bad_cases = [
            str(data), str(data.parent), str(outside), "~", "~/docs",
            str(root.parent), "../outside", str(link), str(root / ".." / ".."),
            str(_job_output_root(data, "u2")),  # 跨 uid 根拒绝
        ]
        # Windows 普通用户无创建符号链接权限：用 Path.is_symlink 替身精确触发软链分支
        from unittest import mock

        with mock.patch.object(Path, "is_symlink", autospec=True, side_effect=lambda p: p == link):
            for i, bad in enumerate(bad_cases):
                store.insert_job("u1", f"job-guard-{i}", {"title": "越界简报", "outputDir": bad, "cron": "0 9 * * *"})
                job = store.get_job("u1", f"job-guard-{i}")
                assert job is not None
                outcome, run = run_job(store, "u1", job, run_date="2026-12-31", now=now, fetcher=lambda url: "")
                self.assertEqual(outcome, "failed", bad)
                self.assertEqual(run["errorCode"], "OUTPUT_DIR_INVALID", bad)
                self.assertIsNone(run["outputPath"], bad)
        self.assertEqual(list(outside.iterdir()), [])  # 未向允许根外写任何文件

        # 合法：空值回落到按 uid 固定根，或根内子目录
        for i, ok_dir in enumerate(("", str(root), str(root / "briefs"))):
            store.insert_job("u1", f"job-ok-{i}", {"title": "正常简报", "outputDir": ok_dir, "cron": "0 9 * * *"})
            job = store.get_job("u1", f"job-ok-{i}")
            assert job is not None
            outcome, run = run_job(store, "u1", job, run_date="2026-12-31", now=now, fetcher=lambda url: "内容")
            self.assertEqual(outcome, "ok", ok_dir)
            target = Path(run["outputPath"])
            self.assertIn(root, target.parents)
            self.assertTrue(target.exists())

        # jobId 白名单：存储层与运行层均拒绝路径穿越字符
        for bad_id in ("../evil", "a/b", "a\\b", "a.b", ""):
            with self.assertRaises(ValueError, msg=bad_id):
                store.insert_job("u1", bad_id, {"title": "坏 ID", "cron": "0 9 * * *"})
        # 兼容旧库里已存在的非法 jobId：run_job 仍需在写盘前拒绝
        from gateway.db import now_ms

        with store.transaction() as conn:
            conn.execute(
                "INSERT INTO gw_jobs (job_id, uid, title, created_ts, updated_ts) VALUES (?, ?, ?, ?, ?)",
                ("job-path/escape", "u1", "坏 ID", now_ms(), now_ms()),
            )
        job = store.get_job("u1", "job-path/escape")
        assert job is not None
        outcome, run = run_job(store, "u1", job, run_date="2026-12-31", now=now, fetcher=lambda url: "")
        self.assertEqual(outcome, "failed")
        self.assertEqual(run["errorCode"], "INVALID_JOB_ID")

    def test_stale_running_self_heals(self) -> None:
        # 🟠 #272：进程在 begin 与 finish 之间崩溃遗留 running 行，(job, run_date)
        # 永久 conflict、调度器每 tick 重试——超阈值自动转 failed 并放行新 run
        from gateway.db import now_ms

        store, _data = self._make_store()
        uid, job_id = "u1", "job-stale"
        # 1 分钟前的 running 行：未超阈值，仍 conflict
        store.begin_job_run(uid, job_id, "2026-12-31", "run-old", now_ms() - 60_000)
        self.assertEqual(store.begin_job_run(uid, job_id, "2026-12-31", "run-new", now_ms()), "conflict")
        # 把遗留行拨到 31 分钟前：超阈值 → 自动转 failed 并放行
        stale_ts = now_ms() - 31 * 60 * 1000
        with store.transaction() as conn:
            conn.execute("UPDATE gw_job_runs SET started_ts = ? WHERE run_id = 'run-old'", (stale_ts,))
        self.assertEqual(store.begin_job_run(uid, job_id, "2026-12-31", "run-new", now_ms()), "created")
        with store.transaction() as conn:
            row = conn.execute("SELECT status, error_code FROM gw_job_runs WHERE run_id = 'run-old'").fetchone()
        self.assertEqual(row["status"], "failed")
        self.assertEqual(row["error_code"], "STALE_RUNNING_TIMEOUT")

    def test_begin_job_run_concurrent_immediate_and_unique_index(self) -> None:
        # 🟠 #272：BEGIN IMMEDIATE + 部分唯一索引消除 SELECT-then-INSERT 竞态
        import threading

        from gateway.db import now_ms

        store, _data = self._make_store()
        with store.transaction() as conn:
            idx = conn.execute(
                "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'uq_gw_job_runs_running'"
            ).fetchone()
        self.assertIsNotNone(idx)
        barrier = threading.Barrier(6)
        outcomes: list[str] = []
        errors: list[BaseException] = []

        def contend(i: int) -> None:
            try:
                barrier.wait(timeout=5)
                outcomes.append(store.begin_job_run("u1", "job-race", "2026-12-31", f"run-{i}", now_ms()))
            except BaseException as exc:  # noqa: BLE001 - 收集线程异常
                errors.append(exc)

        threads = [threading.Thread(target=contend, args=(i,)) for i in range(6)]
        for t in threads:
            t.start()
        for t in threads:
            t.join(timeout=20)
            self.assertFalse(t.is_alive())
        self.assertEqual(errors, [])
        self.assertEqual(outcomes.count("created"), 1)
        self.assertEqual(outcomes.count("conflict"), 5)
        with store.transaction() as conn:
            running = conn.execute("SELECT COUNT(*) FROM gw_job_runs WHERE status = 'running'").fetchone()[0]
        self.assertEqual(running, 1)


if __name__ == "__main__":
    unittest.main()
