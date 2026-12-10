// 定时简报 HTTP 路由冒烟：真 node:http + /api/auth/register 拿 cookie。
// 覆盖：GET /api/jobs 列表；POST /api/jobs/:id/enable 开关；POST /api/jobs/:id/run 手动跑一次（注入桩执行体，零网络）。

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Server } from "node:http";
import { nodeEnv } from "../src/app/env";
import { SessionStore } from "../src/app/auth";
import { createAppServer, type ServerDeps } from "../src/app/server";
import { JobStore, type JobRunRecord } from "../src/app/job-store";
import { testDb } from "./helpers-db";

const db = testDb();
const masterKey = Buffer.alloc(32, 7);
const now = 1_700_000_000_000;

let sessions: SessionStore;
let store: JobStore;
let server: Server;
let base: string;
let cookie: string;
let jobId: string;
let uid: string;

const fakeRun: JobRunRecord = {
  runId: "job-seed@today",
  jobId: "",
  runDate: "2026-12-09",
  startedTs: now,
  finishedTs: now,
  status: "ok",
  errorCode: null,
  outputPath: "/tmp/briefs.md",
  model: "mock",
  toolCalls: 0,
  tokens: 0,
};

beforeAll(async () => {
  sessions = new SessionStore(db, () => now);
  store = new JobStore({ db, now: () => now, randomUUID: () => "job-seed" });
  // 桩执行体：路由只负责查到任务、起 run、转交执行；真实会话在 job-runner 单测覆盖
  const stubRunner = { run: async () => fakeRun };
  const deps = {
    env: nodeEnv,
    db,
    masterKey,
    users: new Map(),
    usersByUid: new Map(),
    sessions,
    ledgerFor: async () => undefined,
    tasks: { ensureBuiltins: async () => 0 },
    notifications: { push: async () => undefined },
    jobs: store,
    jobRunner: stubRunner,
  } as unknown as ServerDeps;
  server = createAppServer(deps);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

  const reg = await fetch(`${base}/api/auth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: "dora", password: "hunter2" }),
  });
  expect(reg.status).toBe(200);
  uid = (await reg.json()).uid as string;
  cookie = reg.headers.get("set-cookie")!.split(";")[0]!;
  const job = store.createJob({ uid, title: "行业早报", outputDir: "briefs" });
  jobId = job.jobId;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe("GET /api/jobs", () => {
  it("登录后 200，返回当前用户的任务列表", async () => {
    const res = await fetch(`${base}/api/jobs`, { headers: { cookie } });
    expect(res.status).toBe(200);
    const list = (await res.json()) as { jobId: string; title: string; enabled: boolean }[];
    expect(list).toHaveLength(1);
    expect(list[0]!.jobId).toBe(jobId);
    expect(list[0]!.title).toBe("行业早报");
  });
});

describe("POST /api/jobs/:id/enable", () => {
  it("切换 enabled 并回写当前行；不存在任务 404", async () => {
    const on = await fetch(`${base}/api/jobs/${jobId}/enable`, {
      method: "POST",
      headers: { "Content-Type": "application/json", cookie },
      body: JSON.stringify({ enabled: true }),
    });
    expect(on.status).toBe(200);
    expect((await on.json()).enabled).toBe(true);

    const off = await fetch(`${base}/api/jobs/${jobId}/enable`, {
      method: "POST",
      headers: { "Content-Type": "application/json", cookie },
      body: JSON.stringify({ enabled: false }),
    });
    expect(off.status).toBe(200);
    expect((await off.json()).enabled).toBe(false);

    const missing = await fetch(`${base}/api/jobs/no-such/enable`, {
      method: "POST",
      headers: { "Content-Type": "application/json", cookie },
      body: JSON.stringify({ enabled: true }),
    });
    expect(missing.status).toBe(404);
  });
});

describe("POST /api/jobs/:id/run", () => {
  it("手动跑一次：起当日 run 行并转交执行体，返回收尾记录", async () => {
    const res = await fetch(`${base}/api/jobs/${jobId}/run`, {
      method: "POST",
      headers: { cookie },
    });
    expect(res.status).toBe(200);
    const run = (await res.json()) as { status: string; outputPath: string | null };
    expect(run.status).toBe("ok");
    expect(run.outputPath).toBe("/tmp/briefs.md");

    // 当日已有 run 行（幂等键落库）
    const row = db.prepare("SELECT COUNT(*) AS n FROM job_runs WHERE job_id = ?").get(jobId) as {
      n: number;
    };
    expect(row.n).toBe(1);
  });
});

describe("POST /api/jobs/:id/runs/:runId/confirm", () => {
  const REVIEW_DATE = "2026-12-09";
  let runId: string;

  beforeAll(() => {
    const run = store.beginRun(uid, jobId, REVIEW_DATE);
    runId = run.runId;
    store.finishRun(uid, jobId, REVIEW_DATE, {
      status: "pending_review",
      outputPath: "/tmp/briefs.md",
      model: "mock",
      toolCalls: 0,
      tokens: 0,
    });
  });

  it("待确认 run 确认后转 ok、确认标记落库；重复确认被拒（非幂等口径：已 ok 再确认回非 200）", async () => {
    const first = await fetch(`${base}/api/jobs/${jobId}/runs/${runId}/confirm`, {
      method: "POST",
      headers: { cookie },
    });
    expect(first.status).toBe(200);
    const body = (await first.json()) as { status: string };
    expect(body.status).toBe("ok");

    // 确认标记读回落库：库里该行已是 ok
    const row = db.prepare("SELECT status FROM job_runs WHERE run_id = ?").get(runId) as {
      status: string;
    };
    expect(row.status).toBe("ok");

    // 重复确认：非幂等，路由拒收（非 200），库里状态不被二次改写
    const second = await fetch(`${base}/api/jobs/${jobId}/runs/${runId}/confirm`, {
      method: "POST",
      headers: { cookie },
    });
    expect(second.status).not.toBe(200);
    const rowAfter = db.prepare("SELECT status FROM job_runs WHERE run_id = ?").get(runId) as {
      status: string;
    };
    expect(rowAfter.status).toBe("ok");
  });

  it("run 不存在：404", async () => {
    const res = await fetch(`${base}/api/jobs/${jobId}/runs/no-such-run/confirm`, {
      method: "POST",
      headers: { cookie },
    });
    expect(res.status).toBe(404);
  });
});
