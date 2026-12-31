"""缝 A 回填：任务与定时任务端点测试 + 调度数学单元测试。

端到端部分对齐 test_api.py 风格（真实 HTTP 网关 + mock 缝 B）；
调度数学覆盖旧缺陷教训：#131 分钟取整、#120 周字段、#126 月末截断、#136 输入校验。
"""

from __future__ import annotations

import json
import tempfile
import unittest
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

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

    def seed_job(self, *, output_dir: str, sources: list[str] | None = None, disabled_sources: list[str] | None = None) -> dict[str, Any]:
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
        output_dir = Path(self.tmp.name) / "output"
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

    def test_job_run_skips_disabled_sources(self) -> None:
        # #113：禁用源不抓取、不计入缺源说明
        output_dir = Path(self.tmp.name) / "output2"
        self.seed_job(
            output_dir=str(output_dir),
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
        self.seed_job(output_dir=str(Path(self.tmp.name) / "output3"))
        uid = self.req_uid
        self.store.begin_job_run(uid, "job-test-1", "2026-12-31", "run-running", 0)
        status, body = self.req("POST", "/api/jobs/job-test-1/run")
        self.assertEqual(status, 409)
        self.assertEqual(body["code"], "RUN_CONFLICT")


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
        output_dir = Path(self.tmp.name) / "out"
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


if __name__ == "__main__":
    unittest.main()
