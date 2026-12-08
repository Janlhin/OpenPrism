// 判定纯函数（D4）：due 推进与 simulate 预演共用这一份判定，保证「预演 = 真跑」。
// 判定顺序锁死，不允许在调用方另写一套算术。

import type { RtcMissedReason, RtcWindowRow } from "./contract";

export type WindowVerdict =
  { kind: "ring"; at: number } | { kind: "expire"; reason: RtcMissedReason } | { kind: "idle"; nextDue: number | null };

type JudgeWindow = Pick<RtcWindowRow, "state" | "startTs" | "endTs" | "everyMinutes" | "expectFires" | "fireCount">;

/**
 * 判定当前时刻窗口该做什么。顺序（锁死）：
 * ① 状态不在 pending/ringing → idle(null)，终态窗口不再参与判定；
 * ② 已响次数 ≥ 预期次数 → expire(expect_fires_reached)；
 * ③ now 已过截止时间 → expire(window_expired)；
 * ④ 下一次应响时刻 due = startTs + fireCount × everyMinutes，now ≥ due 且 due < endTs → ring(due)；
 * ⑤ 其余 → idle（due 仍在窗口内给 due，否则 null）。
 */
export function judge(w: JudgeWindow, now: number): WindowVerdict {
  if (w.state !== "pending" && w.state !== "ringing") return { kind: "idle", nextDue: null };

  if (w.fireCount >= w.expectFires) return { kind: "expire", reason: "expect_fires_reached" };

  if (now >= w.endTs) return { kind: "expire", reason: "window_expired" };

  const due = w.startTs + w.fireCount * w.everyMinutes * 60000;
  if (now >= due && due < w.endTs) return { kind: "ring", at: due };

  return { kind: "idle", nextDue: due < w.endTs ? due : null };
}

type NextDueWindow = Pick<RtcWindowRow, "startTs" | "endTs" | "everyMinutes" | "expectFires" | "fireCount">;

/**
 * 一次响铃之后的下一次应响时刻：firedAt + everyMinutes；
 * 若下一刻已出窗口，或再加一次就达到预期响铃次数，则返回 null（不再排下一次）。
 */
export function nextDueAfterFire(w: NextDueWindow, firedAt: number): number | null {
  const next = firedAt + w.everyMinutes * 60000;
  const reachedExpect = w.fireCount + 1 >= w.expectFires;
  if (next < w.endTs && !reachedExpect) return next;
  return null;
}
