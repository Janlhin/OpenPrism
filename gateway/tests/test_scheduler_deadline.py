"""#277 deadline 调度器确定性测试：注入时钟与 Event，零真实计时断言。"""

from __future__ import annotations

import tempfile
import unittest
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable

from gateway.config import GatewayConfig
from gateway.db import GatewayDB
from gateway.routes import dispatch
from gateway.routes.handlers import _job_output_root
from gateway.routes.store import RouteStore
from gateway.scheduler import MAX_SLEEP_SECONDS, Scheduler


def ts(iso: str) -> int:
    return int(datetime.fromisoformat(iso).replace(tzinfo=timezone.utc).timestamp() * 1000)


class FakeEvent:
    """Event 替身：wait 不阻塞，由脚本推进注入时钟或返回 set 状态。"""

    def __init__(self) -> None:
        self.waits: list[float | None] = []
        self.on_wait: Callable[[float | None], None] | None = None
        self._set = False

    def clear(self) -> None:
        self._set = False

    def set(self) -> None:
        self._set = True

    def is_set(self) -> bool:
        return self._set

    def wait(self, timeout: float | None = None) -> bool:
        self.waits.append(timeout)
        if self._set:
            return True
        if self.on_wait is not None:
            self.on_wait(timeout)
        return self._set


class DeadlineSchedulerTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.data = Path(self.tmp.name) / "data"
        self.data.mkdir(parents=True)
        self.config = GatewayConfig(host="127.0.0.1", port=0, data_dir=self.data)
        self.db = GatewayDB(self.config.db_path)
        self.store = RouteStore(self.db)
        self.clock_now = ts("2027-01-01T04:00:00")
        self.event = FakeEvent()
        self.scheduler = Scheduler(self.db, clock=lambda: self.clock_now, wake_event=self.event)

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def _set_task_created(self, task_id: str, created: int) -> None:
        with self.db.transaction() as conn:
            conn.execute("UPDATE tasks SET created_ts = ? WHERE id = ?", (created, task_id))

    def test_once_task_sleeps_until_deadline_and_dispatches(self) -> None:
        due = ts("2027-01-01T04:04:00")
        self.clock_now = due - 10_000
        row = self.db.insert_task("u1", "一次性提醒", "指令", {"kind": "once", "at": due})
        self.store.put_task_meta("u1", row["id"], tz_offset_minutes=0)
        self._set_task_created(row["id"], due - 3_600_000)

        def on_wait(timeout: float | None) -> None:
            if len(self.event.waits) == 1:
                self.assertEqual(timeout, 10.0)
            self.clock_now += int((timeout or 0) * 1000)
            if len(self.event.waits) >= 2:
                self.scheduler._stop.set()

        self.event.on_wait = on_wait
        self.scheduler._loop()
        self.assertEqual(self.event.waits[:2], [10.0, None])
        runs = self.store.list_task_runs("u1", row["id"])
        self.assertEqual(len(runs), 1)
        self.assertEqual(runs[0]["status"], "ran")
        self.assertEqual(runs[0]["ts"], due)

    def test_notify_recomputes_wait_after_task_write(self) -> None:
        due = self.clock_now + 5_000
        inserted = False

        def on_wait(timeout: float | None) -> None:
            nonlocal inserted
            if timeout is None and not inserted:
                inserted = True
                row = self.db.insert_task("u2", "新写的一次性提醒", "指令", {"kind": "once", "at": due})
                self.store.put_task_meta("u2", row["id"], tz_offset_minutes=0)
                self._set_task_created(row["id"], self.clock_now - 1_000)
                self.scheduler.notify()
            elif timeout == 5.0:
                self.clock_now += 5_000
            else:
                self.scheduler._stop.set()

        self.event.on_wait = on_wait
        self.scheduler._loop()
        self.assertEqual(self.event.waits, [None, 5.0, None])
        runs = self.store.list_task_runs("u2", self.store.list_tasks_full("u2")[0]["id"])
        self.assertEqual(len(runs), 1)
        self.assertEqual(runs[0]["ts"], due)

    def test_max_sleep_rechecks_wall_clock_after_jump(self) -> None:
        from gateway.routes.handlers import _job_output_root

        output_dir = _job_output_root(self.data, "u3")
        self.store.insert_job("u3", "job-deadline", {
            "title": "到点对表", "outputDir": str(output_dir), "cron": "0 9 * * *",
        })
        with self.db.transaction() as conn:
            conn.execute("UPDATE gw_jobs SET updated_ts = ? WHERE job_id = 'job-deadline'", (self.clock_now,))
        # 下一次 due = 09:00 UTC（5h 之后）；monotonic 睡满 60s cap 时墙钟跳过 6h 到 10:00
        self.assertEqual(self.scheduler._wait_seconds(), MAX_SLEEP_SECONDS)

        def on_wait(timeout: float | None) -> None:
            self.assertEqual(timeout, MAX_SLEEP_SECONDS)
            if len(self.event.waits) == 1:
                self.clock_now += 6 * 3_600_000
            else:
                self.scheduler._stop.set()

        self.event.on_wait = on_wait
        self.scheduler._loop()
        self.assertEqual(self.event.waits[:2], [MAX_SLEEP_SECONDS, MAX_SLEEP_SECONDS])
        runs = self.store.list_job_runs("u3", "job-deadline")
        self.assertEqual(len(runs), 1)
        self.assertEqual([p.name for p in (output_dir / "job-deadline").glob("*.md")], ["2027-01-01.md"])

    def test_missed_within_24h_catchup_runs_on_wake(self) -> None:
        due = ts("2027-01-01T08:00:00")
        self.clock_now = due + 3_600_000
        row = self.db.insert_task("u4", "漏跑补跑", "指令", {"kind": "daily", "time": "08:00"})
        self.store.put_task_meta("u4", row["id"], tz_offset_minutes=0)
        self._set_task_created(row["id"], due - 86_400_000)
        self.event.on_wait = lambda _timeout: self.scheduler._stop.set()

        self.scheduler._loop()
        runs = self.store.list_task_runs("u4", row["id"])
        self.assertEqual(len(runs), 1)
        self.assertEqual(runs[0]["status"], "ran")
        self.assertEqual(runs[0]["ts"], self.clock_now)

    def test_missed_beyond_24h_is_skipped_with_anchor_advanced(self) -> None:
        created = ts("2026-12-30T08:00:00")
        self.clock_now = ts("2027-01-02T09:00:00")  # 首个 due 2026-12-31 08:00 已超 24h
        row = self.db.insert_task("u5", "超窗跳过", "指令", {"kind": "daily", "time": "08:00"})
        self.store.put_task_meta("u5", row["id"], tz_offset_minutes=0)
        self._set_task_created(row["id"], created)
        self.event.on_wait = lambda _timeout: self.scheduler._stop.set()

        self.scheduler._loop()
        runs = self.store.list_task_runs("u5", row["id"])
        self.assertEqual(len(runs), 1)
        self.assertEqual(runs[0]["status"], "skipped")
        with self.db.transaction() as conn:
            last = conn.execute("SELECT last_run_ts FROM tasks WHERE id = ?", (row["id"],)).fetchone()[0]
        self.assertEqual(last, self.clock_now)


