"""网关侧轻量调度器：定时任务（离线回合）与定时简报（jobs）的到点分发。

#248：定时任务（离线回合）改由网关调度，不再依赖 OP 的 JobTrigger；
RTC 缝 B 无此能力（RTC 只管日历/提醒窗口真相），故为网关自管域。

调度数学全部来自 gateway/schedule.py（教训落实：#131 严格 > 锚点、#120 周字段
归一、#126 月末截断、#136 非法触发器绝不进入调度器）。调度线程为 daemon，
tick 周期 30s；所有 now 显式传入，测试可直接调 tick(now) 做确定性验证。
"""

from __future__ import annotations

import json
import threading
from typing import Any

from .db import now_ms
from .routes.handlers import run_job, run_task_round
from .routes.store import RouteStore
from .schedule import CATCHUP_WINDOW_MS, TriggerError, next_due, validate_trigger

TICK_SECONDS = 30.0


class Scheduler:
    def __init__(self, db: Any, *, interval: float = TICK_SECONDS, fetcher: Any = None) -> None:
        self.db = db
        self.interval = interval
        self.fetcher = fetcher
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None

    # ── 生命周期 ─────────────────────────────────────────────
    def start(self) -> None:
        if self._thread is not None:
            return
        self._thread = threading.Thread(target=self._loop, name="op-gateway-scheduler", daemon=True)
        self._thread.start()

    def stop(self) -> None:
        self._stop.set()
        if self._thread is not None:
            self._thread.join(timeout=3)
            self._thread = None

    def _loop(self) -> None:
        while not self._stop.wait(self.interval):
            try:
                self.tick()
            except Exception:  # noqa: BLE001 - 调度失败不拖垮网关进程
                continue

    # ── 分发 ─────────────────────────────────────────────────
    def tick(self, now: int | None = None) -> dict[str, int]:
        now = now_ms() if now is None else now
        store = RouteStore(self.db)
        tasks = self._dispatch_tasks(store, now)
        jobs = self._dispatch_jobs(store, now)
        return {"tasksRan": tasks[0], "tasksSkipped": tasks[1], "jobsRan": jobs}

    def _dispatch_tasks(self, store: RouteStore, now: int) -> tuple[int, int]:
        ran = skipped = 0
        for row in store.list_enabled_tasks():
            tz = row.get("tz_offset_minutes")
            if tz is None:
                tz = row.get("user_tz") if row.get("user_tz") is not None else 0
            try:
                trigger = validate_trigger(json.loads(row["trigger_json"]))
            except (TriggerError, ValueError):
                # #136：非法触发器绝不进入调度器——记 failed 留痕并停用，防无限重复触发
                store.insert_task_run(row["uid"], row["id"], "failed", "触发器非法，任务已停用（#136 防风暴）")
                store.update_task(row["uid"], row["id"], {"enabled": False})
                continue
            anchor = row["last_run_ts"] or row["created_ts"]
            try:
                due = next_due(trigger, anchor, tz, now=now)
            except (TriggerError, ValueError, OverflowError):
                store.insert_task_run(row["uid"], row["id"], "failed", "触发时刻计算失败，任务已停用")
                store.update_task(row["uid"], row["id"], {"enabled": False})
                continue
            if due is None:
                continue  # 已过期（once / interval 结束）：不补跑不报错
            if due > now:
                continue  # 未到点
            if now - due > CATCHUP_WINDOW_MS:
                # 错过不足 24h 补跑，更久跳过留痕（旧 Tasks 页统计行语义）
                store.insert_task_run(row["uid"], row["id"], "skipped", "错过触发窗口（超 24h，跳过留痕）")
                store.update_task(row["uid"], row["id"], {"last_run_ts": now})
                skipped += 1
                continue
            run_task_round(store, row["uid"], row, ts=now)
            ran += 1
        return ran, skipped

    def _dispatch_jobs(self, store: RouteStore, now: int) -> int:
        ran = 0
        for row in store.list_enabled_jobs():
            expr = row.get("cron")
            if not expr:
                continue
            try:
                trigger = validate_trigger({"kind": "cron", "expr": expr})
            except (TriggerError, ValueError):
                continue
            tz = row.get("user_tz") if row.get("user_tz") is not None else 0
            anchor = store.last_job_run_ts(row["uid"], row["job_id"]) or row["updated_ts"]
            try:
                due = next_due(trigger, anchor, tz, now=now)
            except (TriggerError, ValueError, OverflowError):
                continue
            if due is None or due > now:
                continue
            from datetime import datetime, timedelta, timezone

            run_date = datetime.fromtimestamp(due / 1000, tz=timezone(timedelta(minutes=tz))).strftime("%Y-%m-%d")
            job = store.get_job(row["uid"], row["job_id"])
            if job is None:
                continue
            outcome, _run = run_job(store, row["uid"], job, run_date=run_date, now=now, fetcher=self.fetcher)
            if outcome == "ok":
                ran += 1
        return ran
