"""网关侧轻量调度器：定时任务（离线回合）与定时简报（jobs）的到点分发。

#248：定时任务（离线回合）改由网关调度，不再依赖 OP 的 JobTrigger；
RTC 缝 B 无此能力（RTC 只管日历/提醒窗口真相），故为网关自管域。

调度数学全部来自 gateway/schedule.py（教训落实：#131 严格 > 锚点、#120 周字段
归一、#126 月末截断、#136 非法触发器绝不进入调度器）。调度线程为 daemon，
tick 周期 30s；所有 now 显式传入，测试可直接调 tick(now) 做确定性验证。
"""

from __future__ import annotations

import json
import sys
import threading
from typing import Any

from .db import now_ms
from .routes.handlers import run_job, run_task_round
from .routes.store import RouteStore
from .schedule import CATCHUP_WINDOW_MS, TriggerError, next_due, validate_trigger

TICK_SECONDS = 30.0
# 单次 tick 内最多为超时触发留痕多少条 skipped（防停机数日 / 分钟级 cron 写爆磁盘）
_MAX_JOB_CATCHUP_SKIPS = 24
# #321：tick 连续失败达该阈值时在 gateway.db 落一条调度器留痕（偶发单次只写 stderr）
_FAILURE_TRACE_THRESHOLD = 3


class Scheduler:
    def __init__(self, db: Any, *, interval: float = TICK_SECONDS, fetcher: Any = None) -> None:
        self.db = db
        self.interval = interval
        self.fetcher = fetcher
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None
        self._consecutive_failures = 0
        self._failed_traced = False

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
            except Exception as exc:  # noqa: BLE001 - 调度失败不拖垮网关进程
                # #321：tick 异常不再无声——单次失败只写 stderr，连续失败达阈值落库留痕，
                # 防止 gateway.db 长期被锁等持续异常导致任务/简报静默停摆且无任何痕迹
                self._consecutive_failures += 1
                sys.stderr.write(
                    f"[gateway] scheduler tick 失败（连续第 {self._consecutive_failures} 次）: {exc!r}\n"
                )
                if self._consecutive_failures >= _FAILURE_TRACE_THRESHOLD and not self._failed_traced:
                    # 置位先于写库：恰在阈值当次留痕写库失败也不重写 failed，防不对称记录
                    self._failed_traced = True
                    self._trace("failed", f"tick 连续失败 {self._consecutive_failures} 次: {exc!r}")
            else:
                if self._failed_traced:
                    self._trace("recovered", f"tick 恢复正常（此前连续失败 {self._consecutive_failures} 次）")
                self._consecutive_failures = 0
                self._failed_traced = False

    def _trace(self, kind: str, detail: str) -> None:
        # 留痕本身失败（如库持续被锁）不得拖垮调度线程：降级为 stderr，下轮 tick 继续计数
        try:
            self.db.insert_scheduler_event(kind, detail)
        except Exception as exc:  # noqa: BLE001 - 留痕失败降级为 stderr
            sys.stderr.write(f"[gateway] scheduler 留痕写入失败（kind={kind}）: {exc!r}\n")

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
            outcome, _run = run_job(store, uid, job, run_date=run_date, now=now, fetcher=self.fetcher)
            if outcome == "ok":
                ran += 1
        return ran
