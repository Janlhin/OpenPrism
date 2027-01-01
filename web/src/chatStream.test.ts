// #322 流式增量按帧合并的确定性验证：调度器由测试手动驱动，不依赖真实时钟。
import { describe, expect, it } from "vitest";
import { createStreamBatch } from "./chatStream";

function fakeFrameClock() {
  let nextHandle = 1;
  const queued = new Map<number, () => void>();
  return {
    schedule: (cb: () => void) => {
      const handle = nextHandle++;
      queued.set(handle, cb);
      return handle;
    },
    cancel: (handle: number) => queued.delete(handle),
    runFrame: () => {
      const callbacks = [...queued.values()];
      queued.clear();
      for (const cb of callbacks) cb();
    },
    pending: () => queued.size,
  };
}

describe("流式增量按帧合并", () => {
  it("1000 个 token 每 10 个合并一帧，顺序与内容无丢失", () => {
    const clock = fakeFrameClock();
    const flushes: string[] = [];
    const batch = createStreamBatch((draft) => flushes.push(draft?.text ?? ""), clock.schedule, clock.cancel);
    const expected: string[] = [];
    for (let i = 0; i < 1000; i++) {
      const token = `t${i} `;
      expected.push(token);
      batch.append("text", token);
      if ((i + 1) % 10 === 0) clock.runFrame();
    }
    expect(flushes).toHaveLength(100);
    expect(flushes.join("")).toBe(expected.join(""));
  });

  it("同帧内 reasoning 与 text 增量合并交付且互不覆盖", () => {
    const clock = fakeFrameClock();
    const flushes: ({ reasoning: string; text: string } | null)[] = [];
    const batch = createStreamBatch((draft) => flushes.push(draft), clock.schedule, clock.cancel);
    batch.append("reasoning", "先想");
    batch.append("text", "再答");
    batch.append("reasoning", "一想");
    batch.append("text", "二答");
    expect(clock.pending()).toBe(1);
    clock.runFrame();
    expect(flushes).toEqual([{ reasoning: "先想一想", text: "再答二答" }]);
    expect(clock.pending()).toBe(0);
  });

  it("reset 清空未到帧缓冲并交付 null；dispose 只撤销调度不交付", () => {
    const clock = fakeFrameClock();
    const flushes: (string | null)[] = [];
    const batch = createStreamBatch((draft) => flushes.push(draft?.text ?? null), clock.schedule, clock.cancel);
    batch.append("text", "pending");
    batch.reset();
    expect(clock.pending()).toBe(0);
    clock.runFrame();
    expect(flushes).toEqual([null]);

    batch.append("text", "dropped");
    batch.dispose();
    expect(clock.pending()).toBe(0);
    clock.runFrame();
    expect(flushes).toEqual([null]);
  });
});
