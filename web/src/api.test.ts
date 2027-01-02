// #270 导出端点的前端 URL 拼接契约 + #326 对话 SSE 退避重连（不依赖 DOM/浏览器全局，node 环境可跑）。
import { describe, expect, it } from "vitest";
import { api2, conversationStreamDelay, openConversationStream, type ConversationStreamState } from "./api";

describe("api2 导出端点 URL 契约", () => {
  it("exportDataUrl 拼接 json/md 两种格式", () => {
    expect(api2.exportDataUrl("json")).toBe("/api/export/data.json");
    expect(api2.exportDataUrl("md")).toBe("/api/export/data.md");
  });

  it("exportMemoryUrl 指向长期记忆导出附件", () => {
    expect(api2.exportMemoryUrl()).toBe("/api/memory/export");
  });
});

/** EventSource 注入替身：确定性驱动 open/close/error/message，不依赖真实网络与计时 */
class FakeEventSource {
  readyState = 0;
  onopen: ((event: Event) => unknown) | null = null;
  onmessage: ((message: MessageEvent<string>) => unknown) | null = null;
  onerror: ((event: Event) => unknown) | null = null;
  closed = false;
  close() {
    this.closed = true;
    this.readyState = 2;
  }
  open() {
    this.readyState = 1;
    this.onopen?.(new Event("open"));
  }
  fail(readyState: number) {
    this.readyState = readyState;
    this.onerror?.(new Event("error"));
  }
  emit(data: string) {
    this.onmessage?.(new MessageEvent("message", { data }));
  }
}

function createHarness() {
  const sources: FakeEventSource[] = [];
  const waits: { ms: number; resolve: () => void }[] = [];
  const states: ConversationStreamState[] = [];
  const events: unknown[] = [];
  const close = openConversationStream("cid-1", (event) => events.push(event), {
    onState: (state) => states.push(state),
    createSource: () => {
      const source = new FakeEventSource();
      sources.push(source);
      return source;
    },
    wait: (ms) => new Promise<void>((resolve) => waits.push({ ms, resolve })),
  });
  return {
    sources,
    waits,
    states,
    events,
    close,
    flushWait: () => {
      const next = waits.shift();
      expect(next).toBeDefined();
      next!.resolve();
    },
  };
}

describe("conversationStreamDelay 指数退避", () => {
  it("按 1/2/4/8/16 秒递增并封顶", () => {
    expect([1, 2, 3, 4, 5, 6].map(conversationStreamDelay)).toEqual([1000, 2000, 4000, 8000, 16000, 16000]);
  });
});

describe("openConversationStream 错误与退避重连", () => {
  it("可重连错误按退避重试，超限后关闭并暴露断线状态", async () => {
    const h = createHarness();
    expect(h.sources).toHaveLength(1);
    for (let i = 0; i < 5; i++) {
      h.sources[i]!.fail(0);
      expect(h.sources[i]!.closed).toBe(true);
      expect(h.waits).toHaveLength(1);
      h.flushWait();
      await Promise.resolve();
    }
    expect(h.sources).toHaveLength(6);
    h.sources[5]!.fail(0);
    expect(h.waits).toHaveLength(0);
    expect(h.states).toEqual([
      { kind: "reconnecting", attempt: 1, delayMs: 1000 },
      { kind: "reconnecting", attempt: 2, delayMs: 2000 },
      { kind: "reconnecting", attempt: 3, delayMs: 4000 },
      { kind: "reconnecting", attempt: 4, delayMs: 8000 },
      { kind: "reconnecting", attempt: 5, delayMs: 16000 },
      { kind: "disconnected" },
    ]);
    expect(h.sources.every((s) => s.closed)).toBe(true);
  });

  it("连接恢复后清零退避计数，并继续投递事件", async () => {
    const h = createHarness();
    h.sources[0]!.fail(0);
    h.flushWait();
    await Promise.resolve();
    h.sources[1]!.fail(0);
    h.flushWait();
    await Promise.resolve();
    expect(h.states).toEqual([
      { kind: "reconnecting", attempt: 1, delayMs: 1000 },
      { kind: "reconnecting", attempt: 2, delayMs: 2000 },
    ]);
    h.sources[2]!.open();
    expect(h.states[h.states.length - 1]).toEqual({ kind: "connected" });
    h.sources[2]!.emit(JSON.stringify({ type: "status", status: "idle" }));
    expect(h.events).toEqual([{ type: "status", status: "idle" }]);
    h.sources[2]!.fail(0);
    expect(h.states[h.states.length - 1]).toEqual({ kind: "reconnecting", attempt: 1, delayMs: 1000 });
  });

  it("不可重连错误（readyState=CLOSED）立即停止并暴露断线状态", () => {
    const h = createHarness();
    h.sources[0]!.fail(2);
    expect(h.sources[0]!.closed).toBe(true);
    expect(h.waits).toHaveLength(0);
    expect(h.states).toEqual([{ kind: "disconnected" }]);
  });

  it("调用关闭函数后不再重连", async () => {
    const h = createHarness();
    h.sources[0]!.fail(0);
    h.close();
    h.flushWait();
    await Promise.resolve();
    expect(h.sources).toHaveLength(1);
    expect(h.sources[0]!.closed).toBe(true);
  });
});
