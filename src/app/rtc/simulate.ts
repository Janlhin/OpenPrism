// 只读预演：与真跑共用 judge / nextDueAfterFire（D4「预演 = 真跑」）。
// 本片禁止任何写库语句（INSERT / UPDATE / DELETE），预演前后 rtc_windows 行数必须不变。

import type { DatabaseSync } from "node:sqlite";
import type { RtcRoutine } from "./contract";
import { dateKindFor, expandRoutine, type WindowDraft } from "./rules";
import { judge, nextDueAfterFire } from "./judge";
import { loadRoutines } from "./plan";
import type { ResolvedZone } from "./tz";

export interface SimulatedWindow extends WindowDraft {
  /** 逐步推进算出的响铃时刻序列（epoch 毫秒） */
  fires: number[];
  /** 库里已有当日窗口的已响次数；null = 库里还没有对应行 */
  existingFireCount: number | null;
}

export interface SimulateSkipped {
  routineId: string;
  label: string;
  reason: string;
}

export interface SimulateReport {
  dayKey: string;
  zone: { kind: "iana" | "fixed"; iana: string | null; offsetMinutes: number; notice: string | null };
  routines: number;
  windows: SimulatedWindow[];
  skipped: SimulateSkipped[];
  /** 库里已有、但按当前 routine 规则重算不再产出的窗口（规则改过的痕迹） */
  stray: { routineId: string; label: string; fireCount: number }[];
  totalFires: number;
  firstFireTs: number | null;
  lastFireTs: number | null;
}

/** 预演依赖：只读 db + 假时钟 */
export interface SimulateDeps {
  db: DatabaseSync;
  now(): number;
}

/** routine 当日被跳过的原因（与 expandRoutine 的判定口径一一对应） */
function skipReason(r: RtcRoutine, dayKey: string, holidays: string[]): string | null {
  if (r.disabled) return "routine_disabled";
  if (!r.enabled) return "routine_not_enabled";
  if (r.skipDates.includes(dayKey)) return "skip_date_hit";
  const kind = dateKindFor(dayKey, holidays);
  if (!r.dateTypes.includes(kind)) return "date_type_mismatch";
  return null;
}

/** 用 judge 逐步推进单个草稿窗口的响铃序列；不另写一套算术 */
function simulateFires(draft: WindowDraft): number[] {
  const fires: number[] = [];
  let state: "pending" | "ringing" = "pending";
  let fireCount = 0;
  let cursor = draft.startTs;

  for (;;) {
    const verdict = judge(
      {
        state,
        startTs: draft.startTs,
        endTs: draft.endTs,
        everyMinutes: draft.everyMinutes,
        expectFires: draft.expectFires,
        fireCount,
      },
      cursor,
    );
    if (verdict.kind !== "ring") break;

    fires.push(verdict.at);
    fireCount += 1;
    state = "ringing";

    const next = nextDueAfterFire(
      {
        startTs: draft.startTs,
        endTs: draft.endTs,
        everyMinutes: draft.everyMinutes,
        expectFires: draft.expectFires,
        fireCount: fireCount - 1,
      },
      verdict.at,
    );
    if (next === null) break;
    cursor = next;
  }

  return fires;
}

/** 只读预演某 uid 某日的全部响铃；不写任何表 */
export function simulateDay(
  deps: SimulateDeps,
  uid: string,
  dayKey: string,
  zone: ResolvedZone,
  opts?: { holidays?: string[] },
): SimulateReport {
  const holidays = opts?.holidays ?? [];
  const routines = loadRoutines(deps.db, uid);

  // 当日已有窗口（真跑过的痕迹）：键 routineId::label → fire_count
  const existing = new Map<string, number>();
  const existingRows = deps.db
    .prepare("SELECT routine_id, label, fire_count FROM rtc_windows WHERE uid = ? AND plan_date = ?")
    .all(uid, dayKey) as unknown as { routine_id: string; label: string; fire_count: number }[];
  for (const row of existingRows) {
    existing.set(`${row.routine_id}::${row.label}`, row.fire_count);
  }

  const windows: SimulatedWindow[] = [];
  const skipped: SimulateSkipped[] = [];
  const produced = new Set<string>();
  let totalFires = 0;
  let firstFireTs: number | null = null;
  let lastFireTs: number | null = null;

  for (const routine of routines) {
    const reason = skipReason(routine, dayKey, holidays);
    if (reason) {
      skipped.push({ routineId: routine.id, label: "", reason });
      continue;
    }

    const drafts = expandRoutine(routine, dayKey, zone, holidays);
    for (const draft of drafts) {
      const key = `${routine.id}::${draft.label}`;
      produced.add(key);
      const fires = simulateFires(draft);
      windows.push({ ...draft, fires, existingFireCount: existing.has(key) ? existing.get(key)! : null });
      totalFires += fires.length;
      if (fires.length > 0) {
        firstFireTs = firstFireTs === null ? fires[0] : Math.min(firstFireTs, fires[0]);
        lastFireTs = lastFireTs === null ? fires[fires.length - 1] : Math.max(lastFireTs, fires[fires.length - 1]);
      }
    }
  }

  // 库里残留、重算不再产出的窗口（规则被改过的痕迹）
  const stray: SimulateReport["stray"] = [];
  for (const [key, fireCount] of existing) {
    if (!produced.has(key)) {
      const [routineId, label] = key.split("::");
      stray.push({ routineId, label, fireCount });
    }
  }

  return {
    dayKey,
    zone: { kind: zone.kind, iana: zone.iana, offsetMinutes: zone.offsetMinutes, notice: zone.notice },
    routines: routines.length,
    windows,
    skipped,
    stray,
    totalFires,
    firstFireTs,
    lastFireTs,
  };
}
