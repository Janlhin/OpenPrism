// #270 导出端点的前端 URL 拼接契约（不依赖 DOM/浏览器全局，node 环境可跑）。
// #325 请求超时与取消：注入 AbortSignal / 假时钟，零真实等待、零网络。
import { afterEach, describe, expect, it, vi } from "vitest";
import { api, api2, DEFAULT_TIMEOUT_MS, isRequestAborted, LONG_TIMEOUT_MS, request } from "./api";

/** 确定性挂起替身：直到 fetch 收到的 signal abort 才拒绝，模拟网关不响应 */
function stubHangingFetch(): { signalOf: () => AbortSignal | null | undefined } {
  let received: AbortSignal | null | undefined;
  vi.stubGlobal(
    "fetch",
    vi.fn((_path: string, init: RequestInit) => {
      received = init.signal;
      return new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
      });
    }),
  );
  return { signalOf: () => received };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("api2 导出端点 URL 契约", () => {
  it("exportDataUrl 拼接 json/md 两种格式", () => {
    expect(api2.exportDataUrl("json")).toBe("/api/export/data.json");
    expect(api2.exportDataUrl("md")).toBe("/api/export/data.md");
  });

  it("exportMemoryUrl 指向长期记忆导出附件", () => {
    expect(api2.exportMemoryUrl()).toBe("/api/memory/export");
  });
});

describe("request 统一超时与 AbortSignal", () => {
  it("默认超时 20s 后给可重试 TimeoutError，并中止底层 fetch", async () => {
    vi.useFakeTimers();
    const { signalOf } = stubHangingFetch();
    const pending = request("/api/today");
    const settled = expect(pending).rejects.toMatchObject({ name: "TimeoutError", message: "请求超时，请重试" });
    await vi.advanceTimersByTimeAsync(DEFAULT_TIMEOUT_MS - 1);
    expect(signalOf()?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await settled;
    expect(signalOf()?.aborted).toBe(true);
  });

  it("透传外部 AbortSignal：取消后请求拒为 AbortError，不误报超时", async () => {
    const { signalOf } = stubHangingFetch();
    const controller = new AbortController();
    const pending = api.today({ signal: controller.signal });
    controller.abort();
    const err = await pending.then(
      () => null,
      (e: unknown) => e,
    );
    expect(isRequestAborted(err)).toBe(true);
    expect((err as Error).name).toBe("AbortError");
    expect(signalOf()?.aborted).toBe(true);
  });

  it("模型测试单独放宽到 60s，默认阈值内不中断", async () => {
    vi.useFakeTimers();
    const { signalOf } = stubHangingFetch();
    const pending = api.testModel("m1");
    const settled = expect(pending).rejects.toMatchObject({ name: "TimeoutError" });
    await vi.advanceTimersByTimeAsync(DEFAULT_TIMEOUT_MS);
    expect(signalOf()?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(60_000 - DEFAULT_TIMEOUT_MS);
    await settled;
    expect(signalOf()?.aborted).toBe(true);
  });

  it("multipart 上传走 request：不带 JSON Content-Type 且放宽到长请求超时", async () => {
    vi.useFakeTimers();
    let headers: HeadersInit | undefined;
    vi.stubGlobal(
      "fetch",
      vi.fn((_path: string, init: RequestInit) => {
        headers = init.headers;
        return new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
        });
      }),
    );
    const pending = api2.installSkillZip(new File(["x"], "a.zip"));
    const settled = expect(pending).rejects.toMatchObject({ name: "TimeoutError" });
    expect(headers).toEqual({});
    await vi.advanceTimersByTimeAsync(LONG_TIMEOUT_MS);
    await settled;
  });
});
