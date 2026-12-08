// 落库层：当日 plan（幂等）。
// 幂等双保险：唯一索引 idx_rtc_windows_key(uid, routine_id, plan_date, label) + INSERT OR IGNORE；
// 建表 DDL 由装配层写进 db.ts，本片只依赖索引存在，不在此建表。

import type { DatabaseSync } from "node:sqlite";
import type { AlarmWindow, RtcDateKind, RtcRoutine } from "./contract";
import { expandRoutine, type WindowDraft } from "./rules";
import { appendEvent } from "./events";
import type { ResolvedZone } from "./tz";

export interface PlanDeps {
  db: DatabaseSync;
  now(): number;
  randomUUID(): string;
}

export interface PlanResult {
  planned: number;
  skipped: number;
  windows: WindowDraft[];
}

/** SQLite 缺列给 undefined、空值给 null，统一判空 */
function isNullish(v: unknown): boolean {
  return v === null || v === undefined;
}

/** 宽容解析 JSON 数组列：坏 JSON / 非数组一律按空数组处理，缺列不炸 */
function parseJsonArray<T>(val: unknown): T[] {
  if (Array.isArray(val)) return val as T[];
  if (typeof val === "string" && val.trim()) {
    try {
      const parsed: unknown = JSON.parse(val);
      if (Array.isArray(parsed)) return parsed as T[];
    } catch {
      // 坏 JSON 按空数组处理，不阻断当日 plan
    }
  }
  return [];
}

/** 从 rtc_routines 读出某 uid 的时刻表；列名兼容 tz_offset / tz_offset_minutes 两种口径 */
export function loadRoutines(db: DatabaseSync, uid: string): RtcRoutine[] {
  const rows = db.prepare("SELECT * FROM rtc_routines WHERE uid = ?").all(uid) as unknown as Record<string, unknown>[];

  return rows.map((row) => ({
    id: String(row.id),
    uid: String(row.uid),
    title: String(row.title ?? ""),
    instruction: isNullish(row.instruction) ? null : String(row.instruction),
    timezone: isNullish(row.timezone) ? null : String(row.timezone),
    tzOffsetMinutes: Number(row.tz_offset ?? row.tz_offset_minutes ?? 0),
    dateTypes: parseJsonArray<RtcDateKind>(row.date_types),
    alarmWindows: parseJsonArray<AlarmWindow>(row.alarm_windows),
    weekendAlarms: isNullish(row.weekend_alarms) ? undefined : parseJsonArray<AlarmWindow>(row.weekend_alarms),
    holidayAlarms: isNullish(row.holiday_alarms) ? undefined : parseJsonArray<AlarmWindow>(row.holiday_alarms),
    skipDates: parseJsonArray<string>(row.skip_dates),
    disabled: Boolean(row.disabled ?? 0),
    deliverMode: row.deliver_mode === "narration" ? "narration" : "deterministic",
    channel: String(row.channel ?? "inapp"),
    enabled: isNullish(row.enabled) ? true : Boolean(row.enabled),
  }));
}

/**
 * 给某 uid 的某日补齐窗口。重复跑同一天：已存在的窗口跳过（skipped 计数），不重复插入。
 * 每次 plan 无论是否落了新窗口，都写一条 rtc_events(action='plan') 便于对账。
 */
export function planDay(
  deps: PlanDeps,
  uid: string,
  dayKey: string,
  zone: ResolvedZone,
  opts?: { holidays?: string[] },
): PlanResult {
  const holidays = opts?.holidays ?? [];
  const now = deps.now();
  const routines = loadRoutines(deps.db, uid);

  // 当日已落库窗口：routineId → label 集合，用于幂等判定
  const existing = new Map<string, Set<string>>();
  const existingRows = deps.db
    .prepare("SELECT routine_id, label FROM rtc_windows WHERE uid = ? AND plan_date = ?")
    .all(uid, dayKey) as unknown as { routine_id: string; label: string }[];
  for (const row of existingRows) {
    const set = existing.get(row.routine_id) ?? new Set<string>();
    set.add(row.label);
    existing.set(row.routine_id, set);
  }

  const insert = deps.db.prepare(
    `INSERT OR IGNORE INTO rtc_windows (
      id, uid, routine_id, plan_date, label,
      start_ts, end_ts, every_minutes, expect_fires,
      state, fire_count, acked_ts, missed_reason, anchor_msg_id, next_due_ts,
      created_ts, updated_ts
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0, NULL, NULL, NULL, ?, ?, ?)`,
  );

  let planned = 0;
  let skipped = 0;
  const windows: WindowDraft[] = [];

  for (const routine of routines) {
    const drafts = expandRoutine(routine, dayKey, zone, holidays);
    for (const draft of drafts) {
      windows.push(draft);
      if (existing.get(routine.id)?.has(draft.label)) {
        skipped += 1;
        continue;
      }
      const info = insert.run(
        deps.randomUUID(),
        uid,
        routine.id,
        dayKey,
        draft.label,
        draft.startTs,
        draft.endTs,
        draft.everyMinutes,
        draft.expectFires,
        draft.startTs, // next_due_ts 初始 = startTs
        now,
        now,
      );
      if (info.changes === 1) planned += 1;
      else skipped += 1; // 唯一索引兜底命中：并发 / 重复跑场景下视为已存在
    }
  }

  // 事件流只追加：即使全 skipped 也记一条，便于对账当天为什么没出新窗口
  appendEvent(deps, {
    uid,
    action: "plan",
    payload: { planned, skipped, labels: windows.map((w) => w.label) },
  });

  return { planned, skipped, windows };
}
