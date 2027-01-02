"""网关侧轻量调度器：定时任务（离线回合）与定时简报（jobs）的到点分发。

#248：定时任务（离线回合）改由网关调度，不再依赖 OP 的 JobTrigger；
RTC 缝 B 无此能力（RTC 只管日历/提醒窗口真相），故为网关自管域。

调度数学全部来自 gateway/schedule.py（教训落实：#131 严格 > 锚点、#120 周字段
归一、#126 月末截断、#136 非法触发器绝不进入调度器）。调度线程为 daemon，
按固定速率 30s 触发；所有 now 显式传入，测试可直接调 tick(now) 做确定性验证。
#340：tick 只做到点判定与运行留痕，job 的阻塞源抓取投递到有界工作线程池。
"""

from __future__ import annotations

import json
import threading
import time
from collections.abc import Callable
from concurrent.futures import Future, ThreadPoolExecutor
from typing import Any

from .db import now_ms
from .routes.handlers import prepare_job_run, run_task_round
from .routes.store import RouteStore
from .schedule import CATCHUP_WINDOW_MS, TriggerError, next_due, validate_trigger

TICK_SECONDS = 30.0
_JOB_WORKERS = 4
_JOB_MAX_PENDING = 16
# 单次 tick 内最多为超时触发留痕多少条 skipped（防停机数日 / 分钟级 cron 写爆磁盘）
_MAX_JOB_CATCHUP_SKIPS = 24


class Scheduler:
    def __init__(self, db: Any, *, interval: float = TICK_SECONDS, fetcher: Any = None) -> None:
        self.db = db
        self.interval = interval
        self.fetcher = fetcher
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None
        self._executor = ThreadPoolExecutor(max_workers=_JOB_WORKERS, thread_name_prefix="op-gateway-job")
        self._slots = threading.BoundedSemaphore(_JOB_MAX_PENDING)
        self._futures: list[Future[None]] = []
        self._futures_lock = threading.Lock()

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
        self._executor.shutdown(wait=True)

    def drain(self) -> None:
        """等待已投递的 job 运行收尾（确定性测试的同步点，不含真实计时断言）。"""
        while True:
            with self._futures_lock:
                pending = list(self._futures)
                self._futures.clear()
            if not pending:
                return
            for future in pending:
                future.result()

    def _loop(self) -> None:
        next_tick = time.monotonic() + self.interval
        while not self._stop.wait(max(0.0, next_tick - time.monotonic())):
            next_tick += self.interval
            if next_tick < time.monotonic():
                next_tick = time.monotonic() + self.interval  # 落后超一个周期：重新对齐防补 tick 风暴
            try:
                self.tick()
            except Exception:  # noqa: BLE001 - 调度失败不拖垮网关进程
                continue

    def _run_job_execute(self, execute: Callable[[], tuple[str, dict[str, Any] | None]]) -> None:
        try:
            execute()
        except Exception:  # noqa: BLE001 - 单轮 job 失败不拖垮工作线程
            pass
        finally:
            self._slots.release()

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
            if not self._slots.acquire(blocking=False):
                continue  # 工作任务池已满：本 tick 不投递，锚点未推进，下个 tick 重试
            outcome, payload = prepare_job_run(
                store, uid, job, run_date=run_date, now=now, fetcher=self.fetcher
            )
            if outcome != "ready":
                self._slots.release()
                continue
            future = self._executor.submit(self._run_job_execute, payload)
            with self._futures_lock:
                self._futures.append(future)
            ran += 1
        return ran
