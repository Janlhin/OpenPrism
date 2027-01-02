"""网关侧轻量调度器：定时任务（离线回合）与定时简报（jobs）的到点分发。

#248：定时任务（离线回合）改由网关调度，不再依赖 OP 的 JobTrigger；
#277：由 30s 固定网格改为 deadline 调度（算下一个到点 → 睡到那一刻），把一次性
提醒的最坏延迟从 30s 降到 ms 级；任务/简报写后 notify() 立即重算，醒来按墙钟
due <= now 全量派发（level-triggered）。
RTC 缝 B 无此能力（RTC 只管日历/提醒窗口真相），故为网关自管域。

调度数学全部来自 gateway/schedule.py（教训落实：#131 严格 > 锚点、#120 周字段
归一、#126 月末截断、#136 非法触发器绝不进入调度器）。调度线程为 daemon，
所有 now 显式传入，测试可注入时钟与 Event 做确定性验证。
"""

from __future__ import annotations

import json
import threading
from typing import Any, Callable

from .db import now_ms
from .routes.handlers import run_job, run_task_round
from .routes.store import RouteStore
from .schedule import CATCHUP_WINDOW_MS, TriggerError, next_due, validate_trigger

# Event.wait 走 monotonic：挂起/校时后可能晚醒，cap 只是定期「对表」，不影响到点精度
MAX_SLEEP_SECONDS = 60.0
# 单次 tick 内最多为超时触发留痕多少条 skipped（防停机数日 / 分钟级 cron 写爆磁盘）
_MAX_JOB_CATCHUP_SKIPS = 24


class Scheduler:
    def __init__(
        self,
        db: Any,
        *,
        fetcher: Any = None,
        max_sleep: float = MAX_SLEEP_SECONDS,
        clock: Callable[[], int] | None = None,
        wake_event: threading.Event | None = None,
    ) -> None:
        self.db = db
        self.fetcher = fetcher
        self.max_sleep = max_sleep
        self._clock = clock if clock is not None else now_ms
        self._wake = wake_event if wake_event is not None else threading.Event()
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None

    # ── 生命周期 ─────────────────────────────────────────────
    def start(self) -> None:
        if self._thread is not None:
            return
        self.tick()  # 进程启动先 tick 一次，补跑关机期间漏掉的到点
        self._thread = threading.Thread(target=self._loop, name="op-gateway-scheduler", daemon=True)
        self._thread.start()

    def stop(self) -> None:
        self._stop.set()
        self._wake.set()  # 打断正在进行的 wait
        if self._thread is not None:
            self._thread.join(timeout=3)
            self._thread = None

    def notify(self) -> None:
        """任务/简报写操作后立刻唤醒，按最新 due 重算等待时长（#277）。"""
        self._wake.set()

    def _loop(self) -> None:
        while not self._stop.is_set():
            self._wake.clear()  # 先清再读库：清之后到达的 notify 不会丢
            try:
                self.tick()
                wait_for = self._wait_seconds()
            except Exception:  # noqa: BLE001 - 调度失败不拖垮网关进程
                wait_for = self.max_sleep
            if not self._stop.is_set():
                self._wake.wait(wait_for)
        self._wake.clear()

    def _wait_seconds(self) -> float | None:
        """算下一个到点并返回 Event.wait 的超时秒数；没有未来到点返回 None。"""
        now = self._clock()
        due = self._next_due(now)
        if due is None:
            return None
        return min(max((due - now) / 1000, 0.0), self.max_sleep)

    def _next_due(self, now: int) -> int | None:
        """用现成 next_due() 扫 enabled tasks/jobs，取最早未来到点（绝对毫秒）。"""
        store = RouteStore(self.db)
        due: int | None = None
        for row in store.list_enabled_tasks():
            tz = row.get("tz_offset_minutes")
            if tz is None:
                tz = row.get("user_tz") if row.get("user_tz") is not None else 0
            try:
                trigger = validate_trigger(json.loads(row["trigger_json"]))
                cand = next_due(trigger, row["last_run_ts"] or row["created_ts"], tz, now=now)
            except (TriggerError, ValueError, OverflowError):
                continue  # 非法触发器由 tick() 统一留痕停用，不阻塞其他任务
            if cand is not None and cand > now and (due is None or cand < due):
                due = cand
        for row in store.list_enabled_jobs():
            expr = row.get("cron")
            if not expr:
                continue
            try:
                trigger = validate_trigger({"kind": "cron", "expr": expr})
                tz = row.get("user_tz") if row.get("user_tz") is not None else 0
                anchor = store.last_job_run_ts(row["uid"], row["job_id"]) or row["updated_ts"]
                cand = next_due(trigger, anchor, tz, now=now)
            except (TriggerError, ValueError, OverflowError):
                continue
            if cand is not None and cand > now and (due is None or cand < due):
                due = cand
        return due

    # ── 分发 ─────────────────────────────────────────────────
    def tick(self, now: int | None = None) -> dict[str, int]:
        now = self._clock() if now is None else now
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
        from datetime import datetime, timedelta, timezone

        from .routes.handlers import _local_run_date

        ran = 0
        for row in store.list_enabled_jobs():
            uid, job_id = row["uid"], row["job_id"]
            expr = row.get("cron")
            if not expr:
                continue
            try:
                trigger = validate_trigger({"kind": "cron", "expr": expr})
            except (TriggerError, ValueError):
                continue
            tz = row.get("user_tz") if row.get("user_tz") is not None else 0
            try:
                tzinfo = timezone(timedelta(minutes=tz))
            except (TypeError, ValueError, OverflowError):
                tz, tzinfo = 0, timezone.utc
            anchor = store.last_job_run_ts(uid, job_id) or row["updated_ts"]
            # 与 _dispatch_tasks 共用 24h 补跑窗口：早于窗口的错过触发只记 skipped
            # 留痕并推进锚点（有上限防补跑风暴），仅对窗口内最近一次 due 补跑一次。
            cutoff = now - CATCHUP_WINDOW_MS
            skipped = 0
            while True:
                try:
                    due = next_due(trigger, anchor, tz, now=now)
                except (TriggerError, ValueError, OverflowError):
                    due = None
                    break
                if due is None or due > now:
                    due = None
                    break
                if now - due > CATCHUP_WINDOW_MS:
                    if skipped < _MAX_JOB_CATCHUP_SKIPS:
                        skip_date = datetime.fromtimestamp(due / 1000, tz=tzinfo).strftime("%Y-%m-%d")
                        store.insert_skipped_job_run(
                            uid, job_id, skip_date, now, "错过触发窗口（超 24h，跳过留痕）"
                        )
                        skipped += 1
                        anchor = due
                        continue
                    # 留痕达上限：直接推进锚点到窗口下沿，不再逐条补记
                    anchor = cutoff
                    continue
                break
            if due is None:
                continue
            job = store.get_job(uid, job_id)
            if job is None:
                continue
            # run_date 按用户本地当前日期落，不按历史 due 生成历史日期产出文件
            run_date = _local_run_date(self.db, uid, now)
            outcome, _run = run_job(store, uid, job, run_date=run_date, now=now, fetcher=self.fetcher)
            if outcome == "ok":
                ran += 1
        return ran
