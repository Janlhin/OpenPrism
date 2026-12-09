// 定时任务执行器 · 第 1 片：三表存取 + 到点触发门闩。
// 覆盖验收：J-A 同日三 tick 恰好 1 行 run；J-F 同日重跑行数不变、run_id 不变。
// 另守边界：enabled=0 不触发；纯手动 job（routine_id 为空）不被 tick 触发。

import { describe, expect, it } from "vitest";
import type { DatabaseSync } from "node:sqlite";
import { testDb } from "./helpers-db";
import { JobStore, deriveRunId } from "../src/app/job-store";
import { JobTrigger } from "../src/app/job-trigger";

const REF_TS = Date.UTC(2026, 11, 9, 2, 0); // 2026-12-09 10:00 +08:00 周三
const RUN_DATE = "2026-12-09";

function seedUser(db: DatabaseSync): void {
  db.prepare(
    "INSERT INTO users (uid, username, salt, pwd_hash, created_ts, emoji, color, tz_offset_minutes, builtins_seeded) VALUES (?, 'u1', 's', 'h', ?, '🐱', '#123456', 480, 1)",
  ).run("u1", 1000);
}

function seedRoutine(db: DatabaseSync, id: string): void {
  seedUser(db);
  db.prepare(
    `INSERT INTO rtc_routines (
      id, uid, title, instruction, timezone, tz_offset, date_types, alarm_windows,
      weekend_alarms, holiday_alarms, skip_dates, disabled, deliver_mode, channel, enabled, created_ts, updated_ts
    ) VALUES (?, ?, ?, NULL, ?, 480, ?, ?, NULL, NULL, ?, 0, 'deterministic', 'inapp', 1, 1000, 1000)`,
  ).run(
    id,
    "u1",
    "测试时刻表",
    "Asia/Shanghai",
    JSON.stringify(["workday"]),
    JSON.stringify([{ label: "早起", start: "08:00", end: "08:30", everyMinutes: 15, expectFires: 2 }]),
    JSON.stringify([]),
  );
}

function makeTrigger(db: DatabaseSync): JobTrigger {
  return new JobTrigger({ db, now: () => REF_TS, randomUUID: () => "trigger-uuid", uids: () => ["u1"] });
}

describe("J-A 到点只触发一次", () => {
  it("同日连续三 tick：job_runs 恰好 1 行，run_id 按 job_id+日期派生", async () => {
    const db = testDb();
    seedRoutine(db, "r1");
    const store = new JobStore({ db, now: () => REF_TS, randomUUID: () => "j1" });
    const job = store.createJob({
      uid: "u1",
      title: "行业早报",
      routineId: "r1",
      outputDir: "briefs",
    });
    store.setEnabled("u1", job.jobId, true);
    store.addSource("u1", job.jobId, { url: "https://example.com/feed" });

    const trigger = makeTrigger(db);
    await trigger.runOnce();
    await trigger.runOnce();
    await trigger.runOnce();

    expect(store.countRuns("u1", job.jobId)).toBe(1);
    const run = store.findRun("u1", job.jobId, RUN_DATE);
    expect(run).toBeDefined();
    expect(run?.runId).toBe(deriveRunId(job.jobId, RUN_DATE));
    expect(run?.status).toBe("running");
  });

  it("enabled=0 的 job 不参与 tick 触发（零 run 行）", async () => {
    const db = testDb();
    seedRoutine(db, "r1");
    const store = new JobStore({ db, now: () => REF_TS, randomUUID: () => "j2" });
    const job = store.createJob({
      uid: "u1",
      title: "关掉的早报",
      routineId: "r1",
      outputDir: "briefs",
    });
    store.setEnabled("u1", job.jobId, false);

    const trigger = makeTrigger(db);
    await trigger.runOnce();

    expect(store.countRuns("u1", job.jobId)).toBe(0);
  });

  it("纯手动 job（routine_id 为空）不被 tick 触发", async () => {
    const db = testDb();
    seedUser(db);
    const store = new JobStore({ db, now: () => REF_TS, randomUUID: () => "j3" });
    const job = store.createJob({
      uid: "u1",
      title: "手动备忘",
      routineId: null,
      outputDir: "memos",
    });

    const trigger = makeTrigger(db);
    await trigger.runOnce();

    expect(store.countRuns("u1", job.jobId)).toBe(0);
  });
});

describe("J-F 同日重跑不新增行", () => {
  it("同日再跑一次：行数不变、run_id 不变（覆盖同一行，不追加）", async () => {
    const db = testDb();
    seedRoutine(db, "r1");
    const store = new JobStore({ db, now: () => REF_TS, randomUUID: () => "j4" });
    const job = store.createJob({
      uid: "u1",
      title: "行业早报",
      routineId: "r1",
      outputDir: "briefs",
    });
    store.setEnabled("u1", job.jobId, true);

    const trigger = makeTrigger(db);
    await trigger.runOnce();
    const first = store.findRun("u1", job.jobId, RUN_DATE);
    expect(first).toBeDefined();

    await trigger.runOnce(); // 同日重跑
    const second = store.findRun("u1", job.jobId, RUN_DATE);

    expect(store.countRuns("u1", job.jobId)).toBe(1);
    expect(second?.runId).toBe(first!.runId);
  });
});
