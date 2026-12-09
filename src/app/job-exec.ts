// 执行会话（design scheduled-agent.md §4/§5）：走既有模型接入配置，工具按 tool_allowlist 注册，
// 次数受上限。白名单外的工具不进注册表；超限即中止，记 failed/tool_limit；模型失败记 model_failed。
// 不引第三方依赖：模型调用走注入的 LlmAdapter，工具派发复用 harness 既有管线。

import type { LlmAdapter, LlmResponse } from "../harness/llm/adapter";
import type { AssistantMessage, Message, TextBlock, ToolCallBlock } from "../harness/types";
import type { PlatformEnv } from "../harness/env";
import { ToolRegistry, type ToolDefinition } from "../harness/tools/registry";
import { runToolCalls } from "../harness/tools/pipeline";
import { fetchUrl, type FetchBudget, type FetchLike } from "./job-fetch";
import { extractFeed, type FeedItem } from "./job-parse";
import { resolveJobOutputPath } from "./job-paths";

/** §5 三个 job 工具名（白名单取值范围；白名单外一律不注册） */
export const JOB_TOOL_NAMES = ["fetch_url", "extract_feed", "write_file"] as const;
export type JobToolName = (typeof JOB_TOOL_NAMES)[number];

export interface JobToolDeps {
  env: PlatformEnv;
  /** 该 job 的产出目录（write_file 只许落在其内） */
  outputDir: string;
  /** 注入 fetch（测试假实现；缺省全局 fetch） */
  fetch?: FetchLike;
  /** 抓取次数预算（与工具派发计数分开记账） */
  fetchBudget: FetchBudget;
  /** write_file 写盘面（片 4 接真实 fs；测试可注假实现） */
  writeFile?: (absPath: string, content: string) => Promise<{ bytes: number }>;
}

/** 组装该 job 可注册的工具：只收白名单内的 §5 工具；白名单外的不注册 */
export function buildJobTools(deps: JobToolDeps, allowlist: readonly string[]): ToolDefinition[] {
  const fetchTool: ToolDefinition = {
    name: "fetch_url",
    description: "抓取一个 http/https 订阅源正文；限超时、限响应体大小、限单次 run 次数，禁止访问本机与私网段。",
    parameters: {
      type: "object",
      required: ["url"],
      properties: { url: { type: "string", description: "要抓取的源地址（http/https）" } },
    },
    output: {
      schema: {
        type: "object",
        required: ["status", "body"],
        properties: { status: { type: "integer" }, body: { type: "string" } },
      },
      render: (_args, value) => {
        const v = value as { status: number; body: string };
        return [{ type: "text", text: `抓取完成 HTTP ${v.status}（正文 ${v.body.length} 字）` }];
      },
    },
    async execute(args) {
      const input = (args ?? {}) as { url?: string };
      if (typeof input.url !== "string" || input.url.trim() === "") throw new Error("url 必填");
      const res = await fetchUrl(input.url.trim(), { fetch: deps.fetch, budget: deps.fetchBudget });
      return { status: res.status, contentType: res.contentType, body: res.body };
    },
    isConcurrencySafe: () => true,
  };

  const extractTool: ToolDefinition = {
    name: "extract_feed",
    description: "把抓到的正文解析成条目（标题/链接/时间）；纯解析，不发起网络请求。",
    parameters: {
      type: "object",
      required: ["body"],
      properties: {
        body: { type: "string", description: "fetch_url 拿到的正文" },
        contentType: { type: "string", description: "响应 Content-Type（可选，按正文标记嗅探）" },
      },
    },
    output: {
      schema: { type: "object", required: ["items"], properties: { items: { type: "array" } } },
      render: (_args, value) => {
        const v = value as { items: FeedItem[] };
        return [{ type: "text", text: `解析出 ${v.items.length} 条条目` }];
      },
    },
    async execute(args) {
      const input = (args ?? {}) as { body?: string; contentType?: string };
      if (typeof input.body !== "string") throw new Error("body 必填");
      const parsed = extractFeed(input.body, input.contentType ?? "");
      return { kind: parsed.kind, items: parsed.items, warnings: parsed.warnings };
    },
    isConcurrencySafe: () => true,
  };

  const writeTool: ToolDefinition = {
    name: "write_file",
    description: "把成稿写进该 job 的产出目录；只接受目录内相对路径，绝对路径与上跳越界直接拒。",
    parameters: {
      type: "object",
      required: ["relPath", "content"],
      properties: {
        relPath: { type: "string", description: "产出目录内相对路径，如 2026-12-09.md" },
        content: { type: "string", description: "要写入的 Markdown 成稿" },
      },
    },
    output: {
      schema: {
        type: "object",
        required: ["absPath", "bytes"],
        properties: { absPath: { type: "string" }, bytes: { type: "integer" } },
      },
      render: (_args, value) => {
        const v = value as { absPath: string; bytes: number };
        return [{ type: "text", text: `已写入 ${v.absPath}（${v.bytes} 字节）` }];
      },
    },
    async execute(args) {
      const input = (args ?? {}) as { relPath?: string; content?: string };
      if (typeof input.relPath !== "string" || input.relPath.trim() === "") throw new Error("relPath 必填");
      if (typeof input.content !== "string") throw new Error("content 必填");
      const absPath = resolveJobOutputPath(deps.outputDir, input.relPath);
      if (!deps.writeFile) throw new Error("写盘面未注入");
      const { bytes } = await deps.writeFile(absPath, input.content);
      return { absPath, bytes };
    },
    isConcurrencySafe: () => false,
  };

  const all = new Map<string, ToolDefinition>([
    ["fetch_url", fetchTool],
    ["extract_feed", extractTool],
    ["write_file", writeTool],
  ]);
  return JOB_TOOL_NAMES.filter((name) => allowlist.includes(name)).map((name) => all.get(name)!);
}

