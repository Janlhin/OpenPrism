// 定时任务执行器 · 第 3 片：执行会话 + 工具白名单 + 次数上限。
// 覆盖验收：J-D tool_calls 达上限后继续请求 → 中止记 failed/tool_limit，不再执行后续工具。
// 另守：白名单外工具不注册；模型失败归 model_failed。

import { describe, expect, it } from "vitest";
import type { PlatformEnv } from "../src/harness/index";
import { createMockLlmAdapter, llmFailure } from "../src/harness/index";
import type { Message } from "../src/harness/types";
import { buildJobTools, runJobSession } from "../src/app/job-exec";
import { createFetchBudget, type FetchLike } from "../src/app/job-fetch";

const env = {
  fetch: async () => {
    throw new Error("no fetch");
  },
  now: () => 0,
  randomUUID: () => "test-uuid",
} as PlatformEnv;

function fakeFetchWithCounter(): { fetch: FetchLike; count: () => number } {
  let count = 0;
  return {
    fetch: async () => {
      count += 1;
      return new Response("<rss><channel></channel></rss>", { status: 200 });
    },
    count: () => count,
  };
}

const userMessage: Message[] = [{ role: "user", content: [{ type: "text", text: "出今日早报" }] }];

describe("J-D 工具次数超限即中止", () => {
  it("达上限后模型再请求工具：记 failed/tool_limit，后续工具不再执行", async () => {
    const net = fakeFetchWithCounter();
    const tools = buildJobTools({ env, outputDir: "briefs", fetch: net.fetch, fetchBudget: createFetchBudget(20) }, [
      "fetch_url",
    ]);
    const { adapter } = createMockLlmAdapter([
      { kind: "tool-calls", calls: [{ name: "fetch_url", arguments: { url: "https://a.example.com/feed" } }] },
      { kind: "tool-calls", calls: [{ name: "fetch_url", arguments: { url: "https://b.example.com/feed" } }] },
      { kind: "tool-calls", calls: [{ name: "fetch_url", arguments: { url: "https://c.example.com/feed" } }] },
    ]);

    const result = await runJobSession(
      { adapter, model: "m", env, tools, maxToolCalls: 2, systemPrompt: "定时任务助手" },
      [...userMessage],
    );

    expect(result.status).toBe("failed");
    expect(result.errorCode).toBe("tool_limit");
    expect(result.toolCalls).toBe(2);
    // 第三个工具请求被中止，未派发执行：抓取计数停在 2
    expect(net.count()).toBe(2);
  });
});

describe("工具白名单", () => {
  it("只注册白名单内的工具；未注册工具派发时回 TOOL_NOT_FOUND", async () => {
    const net = fakeFetchWithCounter();
    const tools = buildJobTools({ env, outputDir: "briefs", fetch: net.fetch, fetchBudget: createFetchBudget(20) }, [
      "fetch_url",
    ]);

    expect(tools.map((t) => t.name)).toEqual(["fetch_url"]);

    // 模型点名 write_file（不在白名单）：注册表查不到，管线回 TOOL_NOT_FOUND，会话不因崩溃
    const { adapter } = createMockLlmAdapter([
      { kind: "tool-calls", calls: [{ name: "write_file", arguments: { relPath: "x.md", content: "x" } }] },
      { kind: "text", text: "已完成" },
    ]);
    const result = await runJobSession(
      { adapter, model: "m", env, tools, maxToolCalls: 5, systemPrompt: "定时任务助手" },
      [...userMessage],
    );
    expect(result.status).toBe("ok");
    expect(result.toolCalls).toBe(1);
  });
});

describe("模型失败归类", () => {
  it("适配器抛错 → failed/model_failed，不记工具次数", async () => {
    const { adapter } = createMockLlmAdapter([{ kind: "failure", failure: llmFailure("SERVER", "provider down") }]);
    const tools = buildJobTools({ env, outputDir: "briefs", fetchBudget: createFetchBudget(20) }, ["fetch_url"]);

    const result = await runJobSession(
      { adapter, model: "m", env, tools, maxToolCalls: 5, systemPrompt: "定时任务助手" },
      [...userMessage],
    );

    expect(result.status).toBe("failed");
    expect(result.errorCode).toBe("model_failed");
    expect(result.toolCalls).toBe(0);
  });
});
