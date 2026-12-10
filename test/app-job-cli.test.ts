// 定时任务执行器 · 第 5 片：CLI 手动触发 `openprism job run <任务ID>`。
// 走与服务端同一套 JobRunner/JobStore；不在这里接真实模型（未配置 BYOK 归 model_failed）。
// 退出码口径：run 终态 failed 归非零，ok / partial 归 0；任务不存在 / 缺参数仍非零。

import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { openDb } from "../src/app/db";
import { JobStore } from "../src/app/job-store";
import { exitCodeForStatus } from "../src/app/cli";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function seedUser(db: ReturnType<typeof openDb>): void {
  db.prepare(
    "INSERT INTO users (uid, username, salt, pwd_hash, created_ts, emoji, color, tz_offset_minutes, builtins_seeded) VALUES (?, 'u1', 's', 'h', ?, '🐱', '#123456', 480, 1)",
  ).run("u1", 1000);
}

describe("CLI：退出码口径（终态映射）", () => {
  it("failed 非零；ok / partial / pending_review 归 0", () => {
    expect(exitCodeForStatus("failed")).not.toBe(0);
    expect(exitCodeForStatus("ok")).toBe(0);
    expect(exitCodeForStatus("partial")).toBe(0);
    expect(exitCodeForStatus("pending_review")).toBe(0);
  });
});

describe("CLI：openprism job run", () => {
  let cliDir: string;
  let jobId: string;
  let dbFile: string;

  beforeAll(async () => {
    cliDir = await mkdtemp(join(tmpdir(), "op-cli-job-"));
    dbFile = join(cliDir, "openprism.db");
    const db = openDb(dbFile);
    seedUser(db);
    const store = new JobStore({ db, now: () => 1000, randomUUID: () => "job-cli-1" });
    const job = store.createJob({ uid: "u1", title: "手动早报", outputDir: join(cliDir, "briefs") });
    jobId = job.jobId;
    db.close();
  });

  afterAll(async () => {
    await rm(cliDir, { recursive: true, force: true });
  });

  const runCli = (args: string[]) =>
    spawnSync("pnpm", ["exec", "tsx", "src/app/cli.ts", ...args], {
      cwd: REPO_ROOT,
      env: { ...process.env, OP_DB: dbFile, OP_DATA: cliDir },
      stdio: "pipe",
      encoding: "utf8",
      windowsHide: true,
    });

  it("未配模型归 model_failed：终态 failed → 非零退出码，落一条当日 run 行", () => {
    const res = runCli(["job", "run", jobId]);
    expect(res.status, res.stderr ?? res.stdout).not.toBe(0);
    expect(res.stdout).toContain("执行完成");
    expect(res.stdout).toContain("手动早报");

    const db = openDb(dbFile);
    const row = db.prepare("SELECT status, error_code FROM job_runs WHERE job_id = ?").get(jobId) as {
      status: string;
      error_code: string | null;
    };
    db.close();
    expect(row).toBeDefined();
    expect(row.status).toBe("failed");
    expect(row.error_code).toBe("model_failed");
  });

  it("任务不存在：非零退出码 + 中文报错", () => {
    const res = runCli(["job", "run", "no-such-job"]);
    expect(res.status).not.toBe(0);
    expect(res.stderr).toContain("任务不存在");
  });

  it("缺任务 ID：非零退出码 + 中文报错", () => {
    const res = runCli(["job", "run"]);
    expect(res.status).not.toBe(0);
    expect(res.stderr).toContain("任务 ID");
  });
});
