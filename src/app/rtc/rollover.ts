// 跨日收口（spec §5 / D5）：把昨日及更早仍挂在 pending/ringing 的窗口收口成 missed。
// 窗口行绝不 DELETE（审计保留）；次日 plan 重建的新窗口不继承 missed 状态。

import type { DatabaseSync } from "node:sqlite";
import { appendEvent } from "./events";

export interface RolloverResult {
  rolled: number;
}

/**
 * 收口某 uid 早于 todayKey 的在飞窗口：
 * state → missed，missed_reason → window_expired；每个窗口补一条 action='rollover' 事件。
 * 终态窗口（acked/delivered/missed/skipped/cancelled）不动。
 */
export function rolloverDay(db: DatabaseSync, uid: string, todayKey: string): RolloverResult {
  const stale = db
    .prepare(
      `SELECT id, routine_id, plan_date FROM rtc_windows
       WHERE uid = ? AND plan_date < ? AND state IN ('pending', 'ringing')`,
    )
    .all(uid, todayKey) as { id: string; routine_id: string; plan_date: string }[];

  if (stale.length === 0) return { rolled: 0 };

  const now = Date.now();
  const update = db.prepare(
    `UPDATE rtc_windows SET state = 'missed', missed_reason = 'window_expired', updated_ts = ? WHERE id = ?`,
  );

  for (const row of stale) {
    update.run(now, row.id);
    appendEvent(
      { db, now: () => now },
      {
        uid,
        routineId: row.routine_id,
        windowId: row.id,
        action: "rollover",
        payload: { reason: "window_expired", planDate: row.plan_date },
      },
    );
  }

  return { rolled: stale.length };
}