class WriteRouteNotifyTest(unittest.TestCase):
    """所有写任务/简报路由在写后触发 notify()。"""

    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.data = Path(self.tmp.name) / "data"
        self.data.mkdir(parents=True)
        self.config = GatewayConfig(host="127.0.0.1", port=0, data_dir=self.data)
        self.db = GatewayDB(self.config.db_path)
        self.store = RouteStore(self.db)
        self.notified: list[bool] = []
        self.deps: dict[str, Any] = {
            "db": self.db, "config": self.config, "notify": lambda: self.notified.append(True),
        }

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def _call(self, method: str, path: str, body: dict[str, Any] | None = None) -> dict[str, Any]:
        self.notified.clear()
        status, payload = dispatch(method, path, {}, body or {}, "u1", self.deps)  # type: ignore[misc]
        self.assertEqual(status, 200, payload)
        self.assertEqual(self.notified, [True])
        return payload  # type: ignore[return-value]

    def test_task_and_job_write_routes_notify(self) -> None:
        due = ts("2027-01-01T04:04:00")
        created = self._call("POST", "/api/tasks", {
            "title": "提醒", "instruction": "指令",
            "trigger": {"kind": "once", "at": due}, "tzOffsetMinutes": 0,
        })
        tid = created["id"]
        self._call("POST", f"/api/tasks/{tid}/run")
        self._call("PUT", f"/api/tasks/{tid}", {"enabled": False})
        self._call("DELETE", f"/api/tasks/{tid}")

        output_dir = _job_output_root(self.data, "u1")
        self.store.insert_job("u1", "job-notify", {
            "title": "简报", "outputDir": str(output_dir), "cron": "0 9 * * *",
        })
        self._call("POST", "/api/jobs/job-notify/enable", {"enabled": False})
        self._call("POST", "/api/jobs/job-notify/enable", {"enabled": True})
        self._call("POST", "/api/jobs/job-notify/run")
