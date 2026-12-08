// RTC plan / simulate 单测：幂等三连跑、dateKind 选窗口、skip/disabled 拦截、routine 与 uid 隔离、
// 事件流记账、预演与 judge 手推同源（只读不改库）。

import { describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { testDb } from "./helpers-db";
import { planDay, type PlanDeps } from "../src/app/rtc/plan";
import { simulateDay } from "../src/app/rtc/simulate";
import { judge, nextDueAfterFire } from "../src/app/rtc/judge";
import type { AlarmWindow, RtcDateKind } from "../src/app/rtc/contract";
import { resolveZone, dateKey, wallClockToTs } from "../src/app/rtc/tz";

// 2026-12-09 周三 10:00（UTC+8），Asia/Shanghai 无 DST，固定偏移场景
const REF_TS = Date.UTC(2026, 11, 9, 2, 0);
const WEEKEND_TS = Date.UTC(2026, 11, 12, 2, 0); // 周六
const HOLIDAY_TS = Date.UTC(2026, 11, 25, 2, 0); // 周五，当作节假日

function rtcDb(): DatabaseSync {
  const db = testDb();
  db.exec(`
    CREATE TABLE IF NOT EXISTS rtc_routines (
      id TEXT PRIMARY KEY,
      uid TEXT NOT NULL,
      title TEXT NOT NULL,
      instruction TEXT,
      timezone TEXT,
      tz_offset INTEGER NOT NULL DEFAULT 0,
      tz_offset_minutes INTEGER,
      date_types TEXT,
      alarm_windows TEXT,
      weekend_alarms TEXT,
      holiday_alarms TEXT,
      skip_dates TEXT,
      disabled INTEGER NOT NULL DEFAULT 0,
      deliver_mode TEXT NOT NULL DEFAULT 'deterministic',
      channel TEXT NOT NULL DEFAULT 'inapp',
      enabled INTEGER NOT NULL DEFAULT 1,
      created_ts INTEGER NOT NULL,
      updated_ts INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS rtc_windows (
      id TEXT PRIMARY KEY,
      uid TEXT NOT NULL,
      routine_id TEXT NOT NULL,
      plan_date TEXT NOT NULL,
      label TEXT NOT NULL,
      start_ts INTEGER NOT NULL,
      end_ts INTEGER NOT NULL,
      every_minutes INTEGER NOT NULL,
      expect_fires INTEGER NOT NULL,
      state TEXT NOT NULL,
      fire_count INTEGER NOT NULL DEFAULT 0,
      acked_ts INTEGER,
      missed_reason TEXT,
      anchor_msg_id TEXT,
      next_due_ts INTEGER,
      created_ts INTEGER NOT NULL,
      updated_ts INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS rtc_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      uid TEXT NOT NULL,
      ts INTEGER NOT NULL,
      action TEXT NOT NULL,
      window_id TEXT,
      routine_id TEXT,
      payload_json TEXT
    );
  `);
  return db;
}

interface RoutineFixture {
  id: string;
  uid?: string;
  title?: string;
  dateTypes?: RtcDateKind[];
  alarmWindows?: AlarmWindow[];
  weekendAlarms?: AlarmWindow[];
  holidayAlarms?: AlarmWindow[];
  skipDates?: string[];
  disabled?: boolean;
  enabled?: boolean;
}

function insertRoutine(db: DatabaseSync, f: RoutineFixture): void {
  db.prepare(
    `INSERT INTO rtc_routines (
      id, uid, title, instruction, timezone, tz_offset,
      date_types, alarm_windows, weekend_alarms, holiday_alarms, skip_dates,
      disabled, deliver_mode, channel, enabled, created_ts, updated_ts
    ) VALUES (?, ?, ?, NULL, NULL, 480, ?, ?, ?, ?, ?, ?, 'deterministic', 'inapp', ?, 1000, 1000)`,
  ).run(
    f.id,
    f.uid ?? "u1",
    f.title ?? f.id,
    JSON.stringify(f.dateTypes ?? ["workday"]),
    JSON.stringify(f.alarmWindows ?? []),
    f.weekendAlarms === undefined || f.weekendAlarms === null ? null : JSON.stringify(f.weekendAlarms),
    f.holidayAlarms === undefined || f.holidayAlarms === null ? null : JSON.stringify(f.holidayAlarms),
    JSON.stringify(f.skipDates ?? []),
    f.disabled ? 1 : 0,
    f.enabled === undefined || f.enabled === null ? 1 : f.enabled ? 1 : 0,
  );
}

function depsFor(db: DatabaseSync): PlanDeps {
  return { db, now: () => 1000, randomUUID };
}

function countWindows(db: DatabaseSync, uid: string, dayKey: string): number {
  const row = db.prepare("SELECT COUNT(*) AS n FROM rtc_windows WHERE uid = ? AND plan_date = ?").get(uid, dayKey) as {
    n: number;
  };
  return row.n;
}

function planLabels(db: DatabaseSync, uid: string, dayKey: string): string[] {
  const rows = db
    .prepare("SELECT label FROM rtc_windows WHERE uid = ? AND plan_date = ? ORDER BY label")
    .all(uid, dayKey) as { label: string }[];
  return rows.map((r) => r.label);
}

function countPlanEvents(db: DatabaseSync, uid: string): number {
  const row = db.prepare("SELECT COUNT(*) AS n FROM rtc_events WHERE uid = ? AND action = 'plan'").get(uid) as {
    n: number;
  };
  return row.n;
}

const MORNING: AlarmWindow = { label: "早起", start: "08:00", end: "08:30", everyMinutes: 15, expectFires: 2 };

describe("planDay 幂等", () => {
  it("同一 dayKey 连跑三次：第一次 planned=N，后两次 planned=0 / skipped=N，行数不变", () => {
    const db = rtcDb();
    const zone = resolveZone({ timezone: "Asia/Shanghai" }, REF_TS);
    const dayKey = dateKey(zone, REF_TS);
    insertRoutine(db, { id: "r1", alarmWindows: [MORNING] });

    const first = planDay(depsFor(db), "u1", dayKey, zone);
    expect(first.planned).toBe(1);
    expect(first.skipped).toBe(0);
    expect(countWindows(db, "u1", dayKey)).toBe(1);

    const second = planDay(depsFor(db), "u1", dayKey, zone);
    expect(second.planned).toBe(0);
    expect(second.skipped).toBe(1);
    expect(countWindows(db, "u1", dayKey)).toBe(1);

    const third = planDay(depsFor(db), "u1", dayKey, zone);
    expect(third.planned).toBe(0);
    expect(third.skipped).toBe(1);
    expect(countWindows(db, "u1", dayKey)).toBe(1);
  });

  it("每次 plan 都写一条 action='plan' 事件（含全 skipped 的那次）", () => {
    const db = rtcDb();
    const zone = resolveZone({ timezone: "Asia/Shanghai" }, REF_TS);
    const dayKey = dateKey(zone, REF_TS);
    insertRoutine(db, { id: "r1", alarmWindows: [MORNING] });

    planDay(depsFor(db), "u1", dayKey, zone);
    planDay(depsFor(db), "u1", dayKey, zone);
    planDay(depsFor(db), "u1", dayKey, zone);
    expect(countPlanEvents(db, "u1")).toBe(3);
  });
});

describe("planDay 日期类型选窗口", () => {
  it("工作日用 alarmWindows，周末用 weekendAlarms，节假日用 holidayAlarms", () => {
    const db = rtcDb();
    const zone = resolveZone({ timezone: "Asia/Shanghai" }, REF_TS);
    const workdayKey = dateKey(zone, REF_TS);
    const weekendKey = dateKey(zone, WEEKEND_TS);
    const holidayKey = dateKey(zone, HOLIDAY_TS);

    insertRoutine(db, {
      id: "r1",
      dateTypes: ["workday", "weekend", "holiday"],
      alarmWindows: [MORNING],
      weekendAlarms: [{ label: "周末散步", start: "09:00", end: "09:30", everyMinutes: 30, expectFires: 1 }],
      holidayAlarms: [{ label: "节日加餐", start: "10:00", end: "10:30", everyMinutes: 30, expectFires: 1 }],
    });

    planDay(depsFor(db), "u1", workdayKey, zone);
    expect(planLabels(db, "u1", workdayKey)).toEqual(["早起"]);

    planDay(depsFor(db), "u1", weekendKey, zone);
    expect(planLabels(db, "u1", weekendKey)).toEqual(["周末散步"]);

    planDay(depsFor(db), "u1", holidayKey, zone, { holidays: [holidayKey] });
    expect(planLabels(db, "u1", holidayKey)).toEqual(["节日加餐"]);
  });
});

describe("planDay 拦截", () => {
  it("skipDates 命中与 disabled 都不落行", () => {
    const db = rtcDb();
    const zone = resolveZone({ timezone: "Asia/Shanghai" }, REF_TS);
    const dayKey = dateKey(zone, REF_TS);

    insertRoutine(db, { id: "r-skip", skipDates: [dayKey], alarmWindows: [MORNING] });
    insertRoutine(db, { id: "r-off", disabled: true, alarmWindows: [MORNING] });

    const result = planDay(depsFor(db), "u1", dayKey, zone);
    expect(result.planned).toBe(0);
    expect(countWindows(db, "u1", dayKey)).toBe(0);
  });
});

describe("planDay 隔离", () => {
  it("两个 routine 窗口不串；其他 uid 的窗口不落进来", () => {
    const db = rtcDb();
    const zone = resolveZone({ timezone: "Asia/Shanghai" }, REF_TS);
    const dayKey = dateKey(zone, REF_TS);

    insertRoutine(db, {
      id: "r1",
      alarmWindows: [
        { label: "早起", start: "08:00", end: "08:30", everyMinutes: 15, expectFires: 2 },
        { label: "午间", start: "12:00", end: "12:20", everyMinutes: 20, expectFires: 1 },
      ],
    });
    insertRoutine(db, {
      id: "r-other",
      uid: "u2",
      alarmWindows: [{ label: "他户窗口", start: "07:00", end: "07:30", everyMinutes: 30, expectFires: 1 }],
    });

    planDay(depsFor(db), "u1", dayKey, zone);
    expect(planLabels(db, "u1", dayKey)).toEqual(["午间", "早起"]);
    expect(countWindows(db, "u2", dayKey)).toBe(0);
  });
});

describe("simulateDay 同源只读", () => {
  it("fires 与 judge 手动推进逐项相等；预演前后行数不变", () => {
    const db = rtcDb();
    const zone = resolveZone({ timezone: "Asia/Shanghai" }, REF_TS);
    const dayKey = dateKey(zone, REF_TS);
    insertRoutine(db, { id: "r1", alarmWindows: [MORNING] });
    planDay(depsFor(db), "u1", dayKey, zone);

    const before = countWindows(db, "u1", dayKey);
    const report = simulateDay({ db, now: () => 1000 }, "u1", dayKey, zone);
    const after = countWindows(db, "u1", dayKey);
    expect(after).toBe(before);

    expect(report.windows).toHaveLength(1);
    const sim = report.windows[0];

    // 独立手推：同一 judge 逐步推进，不抄 simulate 的序列
    const manual: number[] = [];
    let state: "pending" | "ringing" = "pending";
    let fireCount = 0;
    let cursor = sim.startTs;
    for (;;) {
      const verdict = judge(
        {
          state,
          startTs: sim.startTs,
          endTs: sim.endTs,
          everyMinutes: sim.everyMinutes,
          expectFires: sim.expectFires,
          fireCount,
        },
        cursor,
      );
      if (verdict.kind !== "ring") break;
      manual.push(verdict.at);
      fireCount += 1;
      state = "ringing";
      const next = nextDueAfterFire(
        {
          startTs: sim.startTs,
          endTs: sim.endTs,
          everyMinutes: sim.everyMinutes,
          expectFires: sim.expectFires,
          fireCount: fireCount - 1,
        },
        verdict.at,
      );
      if (next === null) break;
      cursor = next;
    }

    expect(sim.fires).toEqual(manual);

    // 具体时刻序列：08:00 与 08:15（+08:00 墙钟）
    const first = wallClockToTs(zone, { y: 2026, m: 12, d: 9, hh: 8, mm: 0 });
    expect(sim.fires).toEqual([first, first + 15 * 60000]);
    expect(sim.existingFireCount).toBe(0);
    expect(report.totalFires).toBe(2);
    expect(report.stray).toEqual([]);
  });
});