export interface JobSessionDeps {
  adapter: LlmAdapter;
  model: string;
  env: PlatformEnv;
  /** 已按白名单筛好的工具 */
  tools: ToolDefinition[];
  /** 单次 run 工具调用上限（默认 20） */
  maxToolCalls?: number;
  /** 模型请求轮次上限（防工具死循环） */
  maxSteps?: number;
  systemPrompt: string;
}

export interface JobExecResult {
  finalText: string;
  toolCalls: number;
  tokens: number;
  status: "ok" | "failed";
  errorCode: "model_failed" | "tool_limit" | null;
}

/** 拼用户 prompt：模板 + 日期 + 条目摘要（缺源说明由片 4 产出层补） */
export function buildJobUserPrompt(args: { title: string; runDate: string; items: FeedItem[] }): string {
  const lines = [
    `任务：${args.title}`,
    `日期：${args.runDate}`,
    "",
    "今日抓到的条目：",
    ...args.items.map(
      (item, index) => `${index + 1}. ${item.title} — ${item.link}${item.date ? `（${item.date}）` : ""}`,
    ),
  ];
  return lines.join("\n");
}

function textOf(message: AssistantMessage): string {
  return message.content
    .filter((b): b is TextBlock => b.type === "text")
    .map((b) => b.text)
    .join("\n");
}

/**
 * 跑一次 job 会话：模型请求 → 派发工具 → 回灌 tool_result，直到无工具调用或触顶。
 * 触顶（工具次数/轮次）→ failed/tool_limit；模型抛错或空响应 → failed/model_failed。
 */
export async function runJobSession(deps: JobSessionDeps, seedMessages: Message[]): Promise<JobExecResult> {
  const registry = new ToolRegistry();
  for (const tool of deps.tools) registry.register(tool);

  const maxToolCalls = deps.maxToolCalls ?? 20;
  const maxSteps = deps.maxSteps ?? 8;
  const messages: Message[] = [...seedMessages];
  let toolCalls = 0;
  let tokens = 0;
  const abort = new AbortController();

  for (let step = 0; step < maxSteps; step += 1) {
    let response: LlmResponse;
    try {
      response = await deps.adapter.complete(
        {
          provider: "job",
          model: deps.model,
          system: deps.systemPrompt,
          messages,
          tools: registry.publicSchemas(),
        },
        { signal: abort.signal },
      );
    } catch {
      // 超时 / 429 / 传输失败 / 空响应统一归 model_failed（§6）
      return { finalText: "", toolCalls, tokens, status: "failed", errorCode: "model_failed" };
    }

    const usage = response.usage;
    if (usage) tokens += (usage.input ?? 0) + (usage.output ?? 0);
    messages.push(response.message);

    const calls = response.message.content.filter((b): b is ToolCallBlock => b.type === "tool_call");
    const finalText = textOf(response.message);

    if (calls.length === 0) {
      // 空响应（既无文本也无工具调用）按模型失败记
      if (finalText.trim() === "") {
        return { finalText: "", toolCalls, tokens, status: "failed", errorCode: "model_failed" };
      }
      return { finalText, toolCalls, tokens, status: "ok", errorCode: null };
    }

    // 次数上限：已达上限就不再派发后续工具，中止记 tool_limit（§10 J-D）
    if (toolCalls >= maxToolCalls) {
      return { finalText, toolCalls, tokens, status: "failed", errorCode: "tool_limit" };
    }

    const run = await runToolCalls(calls, { registry, env: deps.env, signal: abort.signal });
    toolCalls += calls.length;

    for (const outcome of run.outcomes) {
      messages.push({
        role: "tool_result",
        callId: outcome.id,
        isError: outcome.isError,
        content: outcome.content,
        ...(outcome.code !== undefined ? { code: outcome.code } : {}),
      });
    }
  }

  return { finalText: "", toolCalls, tokens, status: "failed", errorCode: "tool_limit" };
}
