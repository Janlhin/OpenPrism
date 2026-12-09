// 定时任务执行器 · 第 4 片：产出落地 + pending_review + 站内通知 + 确认接口。
// 覆盖验收：J-E require_review=1 绝不外发（假 fetch 零出站调用）；成稿落到 <output_dir>/<job_id>/<YYYY-MM-DD>.md；
// 待确认通知带「待确认」与产出路径；确认后 pending_review → ok。

import { describe, expect, it } from "vitest";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { existsSync, readFileSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { testDb } from "./helpers-db";
import { createMockLlmAdapter } from "../src/harness/index";
import type { PlatformEnv } from "../src/harness/env";
import { JobStore } from "../src/app/job-store";
import { JobRunner } from "../src/app/job-runner";
import { NotificationStore } from "../src/app/notify";
import type { FetchLike } from "../src/app/job-fetch";

const REF_TS = Date.UTC(2026, 11, 9, 2, 0);
const RUN_DATE = "2026-12-09";

const env = {
  fetch: async () => {
    throw new Error("no fetch");
  },
  now: () => REF_TS,
  randomUUID: () => "test-uuid",
} as PlatformEnv;

function seedUser(db: DatabaseSync): void {
  db.prepare(
    "INSERT INTO users (uid, username, salt, pwd_hash, created_ts, emoji, color, tz_offset_minutes, builtins_seeded) VALUES (?, 'u1', 's', 'h', ?, '🐱', '#123456', 480, 1)",
  ).run("u1", 1000);
}

function makeRunner(db: DatabaseSync, fetch: FetchLike) {
  const store = new JobStore({ db, now: () => REF_TS, randomUUID: () => "job-uuid" });
  const notifications = new NotificationStore({ db, now: () => REF_TS });
  const adapter = createMockLlmAdapter([{ kind: "text", text: "今日成稿：三条要点已整理。" }]).adapter;
  const runner = new JobRunner({
    db,
    now: () => REF_TS,
    randomUUID: () => "run-uuid",
    env,
    adapterFor: async () => ({ adapter, model: "mock-model" }),
    fetch,
    notifications,
  });
  return { store, notifications, runner };
}

describe("J-E require_review=1 零外发", () => {
  it("要人确认的产出停 pending_review：假 fetch 零出站调用，通知带「待确认」与路径", async () => {
    const db = testDb();
    seedUser(db);
    const outputDir = await mkdtemp(join(tmpdir(), "op-job-out-"));
    let fetchCalls = 0;
    const fakeFetch: FetchLike = async () => {
      fetchCalls += 1;
      return new Response("<rss/>", { status: 200 });
    };
    const { store, notifications, runner } = makeRunner(db, fakeFetch);

    const job = store.createJob({
      uid: "u1",
      title: "行业早报",
      routineId: "r1",
      outputDir,
      requireReview: true,
    });
    // 无订阅源：源抓取循环一次都不发；模型走 mock，零网络
    const run = store.beginRun("u1", job.jobId, RUN_DATE);

    const finished = await runner.run({ uid: "u1", job, runDate: RUN_DATE, runId: run.runId });

    expect(fetchCalls).toBe(0); // 零出站
    expect(finished.status).toBe("pending_review");
    expect(finished.outputPath).toBeTruthy();
    expect(existsSync(finished.outputPath!)).toBe(true);

    const notes = await notifications.list("u1");
    expect(notes).toHaveLength(1);
    expect(notes[0]!.kind).toBe("job");
    expect(notes[0]!.text).toContain("待确认");
    expect(notes[0]!.text).toContain(finished.outputPath!);
  });

  it("require_review=0：产出直接 ok，不进待确认", async () => {
    const db = testDb();
    seedUser(db);
    const outputDir = await mkdtemp(join(tmpdir(), "op-job-out-"));
    const { store, runner } = makeRunner(db, async () => new Response("<rss/>", { status: 200 }));

    const job = store.createJob({
      uid: "u1",
      title: "自动简报",
      routineId: "r1",
      outputDir,
      requireReview: false,
    });
    const run = store.beginRun("u1", job.jobId, RUN_DATE);
    const finished = await runner.run({ uid: "u1", job, runDate: RUN_DATE, runId: run.runId });

    expect(finished.status).toBe("ok");
  });
});

describe("产出落地路径", () => {
  it("成稿写到 <output_dir>/<job_id>/<YYYY-MM-DD>.md，含标题/日期/正文", async () => {
    const db = testDb();
    seedUser(db);
    const outputDir = await mkdtemp(join(tmpdir(), "op-job-out-"));
    const { store, runner } = makeRunner(db, async () => new Response("<rss/>", { status: 200 }));

    const job = store.createJob({
      uid: "u1",
      title: "行业早报",
      routineId: "r1",
      outputDir,
    });
    const run = store.beginRun("u1", job.jobId, RUN_DATE);
    const finished = await runner.run({ uid: "u1", job, runDate: RUN_DATE, runId: run.runId });

    const expected = join(outputDir, job.jobId, `${RUN_DATE}.md`);
    expect(finished.outputPath).toBe(expected);
    const content = readFileSync(expected, "utf8");
    expect(content).toContain("# 行业早报");
    expect(content).toContain(RUN_DATE);
    expect(content).toContain("今日成稿：三条要点已整理。");
  });
});

describe("确认接口", () => {
  it("pending_review 确认后转 ok；非待确认状态不可重复确认", async () => {
    const db = testDb();
    seedUser(db);
    const outputDir = await mkdtemp(join(tmpdir(), "op-job-out-"));
    const { store, runner } = makeRunner(db, async () => new Response("<rss/>", { status: 200 }));

    const job = store.createJob({ uid: "u1", title: "行业早报", routineId: "r1", outputDir });
    const run = store.beginRun("u1", job.jobId, RUN_DATE);
    const finished = await runner.run({ uid: "u1", job, runDate: RUN_DATE, runId: run.runId });
    expect(finished.status).toBe("pending_review");

    const confirmed = store.confirmRun("u1", finished.runId);
    expect(confirmed?.status).toBe("ok");

    // 已 ok 再确认 → 抛错
    expect(() => store.confirmRun("u1", finished.runId)).toThrow("只有待确认的产出可确认");
  });
});
