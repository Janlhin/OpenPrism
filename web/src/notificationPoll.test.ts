// 确定性验证页面不可见时暂停轮询、恢复可见立即补一次（#324）
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startUnreadPoll } from "./notificationPoll";

type Visibility = "visible" | "hidden";

function stubDocument(initial: Visibility) {
  const listeners = new Set<() => void>();
  const doc = {
    visibilityState: initial,
    addEventListener: (_type: string, fn: () => void) => listeners.add(fn),
    removeEventListener: (_type: string, fn: () => void) => listeners.delete(fn),
  };
  vi.stubGlobal("document", doc);
  return {
    listeners,
    setVisibility(next: Visibility) {
      doc.visibilityState = next;
      for (const fn of listeners) fn();
    },
  };
}

describe("startUnreadPoll 可见性感知轮询", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("可见时立即拉取并每 15 秒轮询，隐藏 5 分钟零请求，恢复可见立即补一次", () => {
    const doc = stubDocument("visible");
    const poll = vi.fn();
    const stop = startUnreadPoll(poll, 15000);
    expect(poll).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(45000);
    expect(poll).toHaveBeenCalledTimes(4);
    doc.setVisibility("hidden");
    vi.advanceTimersByTime(5 * 60 * 1000);
    expect(poll).toHaveBeenCalledTimes(4);
    doc.setVisibility("visible");
    expect(poll).toHaveBeenCalledTimes(5);
    vi.advanceTimersByTime(15000);
    expect(poll).toHaveBeenCalledTimes(6);
    stop();
    expect(doc.listeners.size).toBe(0);
    vi.advanceTimersByTime(60000);
    expect(poll).toHaveBeenCalledTimes(6);
  });

  it("初始隐藏时不发起请求，恢复可见立即补一次", () => {
    const doc = stubDocument("hidden");
    const poll = vi.fn();
    const stop = startUnreadPoll(poll, 15000);
    vi.advanceTimersByTime(5 * 60 * 1000);
    expect(poll).not.toHaveBeenCalled();
    doc.setVisibility("visible");
    expect(poll).toHaveBeenCalledTimes(1);
    stop();
  });
});
