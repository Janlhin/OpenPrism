// RTC 投递面测试：on 模式 ring 投递（站内通知 + deliver 事件 + 记账推进）、幂等重跑不增行、
// 两轮 due 投两次、expect_fires 用尽收口 missed、过 end_ts 收口 window_expired；
// shadow 档全程零通知（复用既有守护口径）；ackWindow 落 acked + ack 事件；新库 rtcMode 缺省 off。

import { describe, expect, it } from "vitest";
import type { DatabaseSync } from "node:sqlite";
import { testDb } from "./helpers-db";
import { RtcEngine } from "../src/app/rtc/engine";
import { rtcMode, setRtcMode } from "../src/app/rtc/mode";
import { NotificationStore } from "../src/app/notify";
import { resolveZone, dateKey } from "../src/app/rtc/tz";

const REF_TS = Date.UTC(2026, 11, 9, 2, 0); // 2026-12-09 10:00 +08:00 周三
const ZONE = resolveZone({ timezone: "Asia/Shanghai" }, REF_TS);
const TODAY_KEY = dateKey(ZONE, REF_TS);

let uuidSeq = 0;

function makeEngine(db: DatabaseSync, now: () => number, store: NotificationStore): RtcEngine {
  return new RtcEngine({
    db,
    now,
    randomUUID: () => `deliver-uuid-${++uuidSeq}`,
    uids: () => ["u1"],
    notify: async (uid, payload) => {
      await store.push(uid, payload);
    },
  });
}

function seedUser(db: DatabaseSync): void {
  db.prepare(
    "INSERT INTO users (uid, username, salt, pwd_hash, created_ts, emoji, color, tz_offset_minutes, builtins_seeded) VALUES (?, 'u1', 's', 'h', ?, '🐱', '#123456', 480, 1)",
  ).run("u1", 1000);
}

function seedRoutine(db: DatabaseSync): void {
  seedUser(db);
  db.prepare(
    `INSERT INTO rtc_routines (
      id, uid, title, instruction, timezone, tz_offset, date_types, alarm_windows,
      weekend_alarms, holiday_alarms, skip_dates, disabled, deliver_mode, channel, enabled, created_ts, updated_ts
    ) VALUES (?, ?, ?, NULL, ?, 480, ?, ?, NULL, NULL, ?, 0, 'deterministic', 'inapp', 1, 1000, 1000)`,
  ).run(
    "r1",
    "u1",
    "测试时刻表",
    "Asia/Shanghai",
    JSON.stringify(["workday"]),
    JSON.stringify([{ label: "早起", start: "08:00", end: "08:30", everyMinutes: 15, expectFires: 2 }]),
    JSON.stringify([]),
  );
}

interface SeedWindowOpts {
  start: number;
  end: number;
  everyMinutes?: number;
  expectFires?: number;
  state?: string;
  fireCount?: number;
  label?: string;
}

function seedWindow(db: DatabaseSync, opts: SeedWindowOpts): void {
  db.prepare(
    `INSERT INTO rtc_windows (
      id, uid, routine_id, plan_date, label, start_ts, end_ts, every_minutes, expect_fires,
      state, fire_count, acked_ts, missed_reason, anchor_msg_id, next_due_ts, created_ts, updated_ts
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?, 1000, 1000)`,
  ).run(
    "w1",
    "u1",
    "r1",
    TODAY_KEY,
    opts.label ?? "晨练",
    opts.start,
    opts.end,
    opts.everyMinutes ?? 15,
    opts.expectFires ?? 2,
    opts.state ?? "pending",
    opts.fireCount ?? 0,
    opts.start,
  );
}

function countNotifications(db: DatabaseSync, uid: string): number {
  const row = db.prepare("SELECT COUNT(*) AS n FROM notifications WHERE uid = ?").get(uid) as { n: number };
  return row.n;
}

function countEvents(db: DatabaseSync, uid: string, action: string): number {
  const row = db.prepare("SELECT COUNT(*) AS n FROM rtc_events WHERE uid = ? AND action = ?").get(uid, action) as {
    n: number;
  };
  return row.n;
}

function getWindow(db: DatabaseSync, id: string) {
  return db
    .prepare(
      `SELECT state, fire_count, expect_fires, next_due_ts, missed_reason, acked_ts, label
         FROM rtc_windows WHERE id = ?`,
    )
    .get(id) as {
    state: string;
    fire_count: number;
    expect_fires: number;
    next_due_ts: number | null;
    missed_reason: string | null;
    acked_ts: number | null;
    label: string;
  };
}

function lastEvent(db: DatabaseSync, uid: string, action: string) {
  return db
    .prepare("SELECT payload_json FROM rtc_events WHERE uid = ? AND action = ? ORDER BY id DESC LIMIT 1")
    .get(uid, action) as { payload_json: string | null };
}

