// 命令行入口。
// 用法：
//   openprism export adoc --out <目录>
//   openprism job run <任务ID>
// 库路径口径与 main.ts 一致：OP_DB 优先，否则取 OP_DATA（默认 ./data）下的 openprism.db；不另造一套打开逻辑。

import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { randomUUID } from "node:crypto";
import { openDb } from "./db";
import { appPaths } from "./store";
import { exportAdoc } from "./plan-export";
import { JobStore, type JobRunStatus } from "./job-store";
import { NotificationStore } from "./notify";
import { JobRunner } from "./job-runner";
import { loadOrCreateMasterKey, open, readModelConfig } from "./secretbox";
import { nodeEnv } from "./env";
import { createOpenAICompatAdapter } from "../harness/index";

interface CliArgs {
  out?: string;
}

/** 最小参数解析：支持 `--out <dir>` 与 `--out=<dir>` 两种写法。 */
function parseArgs(argv: string[]): CliArgs {
  const args: CliArgs = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--out") {
      args.out = argv[i + 1];
      i += 1;
    } else if (arg.startsWith("--out=")) {
      args.out = arg.slice("--out=".length);
    }
  }
  return args;
}

/** 本地时区今天的 YYYY-MM-DD（run_date 口径，不暴露时区给用户） */
function todayLocal(): string {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

/** 打开与 main.ts 同口径的本地库文件。 */
function openCliDb(): { db: ReturnType<typeof openDb>; dataRoot: string } {
  const dataRoot = resolve(process.env.OP_DATA ?? "./data");
  const dbFile = process.env.OP_DB ? resolve(process.env.OP_DB) : appPaths(dataRoot).dbFile;
  return { db: openDb(dbFile), dataRoot };
}

/** 子命令：导出计划为 AsciiDoc。 */
async function runExportAdoc(args: string[]): Promise<number> {
  const { out } = parseArgs(args);
  if (!out) {
    process.stderr.write("错误：缺少 --out 参数（导出目录）\n");
    return 1;
  }
  const outDir = resolve(out);
  if (!existsSync(outDir)) {
    process.stderr.write(`错误：导出目录不存在：${outDir}\n`);
    return 1;
  }

  const { db } = openCliDb();
  try {
    const result = exportAdoc({ db }, outDir);
    process.stdout.write(`导出完成：${result.files} 个文件 → ${outDir}\n`);
    return 0;
  } finally {
    db.close();
  }
}

/**
 * 终态 → 进程退出码：failed 归非零（1）；ok / partial / pending_review 归 0。
 * pending_review 是「成功产出、等人确认」，不算执行失败，不拖非零退出码。
 */
export function exitCodeForStatus(status: JobRunStatus): number {
  return status === "failed" ? 1 : 0;
}

/** 子命令：手动跑一次指定任务（不经 rtc 门闩，纯本地执行，不外发 IM）。 */
async function runJobRun(args: string[]): Promise<number> {
  const jobId = args[0];
  if (!jobId) {
    process.stderr.write("错误：缺少任务 ID（用法：openprism job run <任务ID>）\n");
    return 1;
  }

  const { db, dataRoot } = openCliDb();
  try {
    const masterKey = await loadOrCreateMasterKey(dataRoot, appPaths(dataRoot).secretKeyFile);
    const jobStore = new JobStore({ db, now: () => Date.now(), randomUUID });
    const job = jobStore.findJobById(jobId);
    if (!job) {
      process.stderr.write(`错误：任务不存在：${jobId}\n`);
      return 1;
    }

    const notifications = new NotificationStore({ db, now: () => Date.now() });
    const runner = new JobRunner({
      db,
      now: () => Date.now(),
      randomUUID,
      env: nodeEnv,
      // 读该任务所属用户的全局 BYOK 配置；未配置归 model_failed，不发起会话
      adapterFor: async (uid) => {
        const config = await readModelConfig(db, uid);
        if (!config) return null;
        const apiKey = config.keyEnc ? open(masterKey, config.keyEnc) : "";
        const adapter = createOpenAICompatAdapter(nodeEnv, { baseURL: config.baseURL, apiKey });
        return { adapter, model: config.model };
      },
      notifications,
    });

    const runDate = todayLocal();
    const run = jobStore.beginRun(job.uid, job.jobId, runDate);
    const finished = await runner.run({ uid: job.uid, job, runDate, runId: run.runId });
    const tail = [
      finished.errorCode ? `（${finished.errorCode}）` : "",
      finished.outputPath ? ` → ${finished.outputPath}` : "",
    ].join("");
    process.stdout.write(`任务「${job.title}」执行完成：${finished.status}${tail}\n`);
    return exitCodeForStatus(finished.status);
  } finally {
    db.close();
  }
}

async function run(): Promise<number> {
  const argv = process.argv.slice(2);
  const [cmd, sub] = argv;
  if (cmd === "export" && sub === "adoc") return runExportAdoc(argv.slice(2));
  if (cmd === "job" && sub === "run") return runJobRun(argv.slice(2));
  process.stderr.write("用法：\n  openprism export adoc --out <目录>\n  openprism job run <任务ID>\n");
  return 1;
}

// 仅作为入口直跑时才执行命令；被测试或其它模块 import 时不触发 process.exit。
const invokedDirectly = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (invokedDirectly) {
  run()
    .then((code) => process.exit(code))
    .catch((error: unknown) => {
      process.stderr.write(`执行失败：${error instanceof Error ? error.message : String(error)}\n`);
      process.exit(1);
    });
}
