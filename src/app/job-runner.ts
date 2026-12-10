// 定时任务执行器编排器（design §4）：抓源 → 解析 → 模型会话 → 产出落地 → 站内通知 → 收尾记账。
// 与触发门闩解耦：本类只负责一条 job 一轮的完整执行；不判窗口、不算 due。
// 不外发 IM：通知只写本地 notifications 库；require_review=1 的产出停在 pending_review，等确认。

import type { DatabaseSync } from "node:sqlite";
import { mkdir, rm, writeFile as fsWriteFile } from "node:fs/promises";
import { Buffer } from "node:buffer";
import { dirname, join } from "node:path";
import type { LlmAdapter } from "../harness/llm/adapter";
import type { PlatformEnv } from "../harness/env";
import { JobStore, type JobRecord, type JobRunRecord, type JobRunStatus } from "./job-store";
import { fetchUrl, JobFetchError, createFetchBudget, type FetchLike } from "./job-fetch";
import { summarizeSources, extractFeed, type SourceOutcome } from "./job-parse";
import { buildJobTools, runJobSession, buildJobUserPrompt } from "./job-exec";
import { buildJobMarkdown, writeJobOutput } from "./job-output";
import { resolveJobOutputPath } from "./job-paths";
import type { NotificationStore } from "./notify";

/** job 会话系统提示：约束角色、工具边界与成稿口径 */
const JOB_SYSTEM_PROMPT = [
  "你是定时简报任务助手：按给定条目整理成一份 Markdown 成稿。",
  "只允许调用任务白名单内的工具；不要编造链接或条目。",
  "成稿用中文，结构清晰；条目事实来自抓到的源，缺源情况在开头说明。",
].join("\n");

export interface JobRunnerDeps {
  db: DatabaseSync;
  now(): number;
  randomUUID(): string;
  env: PlatformEnv;
  /** 读用户当前 BYOK 模型配置；未配置返回 null（归 model_failed） */
  adapterFor(uid: string): Promise<{ adapter: LlmAdapter; model: string } | null>;
  /** 注入 fetch（测试假实现；缺省全局 fetch） */
  fetch?: FetchLike;
  notifications: NotificationStore;
}

export interface JobRunContext {
  uid: string;
  job: JobRecord;
  runDate: string;
  runId: string;
}

export class JobRunner {
  private readonly store: JobStore;

  constructor(private readonly deps: JobRunnerDeps) {
    this.store = new JobStore(deps);
  }

  /** write_file 工具的写盘面（守卫已在工具层过一遍，这里只落盘） */
  private writeFile = async (absPath: string, content: string): Promise<{ bytes: number }> => {
    await mkdir(dirname(absPath), { recursive: true });
    await fsWriteFile(absPath, content, "utf8");
    return { bytes: Buffer.byteLength(content, "utf8") };
  };

  /** 跑一条 job 的完整一轮，返回收尾后的 run 记录 */
  async run(ctx: JobRunContext): Promise<JobRunRecord> {
    const { uid, job, runDate } = ctx;

    // 1. 逐源抓取 + 解析，收成 SourceOutcome；失败源记缺源说明
    const sources = this.store.listSources(uid, job.jobId);
    const outcomes: SourceOutcome[] = [];
    const failureNotes: string[] = [];
    for (const src of sources) {
      try {
        const res = await fetchUrl(src.url, { fetch: this.deps.fetch, budget: createFetchBudget(20) });
        const parsed = extractFeed(res.body, res.contentType);
        if (parsed.items.length === 0) {
          outcomes.push({ ok: false, errorCode: "parse_failed" });
          failureNotes.push(`${src.url} 解析无条目`);
        } else {
          outcomes.push({ ok: true, kind: parsed.kind, items: parsed.items });
        }
      } catch (error) {
        const code = error instanceof JobFetchError ? error.errorCode : "fetch_failed";
        outcomes.push({ ok: false, errorCode: code });
        failureNotes.push(`${src.url} 抓取失败`);
      }
    }
    const summary = summarizeSources(outcomes);

    // 2. 零条目：无素材可用（无源 / 全部源失败 / 解析全空）→ failed，不进模型会话、不写产出；
    // 同日若已有半截残留文件一并清掉，不留半成品。排在模型配置检查之前，避免「零条目 + 未配模型」
    // 被记成 model_failed 而掩盖真实归因。有源失败但仍有条目时走下面的 partial 路径，照写产出。
    if (summary.items.length === 0) {
      const stalePath = resolveJobOutputPath(job.outputDir, join(job.jobId, `${runDate}.md`));
      await rm(stalePath, { force: true });
      return this.store.finishRun(uid, job.jobId, runDate, {
        status: "failed",
        errorCode: "no_items",
        outputPath: null,
        model: null,
        toolCalls: 0,
        tokens: 0,
      });
    }

    // 3. 模型接入配置；未配置直接 failed/model_failed，不发起会话
    const model = await this.deps.adapterFor(uid);
    if (!model) {
      return this.store.finishRun(uid, job.jobId, runDate, {
        status: "failed",
        errorCode: "model_failed",
        outputPath: null,
        model: null,
        toolCalls: 0,
        tokens: 0,
      });
    }

    const fetchBudget = createFetchBudget(20);
    const tools = buildJobTools(
      {
        env: this.deps.env,
        outputDir: job.outputDir,
        fetch: this.deps.fetch,
        fetchBudget,
        writeFile: this.writeFile,
      },
      job.toolAllowlist,
    );
    const prompt = buildJobUserPrompt({ title: job.title, runDate, items: summary.items });
    const result = await runJobSession(
      {
        adapter: model.adapter,
        model: model.model,
        env: this.deps.env,
        tools,
        systemPrompt: JOB_SYSTEM_PROMPT,
        maxToolCalls: 20,
      },
      [{ role: "user", content: [{ type: "text", text: prompt }] }],
    );

    // 3. 会话失败：failed + 对应错误码，不写产出
    if (result.status === "failed") {
      return this.store.finishRun(uid, job.jobId, runDate, {
        status: "failed",
        errorCode: result.errorCode,
        outputPath: null,
        model: model.model,
        toolCalls: result.toolCalls,
        tokens: result.tokens,
      });
    }

    // 4. 落地成稿
    const markdown = buildJobMarkdown({
      title: job.title,
      runDate,
      items: summary.items,
      failureNotes,
      draft: result.finalText,
    });
    const out = await writeJobOutput({
      outputDir: job.outputDir,
      jobId: job.jobId,
      runDate,
      content: markdown,
    });

    // 5. 终态：要人确认的停 pending_review；否则会话成功归 ok/partial（failed 只留给会话失败）
    const finalStatus: JobRunStatus = job.requireReview
      ? "pending_review"
      : summary.status === "partial"
        ? "partial"
        : "ok";
    const run = this.store.finishRun(uid, job.jobId, runDate, {
      status: finalStatus,
      outputPath: out.absPath,
      model: model.model,
      toolCalls: result.toolCalls,
      tokens: result.tokens,
    });

    // 6. 站内通知（本地库，不外发 IM）；待确认文案带「待确认」与产出路径
    const reviewTag = job.requireReview ? "（待确认）" : "";
    await this.deps.notifications.push(uid, {
      kind: "job",
      taskId: job.jobId,
      text: `任务「${job.title}」${reviewTag}：产出已落盘 ${out.absPath}`,
    });

    return run;
  }
}
