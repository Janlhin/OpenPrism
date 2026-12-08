// RtcEngine 编排测试：off 不落窗口；shadow 落窗口但不写 notifications；同日重复 tick 行数不变；
// 昨日在飞窗口 rollover 收口成 missed 且行不删；源码层 engine/rollover 不 import 通知/IM 模块。

import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { DatabaseSync } from "node:sqlite";
import { testDb } from "./helpers-db";
import { RtcEngine } from "../src/app/rtc/engine";
import { setRtcMode } from "../src/app/rtc/mode";
import { resolveZone, dateKey } from "../src/app/rtc/tz";

const REF_TS = Date.UTC(2026, 11, 9, 2, 0); // 2026-12-09 10:00 +08:00 周三
const ZONE = resolveZone({ timezone: "Asia/Shanghai" }, REF_TS);
const TODAY_KEY = dateKey(ZONE, REF_TS);

let uuidSeq = 0;

function makeEngine(db: DatabaseSync): RtcEngine {
  return new RtcEngine({
    db,
    now: () => REF_TS,
    randomUUID: () => `engine-uuid-${++uuidSeq}`,
    uids: () => ["u1"],
  });
}

function makeEngineNow(db: DatabaseSync, now: () => number): RtcEngine {
  return new RtcEngine({
    db,
    now,
    randomUUID: () => `engine-uuid-${++uuidSeq}`,
    uids: () => ["u1"],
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

function countWindows(db: DatabaseSync, uid: string, dayKey: string): number {
  const row = db.prepare("SELECT COUNT(*) AS n FROM rtc_windows WHERE uid = ? AND plan_date = ?").get(uid, dayKey) as {
    n: number;
  };
  return row.n;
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

describe("RtcEngine.tick", () => {
  it("mode=off：不落任何窗口，不写事件", async () => {
    const db = testDb();
    seedRoutine(db);
    const engine = makeEngine(db);

    const result = await engine.tick();
    expect(result.mode).toBe("off");
    expect(result.planned).toBe(0);
    expect(result.skipped).toBe(0);
    expect(result.rolled).toBe(0);
    expect(countWindows(db, "u1", TODAY_KEY)).toBe(0);
    expect(countEvents(db, "u1", "plan")).toBe(0);
  });

  it("mode=shadow：落当日窗口，但不新增 notifications 行", async () => {
    const db = testDb();
    seedRoutine(db);
    setRtcMode(db, "shadow");
    const engine = makeEngine(db);

    const result = await engine.tick();
    expect(result.mode).toBe("shadow");
    expect(result.planned).toBe(1);
    expect(countWindows(db, "u1", TODAY_KEY)).toBe(1);
    expect(countNotifications(db, "u1")).toBe(0); // shadow 绝不投递、绝不写站内通知
  });

  it("同日重复 tick：窗口行数不变（幂等）", async () => {
    const db = testDb();
    seedRoutine(db);
    setRtcMode(db, "shadow");
    const engine = makeEngine(db);

    await engine.tick();
    await engine.tick();
    expect(countWindows(db, "u1", TODAY_KEY)).toBe(1);
  });

  it("昨日 pending 窗口 rollover 后变 missed，行还在，且写 rollover 事件", async () => {
    const db = testDb();
    seedRoutine(db);
    setRtcMode(db, "shadow");
    // 昨日遗留的在飞窗口（直插库，模拟上一轮没收口干净）
    db.prepare(
      `INSERT INTO rtc_windows (
        id, uid, routine_id, plan_date, label, start_ts, end_ts, every_minutes, expect_fires,
        state, fire_count, acked_ts, missed_reason, anchor_msg_id, next_due_ts, created_ts, updated_ts
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0, NULL, NULL, NULL, ?, 1000, 1000)`,
    ).run(
      "w-old",
      "u1",
      "r1",
      "2026-12-08",
      "昨日窗",
      REF_TS - 86_400_000,
      REF_TS - 3600_000,
      15,
      2,
      REF_TS - 86_400_000,
    );

    const engine = makeEngine(db);
    const result = await engine.tick();

    expect(result.rolled).toBe(1);
    const row = db.prepare("SELECT state, missed_reason FROM rtc_windows WHERE id = ?").get("w-old") as {
      state: string;
      missed_reason: string | null;
    };
    expect(row.state).toBe("missed"); // 收口成 missed
    expect(row.missed_reason).toBe("window_expired");
    expect(countWindows(db, "u1", "2026-12-08")).toBe(1); // 行绝不 DELETE
    expect(countEvents(db, "u1", "rollover")).toBe(1);
  });
});

describe("plan 门闩（D2）：同日同指纹跳过 plan，rollover 每轮照跑", () => {
  it("shadow 下同一天连 tick 三次：plan 事件恰好 1 条，窗口行数不变", async () => {
    const db = testDb();
    seedRoutine(db);
    setRtcMode(db, "shadow");
    const engine = makeEngineNow(db, () => REF_TS);

    await engine.tick();
    await engine.tick();
    await engine.tick();

    expect(countEvents(db, "u1", "plan")).toBe(1);
    expect(countWindows(db, "u1", TODAY_KEY)).toBe(1);
  });

  it("规则指纹变化（改 updated_ts）后再 tick：新增 1 条 plan 事件（总 2 条）", async () => {
    const db = testDb();
    seedRoutine(db);
    setRtcMode(db, "shadow");
    const engine = makeEngineNow(db, () => REF_TS);

    await engine.tick();
    expect(countEvents(db, "u1", "plan")).toBe(1);

    db.prepare("UPDATE rtc_routines SET updated_ts = ? WHERE id = ?").run(2000, "r1");
    await engine.tick();

    expect(countEvents(db, "u1", "plan")).toBe(2);
    expect(countWindows(db, "u1", TODAY_KEY)).toBe(1); // 窗口幂等，不增行
  });

  it("跨日（now 推进到次日）后再 tick：当日窗口重建、plan 事件 +1", async () => {
    const db = testDb();
    seedRoutine(db);
    setRtcMode(db, "shadow");
    let nowTs = REF_TS;
    const engine = makeEngineNow(db, () => nowTs);

    await engine.tick();
    expect(countEvents(db, "u1", "plan")).toBe(1);

    nowTs = REF_TS + 86_400_000;
    const day2Key = dateKey(ZONE, nowTs);
    await engine.tick();

    expect(countEvents(db, "u1", "plan")).toBe(2);
    expect(countWindows(db, "u1", day2Key)).toBe(1);
  });

  it("门闩只影响 plan：同日第二次 tick 里昨日 pending 窗口仍被收口", async () => {
    const db = testDb();
    seedRoutine(db);
    setRtcMode(db, "shadow");
    const engine = makeEngineNow(db, () => REF_TS);

    await engine.tick(); // 首轮 plan，门闩置上

    // 首轮之后才出现的昨日遗留窗口（直插库，模拟上一轮没收口干净）
    db.prepare(
      `INSERT INTO rtc_windows (
        id, uid, routine_id, plan_date, label, start_ts, end_ts, every_minutes, expect_fires,
        state, fire_count, acked_ts, missed_reason, anchor_msg_id, next_due_ts, created_ts, updated_ts
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0, NULL, NULL, NULL, ?, 1000, 1000)`,
    ).run(
      "w-old",
      "u1",
      "r1",
      "2026-12-08",
      "昨日窗",
      REF_TS - 86_400_000,
      REF_TS - 3600_000,
      15,
      2,
      REF_TS - 86_400_000,
    );

    await engine.tick(); // 这一轮 plan 被门闩跳过，但 rollover 仍要收口

    const row = db.prepare("SELECT state, missed_reason FROM rtc_windows WHERE id = ?").get("w-old") as {
      state: string;
      missed_reason: string | null;
    };
    expect(row.state).toBe("missed");
    expect(row.missed_reason).toBe("window_expired");
    expect(countWindows(db, "u1", "2026-12-08")).toBe(1); // 行绝不 DELETE
    expect(countEvents(db, "u1", "rollover")).toBe(1);
    expect(countEvents(db, "u1", "plan")).toBe(1); // plan 没被门闩外的路径重复写
  });
});

describe("源码边界：engine / rollover 不碰通知与 IM 模块", () => {
  it("engine.ts 与 rollover.ts 不 import notify / ilink / wechat 模块", () => {
    const rtcDir = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "app", "rtc");
    for (const file of ["engine.ts", "rollover.ts"]) {
      const text = readFileSync(join(rtcDir, file), "utf8");
      expect(/from\s+["'][^"']*(notify|ilink|wechat-bridge|im\/)/.test(text), `${file}: 不应引入 notify`).toBe(false);
    }
  });
});
