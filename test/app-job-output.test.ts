// 定时任务执行器 · 第 4 片：产出落地 + pending_review + 站内通知 + 确认接口。
// 覆盖验收：require_review=1 的产出停在待确认、通知带路径；成稿落到 <output_dir>/<job_id>/<YYYY-MM-DD>.md；
// 确认后 pending_review → ok；零条目归 failed 且不写产出、清掉同日半截残留；有源失败但仍有条目照写 partial。

import { describe, expect, it } from "vitest";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { existsSync, readFileSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { testDb } from "./helpers-db";
import { createMockLlmAdapter } from "../src/harness/index";
import type { PlatformEnv } from "../src/harness/env";
import type { LlmAdapter } from "../src/harness/llm/adapter";
import { JobStore } from "../src/app/job-store";
import { JobRunner, type JobRunnerDeps } from "../src/app/job-runner";
import { NotificationStore } from "../src/app/notify";
import type { FetchLike } from "../src/app/job-fetch";

const REF_TS = Date.UTC(2026, 11, 9, 2, 0);
const RUN_DATE = "2026-12-09";

const RSS_BODY = `<rss version="2.0"><channel><title>科技早报</title>
<item><title>条目甲</title><link>https://example.com/a</link><pubDate>Mon, 09 Dec 2026 01:00:00 +0800</pubDate></item>
<item><title>条目乙</title><link>https://example.com/b</link><pubDate>Mon, 09 Dec 2026 02:00:00 +0800</pubDate></item>
</channel></rss>`;

const EMPTY_RSS = `<rss version="2.0"><channel><title>空站</title></channel></rss>`;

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

function freshMockAdapter(): { adapter: LlmAdapter; model: string } {
  return {
    adapter: createMockLlmAdapter([{ kind: "text", text: "今日成稿：三条要点已整理。" }]).adapter,
    model: "mock-model",
  };
}

function makeRunner(
  db: DatabaseSync,
  fetch: FetchLike,
  adapterResult: { adapter: LlmAdapter; model: string } | null | undefined = undefined,
) {
  const store = new JobStore({ db, now: () => REF_TS, randomUUID: () => "job-uuid" });
  const notifications = new NotificationStore({ db, now: () => REF_TS });
  // 不传 adapterResult 时每次新建 mock，避免队列被跨用例消费；传 null 表示未配模型
  const resolved = adapterResult === undefined ? freshMockAdapter() : adapterResult;
  const deps: JobRunnerDeps = {
    db,
    now: () => REF_TS,
    randomUUID: () => "run-uuid",
    env,
    adapterFor: async () => resolved,
    fetch,
    notifications,
  };
  const runner = new JobRunner(deps);
  return { store, notifications, runner, deps };
}

describe("J-E require_review=1 产出停待确认", () => {
  it("要人确认的产出停 pending_review：通知带「待确认」与产出路径", async () => {
    const db = testDb();
    seedUser(db);
    const outputDir = await mkdtemp(join(tmpdir(), "op-job-out-"));
    let fetchCalls = 0;
    const fakeFetch: FetchLike = async () => {
      fetchCalls += 1;
      return new Response(RSS_BODY, { status: 200 });
    };
    const { store, notifications, runner } = makeRunner(db, fakeFetch);

    const job = store.createJob({
      uid: "u1",
      title: "行业早报",
      routineId: "r1",
      outputDir,
      requireReview: true,
    });
    store.addSource("u1", job.jobId, { url: "https://good.example.com/feed" });
    const run = store.beginRun("u1", job.jobId, RUN_DATE);

    const finished = await runner.run({ uid: "u1", job, runDate: RUN_DATE, runId: run.runId });

    expect(fetchCalls).toBe(1); // 只抓配置内的订阅源；本执行器不接 IM 通道，不外发消息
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
    const { store, runner } = makeRunner(db, async () => new Response(RSS_BODY, { status: 200 }));

    const job = store.createJob({
      uid: "u1",
      title: "自动简报",
      routineId: "r1",
      outputDir,
      requireReview: false,
    });
    store.addSource("u1", job.jobId, { url: "https://good.example.com/feed" });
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
    const { store, runner } = makeRunner(db, async () => new Response(RSS_BODY, { status: 200 }));

    const job = store.createJob({
      uid: "u1",
      title: "行业早报",
      routineId: "r1",
      outputDir,
    });
    store.addSource("u1", job.jobId, { url: "https://good.example.com/feed" });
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

describe("零条目归 failed", () => {
  it("源全部解析不出条目：failed/no_items，不写产出，同日半截残留文件被清掉、不发通知", async () => {
    const db = testDb();
    seedUser(db);
    const outputDir = await mkdtemp(join(tmpdir(), "op-job-out-"));
    const { store, notifications, runner } = makeRunner(db, async () => new Response(EMPTY_RSS, { status: 200 }));

    const job = store.createJob({ uid: "u1", title: "空站简报", routineId: "r1", outputDir });
    store.addSource("u1", job.jobId, { url: "https://empty.example.com/feed" });

    // 先放一份同日半截残留文件：本轮 failed 时必须清掉
    const expected = join(outputDir, job.jobId, `${RUN_DATE}.md`);
    await mkdir(dirname(expected), { recursive: true });
    await writeFile(expected, "半截草稿，不应保留");

    const run = store.beginRun("u1", job.jobId, RUN_DATE);
    const finished = await runner.run({ uid: "u1", job, runDate: RUN_DATE, runId: run.runId });

    expect(finished.status).toBe("failed");
    expect(finished.errorCode).toBe("no_items");
    expect(finished.outputPath).toBeNull();
    expect(existsSync(expected)).toBe(false);
    expect(await notifications.list("u1")).toHaveLength(0);

    await rm(outputDir, { recursive: true, force: true });
  });

  it("有源失败但仍有条目：partial，产出照常落盘", async () => {
    const db = testDb();
    seedUser(db);
    const outputDir = await mkdtemp(join(tmpdir(), "op-job-out-"));
    const { store, runner } = makeRunner(db, async (url) =>
      url === "https://bad.example.com/feed"
        ? new Response("boom", { status: 500 })
        : new Response(RSS_BODY, { status: 200 }),
    );

    const job = store.createJob({
      uid: "u1",
      title: "混合简报",
      routineId: "r1",
      outputDir,
      requireReview: false,
    });
    store.addSource("u1", job.jobId, { url: "https://good.example.com/feed" });
    // 第二条源直接落库：夹具的随机 UUID 是固定值，走 addSource 会撞主键
    db.prepare(
      "INSERT INTO job_sources (source_id, job_id, url, kind, enabled, created_ts) VALUES (?, ?, ?, 'auto', 1, ?)",
    ).run("src-bad", job.jobId, "https://bad.example.com/feed", REF_TS);
    const run = store.beginRun("u1", job.jobId, RUN_DATE);
    const finished = await runner.run({ uid: "u1", job, runDate: RUN_DATE, runId: run.runId });

    expect(finished.status).toBe("partial");
    expect(finished.outputPath).toBeTruthy();
    expect(existsSync(finished.outputPath!)).toBe(true);
  });
});

describe("失败归因优先级", () => {
  it("零条目 + 未配模型：归 no_items，不被 model_failed 掩盖", async () => {
    const db = testDb();
    seedUser(db);
    const outputDir = await mkdtemp(join(tmpdir(), "op-job-out-"));
    const { store, runner } = makeRunner(db, async () => new Response(EMPTY_RSS, { status: 200 }), null);

    const job = store.createJob({ uid: "u1", title: "空站简报", routineId: "r1", outputDir });
    store.addSource("u1", job.jobId, { url: "https://empty.example.com/feed" });
    const run = store.beginRun("u1", job.jobId, RUN_DATE);
    const finished = await runner.run({ uid: "u1", job, runDate: RUN_DATE, runId: run.runId });

    expect(finished.status).toBe("failed");
    expect(finished.errorCode).toBe("no_items");
    expect(finished.outputPath).toBeNull();
    await rm(outputDir, { recursive: true, force: true });
  });

  it("有条目但未配模型：归 model_failed", async () => {
    const db = testDb();
    seedUser(db);
    const outputDir = await mkdtemp(join(tmpdir(), "op-job-out-"));
    const { store, runner } = makeRunner(db, async () => new Response(RSS_BODY, { status: 200 }), null);

    const job = store.createJob({ uid: "u1", title: "有条目早报", routineId: "r1", outputDir });
    store.addSource("u1", job.jobId, { url: "https://good.example.com/feed" });
    const run = store.beginRun("u1", job.jobId, RUN_DATE);
    const finished = await runner.run({ uid: "u1", job, runDate: RUN_DATE, runId: run.runId });

    expect(finished.status).toBe("failed");
    expect(finished.errorCode).toBe("model_failed");
    expect(finished.outputPath).toBeNull();
    await rm(outputDir, { recursive: true, force: true });
  });
});

describe("依赖面：无 IM/外发通道", () => {
  it("deps 键集合不含信使/webhook；通知只挂本地 NotificationStore", () => {
    const db = testDb();
    seedUser(db);
    const { deps } = makeRunner(db, async () => new Response(RSS_BODY, { status: 200 }));

    const keys = Object.keys(deps);
    for (const channel of ["imSender", "webhook", "notifySender", "pushExternal", "externalNotify"]) {
      expect(keys).not.toContain(channel);
    }
    expect(deps.notifications).toBeInstanceOf(NotificationStore);
    // 出站口只有源订阅 fetch；模型走注入 adapter，没有独立外发信使
    expect(typeof deps.fetch).toBe("function");
    expect(typeof deps.adapterFor).toBe("function");
  });
});

describe("确认接口", () => {
  it("pending_review 确认后转 ok；非待确认状态不可重复确认", async () => {
    const db = testDb();
    seedUser(db);
    const outputDir = await mkdtemp(join(tmpdir(), "op-job-out-"));
    const { store, runner } = makeRunner(db, async () => new Response(RSS_BODY, { status: 200 }));

    const job = store.createJob({ uid: "u1", title: "行业早报", routineId: "r1", outputDir });
    store.addSource("u1", job.jobId, { url: "https://good.example.com/feed" });
    const run = store.beginRun("u1", job.jobId, RUN_DATE);
    const finished = await runner.run({ uid: "u1", job, runDate: RUN_DATE, runId: run.runId });
    expect(finished.status).toBe("pending_review");

    const confirmed = store.confirmRun("u1", finished.runId);
    expect(confirmed?.status).toBe("ok");

    // 已 ok 再确认 → 抛错
    expect(() => store.confirmRun("u1", finished.runId)).toThrow("只有待确认的产出可确认");
  });
});