describe("RTC 投递面（on 模式）", () => {
  it("到点窗口 tick 一次：通知 +1、deliver 事件 +1、fire_count 0→1、next_due_ts 推进", async () => {
    const db = testDb();
    seedRoutine(db);
    const start = REF_TS;
    const end = REF_TS + 30 * 60_000;
    seedWindow(db, { start, end, everyMinutes: 15, expectFires: 2, label: "晨练" });
    setRtcMode(db, "on");

    const store = new NotificationStore({ db, now: () => REF_TS });
    const engine = makeEngine(db, () => REF_TS, store);

    await engine.tick();

    expect(countNotifications(db, "u1")).toBe(1);
    expect(countEvents(db, "u1", "deliver")).toBe(1);
    const w = getWindow(db, "w1");
    expect(w.fire_count).toBe(1);
    expect(w.state).toBe("ringing");
    expect(w.next_due_ts).toBe(start + 15 * 60_000);
  });

  it("未到下一次 due 再跑 tick：通知行数与 deliver 事件数不变（幂等）", async () => {
    const db = testDb();
    seedRoutine(db);
    const start = REF_TS;
    const end = REF_TS + 30 * 60_000;
    seedWindow(db, { start, end, everyMinutes: 15, expectFires: 2, label: "晨练" });
    setRtcMode(db, "on");

    const nowTs = start;
    const store = new NotificationStore({ db, now: () => nowTs });
    const engine = makeEngine(db, () => nowTs, store);

    await engine.tick();
    expect(countNotifications(db, "u1")).toBe(1);
    expect(countEvents(db, "u1", "deliver")).toBe(1);

    // 同一时刻重跑：还没到下一次 due，不许再发第二行通知
    await engine.tick();
    expect(countNotifications(db, "u1")).toBe(1);
    expect(countEvents(db, "u1", "deliver")).toBe(1);
    const w = getWindow(db, "w1");
    expect(w.fire_count).toBe(1);
  });

  it("到下一次 due 再 tick：第二行通知；expect_fires 用尽后收口 missed + expect_fires_reached", async () => {
    const db = testDb();
    seedRoutine(db);
    const start = REF_TS;
    const end = REF_TS + 30 * 60_000;
    seedWindow(db, { start, end, everyMinutes: 15, expectFires: 2, label: "晨练" });
    setRtcMode(db, "on");

    let nowTs = start;
    const store = new NotificationStore({ db, now: () => nowTs });
    const engine = makeEngine(db, () => nowTs, store);

    await engine.tick(); // 第一次 due
    expect(countNotifications(db, "u1")).toBe(1);

    nowTs = start + 15 * 60_000; // 第二次 due
    await engine.tick();

    expect(countNotifications(db, "u1")).toBe(2);
    expect(countEvents(db, "u1", "deliver")).toBe(2);
    const w = getWindow(db, "w1");
    expect(w.fire_count).toBe(2);
    expect(w.state).toBe("missed");
    expect(w.missed_reason).toBe("expect_fires_reached");
    expect(w.next_due_ts).toBeNull();
  });

  it("过 end_ts：收口 missed + window_expired，写 missed 事件，不落通知", async () => {
    const db = testDb();
    seedRoutine(db);
    seedWindow(db, {
      start: REF_TS - 30 * 60_000,
      end: REF_TS - 60_000,
      everyMinutes: 15,
      expectFires: 2,
      label: "晚练",
    });
    setRtcMode(db, "on");

    const store = new NotificationStore({ db, now: () => REF_TS });
    const engine = makeEngine(db, () => REF_TS, store);

    await engine.tick();

    const w = getWindow(db, "w1");
    expect(w.state).toBe("missed");
    expect(w.missed_reason).toBe("window_expired");
    expect(countEvents(db, "u1", "missed")).toBeGreaterThanOrEqual(1);
    expect(countNotifications(db, "u1")).toBe(0);
  });
});

describe("RTC 投递面（shadow 守护）", () => {
  it("shadow 模式：到点窗口连跑两轮，全程零通知、零 deliver 事件、fire_count 不动", async () => {
    const db = testDb();
    seedRoutine(db);
    seedWindow(db, { start: REF_TS, end: REF_TS + 30 * 60_000, everyMinutes: 15, expectFires: 2, label: "晨练" });
    setRtcMode(db, "shadow");

    const store = new NotificationStore({ db, now: () => REF_TS });
    const engine = makeEngine(db, () => REF_TS, store);

    await engine.tick();
    await engine.tick();

    expect(countNotifications(db, "u1")).toBe(0);
    expect(countEvents(db, "u1", "deliver")).toBe(0);
    const w = getWindow(db, "w1");
    expect(w.fire_count).toBe(0);
  });
});

describe("RTC ackWindow", () => {
  it("ack 后状态 acked、写 acked_ts，rtc_events 补一条 ack 事件（带 label）", async () => {
    const db = testDb();
    seedRoutine(db);
    seedWindow(db, { start: REF_TS, end: REF_TS + 30 * 60_000, everyMinutes: 15, expectFires: 2, label: "晨练" });

    const store = new NotificationStore({ db, now: () => REF_TS });
    const engine = makeEngine(db, () => REF_TS, store);

    await engine.ackWindow("u1", "w1");

    const w = getWindow(db, "w1");
    expect(w.state).toBe("acked");
    expect(w.acked_ts).not.toBeNull();
    expect(countEvents(db, "u1", "ack")).toBe(1);
    const ackEvent = lastEvent(db, "u1", "ack");
    expect(ackEvent.payload_json).not.toBeNull();
    expect(JSON.parse(ackEvent.payload_json as string)).toMatchObject({ label: "晨练" });
  });

  it("ack 终态窗口：不改状态、不写 ack 事件", async () => {
    const db = testDb();
    seedRoutine(db);
    seedWindow(db, {
      start: REF_TS - 30 * 60_000,
      end: REF_TS - 60_000,
      everyMinutes: 15,
      expectFires: 2,
      label: "晚练",
      state: "missed",
    });

    const store = new NotificationStore({ db, now: () => REF_TS });
    const engine = makeEngine(db, () => REF_TS, store);

    await engine.ackWindow("u1", "w1");

    const w = getWindow(db, "w1");
    expect(w.state).toBe("missed");
    expect(countEvents(db, "u1", "ack")).toBe(0);
  });
});

describe("rtc_mode 缺省", () => {
  it("新库未写 rtc_mode 时，rtcMode 缺省返回 off（openDb / 启动不自动写 shadow/on）", () => {
    const db = testDb();
    expect(rtcMode(db)).toBe("off");
  });
});
