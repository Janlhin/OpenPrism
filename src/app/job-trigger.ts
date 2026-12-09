// 到点触发判定与门闩（design scheduled-agent.md §1/§7）：tick 末尾调用一次，
// 挑出「今天该跑且还没跑」的 job，串行交给执行体。
// 边界：不判窗口、不算下一次 due（那是 rtc 的事）；不 import rtc 内核，只复用其时区解析口径。
// 双保险：DB 层 UNIQUE(job_id, run_date) + 进程内门闩（同 rtc planDay 那套同日同指纹跳过）。

import type { DatabaseSync } from "node:sqlite";
import { loadRoutines } from "./rtc/plan";
import { readUserTz } from "./auth";
import { resolveZone, dateKey, type ResolvedZone } from "./rtc/tz";
import { JobStore, type JobRecord } from "./job-store";

export interface JobTriggerDeps {
  db: DatabaseSync;
  now(): number;
  randomUUID(): string;
  uids(): string[];
}

/** 执行体回调：由后续片（抓取/解析/模型/落地）装配；本片只保证门闩与 run 行落地 */
export type JobExecutor = (ctx: { uid: string; job: JobRecord; runDate: string; runId: string }) => Promise<void>;

/** 纯判定：今天该跑的 job——enabled=1、挂了 routine（纯手动 job 不在此列）、且今天还没有 run 行 */
export function selectDueJobs(db: DatabaseSync, uid: string, runDate: string): JobRecord[] {
  const rows = db
    .prepare(
      `SELECT j.* FROM jobs j
        WHERE j.uid = ? AND j.enabled = 1 AND j.routine_id IS NOT NULL
          AND NOT EXISTS (
            SELECT 1 FROM job_runs r WHERE r.job_id = j.job_id AND r.run_date = ?
          )
        ORDER BY j.created_ts, j.job_id`,
    )
    .all(uid, runDate) as unknown as Record<string, unknown>[];
  return rows.map((row) => ({
    jobId: String(row.job_id),
    uid: String(row.uid),
    title: String(row.title ?? ""),
    enabled: row.enabled === 1,
    routineId: row.routine_id === null ? null : String(row.routine_id),
    promptTemplate: String(row.prompt_template ?? ""),
    toolAllowlist: parseAllowlist(row.tool_allowlist),
    outputDir: String(row.output_dir ?? ""),
    requireReview: row.require_review === 1,
    createdTs: Number(row.created_ts),
    updatedTs: Number(row.updated_ts),
  }));
}

/** 宽容解析工具白名单 JSON 列：坏 JSON / 非数组按空数组处理 */
function parseAllowlist(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((v): v is string => typeof v === "string");
  if (typeof value === "string" && value.trim()) {
    try {
      const parsed: unknown = JSON.parse(value);
      if (Array.isArray(parsed)) return parsed.filter((v): v is string => typeof v === "string");
    } catch {
      // 坏 JSON 按空数组处理
    }
  }
  return [];
}

export interface JobTriggerRunResult {
  /** 本轮真正起了 run 的 job 数 */
  triggered: number;
  /** 被门闩或既有 run 行跳过的 job 数 */
  skipped: number;
}

export class JobTrigger {
  private readonly store: JobStore;
  /**
   * 进程内门闩（D2 同款做法）：key = uid:runDate，value = 本进程今天已起过 run 的 jobId 集合。
   * 同日同 job 第二轮 tick 直接跳过；跨日自然换 key。进程重启后首轮重跑一次（DB 唯一约束兜底，不增行）。
   */
  private readonly latch = new Map<string, Set<string>>();

  constructor(private readonly deps: JobTriggerDeps) {
    this.store = new JobStore(deps);
  }

  /** 解析某用户时区：routine 级 IANA 名优先，用户档案固定偏移作回退（与 rtc engine 同口径） */
  private resolveZone(uid: string): ResolvedZone {
    const routines = loadRoutines(this.deps.db, uid);
    const timezone = routines.map((r) => r.timezone).find((t): t is string => Boolean(t)) ?? null;
    const tzOffsetMinutes = readUserTz(this.deps.db, uid) ?? null;
    return resolveZone({ timezone, tzOffsetMinutes }, this.deps.now());
  }

  /**
   * 一轮触发：遍历用户，按各自时区算 runDate，挑 due job 串行执行。
   * 不并发（§9 首版不做并发调度）；executor 缺省只起 run 行，后续片补真实干活逻辑。
   */
  async runOnce(executor?: JobExecutor): Promise<JobTriggerRunResult> {
    const now = this.deps.now();
    let triggered = 0;
    let skipped = 0;

    for (const uid of this.deps.uids()) {
      const zone = this.resolveZone(uid);
      const runDate = dateKey(zone, now);
      const due = selectDueJobs(this.deps.db, uid, runDate);

      const latchKey = `${uid}:${runDate}`;
      let latched = this.latch.get(latchKey);

      for (const job of due) {
        // 进程内门闩：本进程今天已起过 → 跳过
        if (latched?.has(job.jobId)) {
          skipped += 1;
          continue;
        }
        // DB 唯一约束兜底：今天已有 run 行（含进程重启后首轮）→ 跳过，不增行
        const existing = this.store.findRun(uid, job.jobId, runDate);
        if (existing) {
          latched ??= new Set();
          latched.add(job.jobId);
          skipped += 1;
          continue;
        }

        const run = this.store.beginRun(uid, job.jobId, runDate);
        latched ??= new Set();
        latched.add(job.jobId);
        triggered += 1;

        if (executor) {
          // 串行排队：一个 job 跑完再下一个，不在本层并发
          await executor({ uid, job, runDate, runId: run.runId });
        }
      }

      if (latched) this.latch.set(latchKey, latched);
    }

    return { triggered, skipped };
  }
}
