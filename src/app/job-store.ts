// 定时任务执行器（design scheduled-agent.md §3）：jobs / job_sources / job_runs 三表的存取层。
// 与 rtc 解耦：本文件不判窗口、不算 due，只做行级读写；触发判定与门闩在 job-trigger.ts。
// 既有口径照抄 tasks.ts / agents.ts：node:sqlite 同步 API，校验在 store 层守门。

import type { DatabaseSync } from "node:sqlite";

/** 运行终态/进行中状态（§3.3）；running 行 finished_ts 为 NULL */
export type JobRunStatus = "running" | "ok" | "partial" | "failed" | "pending_review";
/** 源类型：rss / html / auto（auto 按 Content-Type 与正文嗅探） */
export type JobSourceKind = "rss" | "html" | "auto";

export interface JobRecord {
  jobId: string;
  uid: string;
  title: string;
  enabled: boolean;
  routineId: string | null;
  promptTemplate: string;
  toolAllowlist: string[];
  outputDir: string;
  requireReview: boolean;
  createdTs: number;
  updatedTs: number;
}

export interface JobSourceRecord {
  sourceId: string;
  jobId: string;
  url: string;
  kind: JobSourceKind;
  enabled: boolean;
  createdTs: number;
}

export interface JobRunRecord {
  runId: string;
  jobId: string;
  runDate: string;
  startedTs: number;
  finishedTs: number | null;
  status: JobRunStatus;
  errorCode: string | null;
  outputPath: string | null;
  model: string | null;
  toolCalls: number;
  tokens: number;
}

export interface JobStoreDeps {
  db: DatabaseSync;
  now(): number;
  randomUUID(): string;
}

/**
 * 由 job_id + run_date 派生稳定 run_id：同日重跑覆盖同一行，run_id 不变（§3.3）。
 * 派生口径写死在本文件，测试与后续片都从这里取，不另造一套生成规则。
 */
export function deriveRunId(jobId: string, runDate: string): string {
  return `${jobId}@${runDate}`;
}

const SOURCE_KINDS: readonly JobSourceKind[] = ["rss", "html", "auto"];

/** 宽容解析工具白名单 JSON 列：坏 JSON / 非数组一律按空数组处理，缺列不炸 */
function parseAllowlist(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((v): v is string => typeof v === "string");
  if (typeof value === "string" && value.trim()) {
    try {
      const parsed: unknown = JSON.parse(value);
      if (Array.isArray(parsed)) return parsed.filter((v): v is string => typeof v === "string");
    } catch {
      // 坏 JSON 按空数组处理，不阻断读写
    }
  }
  return [];
}

interface JobRow {
  job_id: string;
  uid: string;
  title: string;
  enabled: number;
  routine_id: string | null;
  prompt_template: string;
  tool_allowlist: string;
  output_dir: string;
  require_review: number;
  created_ts: number;
  updated_ts: number;
}

function toJob(row: JobRow): JobRecord {
  return {
    jobId: row.job_id,
    uid: row.uid,
    title: row.title,
    enabled: row.enabled === 1,
    routineId: row.routine_id,
    promptTemplate: row.prompt_template,
    toolAllowlist: parseAllowlist(row.tool_allowlist),
    outputDir: row.output_dir,
    requireReview: row.require_review === 1,
    createdTs: row.created_ts,
    updatedTs: row.updated_ts,
  };
}

interface SourceRow {
  source_id: string;
  job_id: string;
  url: string;
  kind: JobSourceKind;
  enabled: number;
  created_ts: number;
}

function toSource(row: SourceRow): JobSourceRecord {
  return {
    sourceId: row.source_id,
    jobId: row.job_id,
    url: row.url,
    kind: row.kind,
    enabled: row.enabled === 1,
    createdTs: row.created_ts,
  };
}

interface RunRow {
  run_id: string;
  job_id: string;
  run_date: string;
  started_ts: number;
  finished_ts: number | null;
  status: JobRunStatus;
  error_code: string | null;
  output_path: string | null;
  model: string | null;
  tool_calls: number;
  tokens: number;
}

function toRun(row: RunRow): JobRunRecord {
  return {
    runId: row.run_id,
    jobId: row.job_id,
    runDate: row.run_date,
    startedTs: row.started_ts,
    finishedTs: row.finished_ts,
    status: row.status,
    errorCode: row.error_code,
    outputPath: row.output_path,
    model: row.model,
    toolCalls: row.tool_calls,
    tokens: row.tokens,
  };
}

export interface JobCreateInput {
  uid: string;
  title: string;
  routineId?: string | null;
  promptTemplate?: string;
  toolAllowlist?: string[];
  outputDir: string;
  requireReview?: boolean;
}

export class JobStore {
  constructor(private readonly deps: JobStoreDeps) {}

  /** 建一条 job；默认 enabled=0、require_review=1（§3.1 缺省口径）。校验失败直接抛错 */
  createJob(input: JobCreateInput): JobRecord {
    const title = String(input.title ?? "").trim();
    const outputDir = String(input.outputDir ?? "").trim();
    if (!title) throw new Error("任务名不能为空");
    if (!outputDir) throw new Error("产出目录不能为空");
    const allowlist = Array.isArray(input.toolAllowlist) ? input.toolAllowlist : [];
    const now = this.deps.now();
    const jobId = this.deps.randomUUID();
    this.deps.db
      .prepare(
        `INSERT INTO jobs (
          job_id, uid, title, enabled, routine_id, prompt_template, tool_allowlist, output_dir,
          require_review, created_ts, updated_ts
        ) VALUES (?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        jobId,
        input.uid,
        title,
        input.routineId ?? null,
        input.promptTemplate ?? "",
        JSON.stringify(allowlist),
        outputDir,
        input.requireReview === false ? 0 : 1,
        now,
        now,
      );
    return this.getJob(input.uid, jobId)!;
  }

  getJob(uid: string, jobId: string): JobRecord | undefined {
    const row = this.deps.db.prepare("SELECT * FROM jobs WHERE uid = ? AND job_id = ?").get(uid, jobId) as
      JobRow | undefined;
    return row ? toJob(row) : undefined;
  }

  /** 按 job_id 直查（CLI 本地数据用，不经 uid 隔离；HTTP 路由仍走带 uid 的 getJob） */
  findJobById(jobId: string): JobRecord | undefined {
    const row = this.deps.db.prepare("SELECT * FROM jobs WHERE job_id = ?").get(jobId) as JobRow | undefined;
    return row ? toJob(row) : undefined;
  }

  listJobs(uid: string): JobRecord[] {
    const rows = this.deps.db
      .prepare("SELECT * FROM jobs WHERE uid = ? ORDER BY created_ts, job_id")
      .all(uid) as unknown as JobRow[];
    return rows.map(toJob);
  }

  /** 开关任务：enabled 落 0/1；不存在或不属于该用户则静默返回（不报错） */
  setEnabled(uid: string, jobId: string, enabled: boolean): void {
    this.deps.db
      .prepare("UPDATE jobs SET enabled = ?, updated_ts = ? WHERE uid = ? AND job_id = ?")
      .run(enabled ? 1 : 0, this.deps.now(), uid, jobId);
  }

  addSource(
    uid: string,
    jobId: string,
    input: { url: string; kind?: JobSourceKind; enabled?: boolean },
  ): JobSourceRecord {
    const job = this.getJob(uid, jobId);
    if (!job) throw new Error("任务不存在");
    const url = String(input.url ?? "").trim();
    if (!url) throw new Error("源地址不能为空");
    const kind = input.kind ?? "auto";
    if (!(SOURCE_KINDS as readonly string[]).includes(kind))
      throw new Error(`源类型只支持 ${SOURCE_KINDS.join(" | ")}`);
    const sourceId = this.deps.randomUUID();
    this.deps.db
      .prepare(
        `INSERT INTO job_sources (source_id, job_id, url, kind, enabled, created_ts)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(sourceId, jobId, url, kind, input.enabled === false ? 0 : 1, this.deps.now());
    return this.listSources(uid, jobId).find((s) => s.sourceId === sourceId)!;
  }

  listSources(uid: string, jobId: string): JobSourceRecord[] {
    const rows = this.deps.db
      .prepare(
        `SELECT s.* FROM job_sources s JOIN jobs j ON j.job_id = s.job_id
          WHERE j.uid = ? AND s.job_id = ? ORDER BY s.created_ts, s.source_id`,
      )
      .all(uid, jobId) as unknown as SourceRow[];
    return rows.map(toSource);
  }

  /** 查某日的 run 行；无行返回 undefined（按 uid 经 jobs 表隔离） */
  findRun(uid: string, jobId: string, runDate: string): JobRunRecord | undefined {
    const row = this.deps.db
      .prepare(
        `SELECT r.* FROM job_runs r JOIN jobs j ON j.job_id = r.job_id
          WHERE j.uid = ? AND r.job_id = ? AND r.run_date = ?`,
      )
      .get(uid, jobId, runDate) as RunRow | undefined;
    return row ? toRun(row) : undefined;
  }

  /**
   * 幂等起一行 run：今天已有行就原样返回（run_id 不变），没有才插一条 running 行。
   * 同日重跑覆盖同一行，不追加新行（§3.3 UNIQUE(job_id, run_date)）。
   */
  beginRun(uid: string, jobId: string, runDate: string): JobRunRecord {
    const existing = this.findRun(uid, jobId, runDate);
    if (existing) return existing;
    const job = this.getJob(uid, jobId);
    if (!job) throw new Error("任务不存在");
    const runId = deriveRunId(jobId, runDate);
    this.deps.db
      .prepare(
        `INSERT INTO job_runs (
          run_id, job_id, run_date, started_ts, finished_ts, status, error_code,
          output_path, model, tool_calls, tokens
        ) VALUES (?, ?, ?, ?, NULL, 'running', NULL, NULL, NULL, 0, 0)`,
      )
      .run(runId, jobId, runDate, this.deps.now());
    return this.findRun(uid, jobId, runDate)!;
  }

  /** 某 job 累计 run 行数（测试与对账用） */
  countRuns(uid: string, jobId: string): number {
    const row = this.deps.db
      .prepare(
        `SELECT COUNT(*) AS n FROM job_runs r JOIN jobs j ON j.job_id = r.job_id
          WHERE j.uid = ? AND r.job_id = ?`,
      )
      .get(uid, jobId) as { n: number };
    return row.n;
  }

  /** 查某条 run（按 runId，经 jobs 表隔离用户） */
  getRun(uid: string, runId: string): JobRunRecord | undefined {
    const row = this.deps.db
      .prepare(
        `SELECT r.* FROM job_runs r JOIN jobs j ON j.job_id = r.job_id
          WHERE j.uid = ? AND r.run_id = ?`,
      )
      .get(uid, runId) as unknown as RunRow | undefined;
    return row ? toRun(row) : undefined;
  }

  listRuns(uid: string, jobId: string): JobRunRecord[] {
    const rows = this.deps.db
      .prepare(
        `SELECT r.* FROM job_runs r JOIN jobs j ON j.job_id = r.job_id
          WHERE j.uid = ? AND r.job_id = ? ORDER BY r.run_date DESC`,
      )
      .all(uid, jobId) as unknown as RunRow[];
    return rows.map(toRun);
  }

  /** 收尾一条 run：落终态/错误码/产出路径/模型/工具次数/令牌；running 行原地更新 */
  finishRun(
    uid: string,
    jobId: string,
    runDate: string,
    patch: {
      status: JobRunStatus;
      errorCode?: string | null;
      outputPath?: string | null;
      model?: string | null;
      toolCalls: number;
      tokens: number;
    },
  ): JobRunRecord {
    const existing = this.findRun(uid, jobId, runDate);
    if (!existing) throw new Error("run 不存在");
    this.deps.db
      .prepare(
        `UPDATE job_runs SET finished_ts = ?, status = ?, error_code = ?, output_path = ?, model = ?,
               tool_calls = ?, tokens = ? WHERE run_id = ?`,
      )
      .run(
        this.deps.now(),
        patch.status,
        patch.errorCode ?? null,
        patch.outputPath ?? null,
        patch.model ?? null,
        patch.toolCalls,
        patch.tokens,
        existing.runId,
      );
    return this.findRun(uid, jobId, runDate)!;
  }

  /** 确认待确认产出：pending_review → ok；非待确认状态抛错（不可重复确认） */
  confirmRun(uid: string, runId: string): JobRunRecord | undefined {
    const existing = this.getRun(uid, runId);
    if (!existing) return undefined;
    if (existing.status !== "pending_review") throw new Error("只有待确认的产出可确认");
    this.deps.db
      .prepare("UPDATE job_runs SET status = 'ok', finished_ts = ? WHERE run_id = ?")
      .run(this.deps.now(), runId);
    return this.getRun(uid, runId)!;
  }
}
