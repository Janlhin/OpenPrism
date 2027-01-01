// #88 分类管理写操作的 busy 防重入与错误就地展示（不依赖 DOM，node 环境可跑）。
import { describe, expect, it, vi } from "vitest";
import { withCategoryBusy } from "./Panels";

function deferred<T = void>() {
  let resolve!: (v: T) => void;
  let reject!: (e: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("withCategoryBusy 分类管理写操作", () => {
  it("在途时直接跳过，不重复触发写请求", async () => {
    const run = vi.fn(async () => undefined);
    const setBusy = vi.fn();
    const onError = vi.fn();
    await withCategoryBusy(true, setBusy, run, onError);
    expect(run).not.toHaveBeenCalled();
    expect(setBusy).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  });

  it("写操作失败时把错误原因交给就地提示，并释放 busy", async () => {
    const setBusy = vi.fn();
    const onError = vi.fn();
    await withCategoryBusy(
      false,
      setBusy,
      async () => {
        throw new Error("目标分类非法");
      },
      onError,
    );
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith("目标分类非法");
    expect(setBusy.mock.calls).toEqual([[true], [false]]);
  });

  it("刷新失败时不执行选择切换，错误就地展示并释放 busy", async () => {
    const reload = deferred();
    const setBusy = vi.fn();
    const onError = vi.fn();
    let committed = false;
    const pending = withCategoryBusy(
      false,
      setBusy,
      async () => {
        await reload.promise;
        committed = true;
      },
      onError,
    );
    expect(setBusy.mock.calls).toEqual([[true]]);
    reload.reject(new Error("目录刷新失败"));
    await pending;
    expect(committed).toBe(false);
    expect(onError).toHaveBeenCalledWith("目录刷新失败");
    expect(setBusy.mock.calls).toEqual([[true], [false]]);
  });

  it("写操作与刷新都成功时不报错且释放 busy", async () => {
    const setBusy = vi.fn();
    const onError = vi.fn();
    const run = vi.fn(async () => undefined);
    await withCategoryBusy(false, setBusy, run, onError);
    expect(run).toHaveBeenCalledTimes(1);
    expect(onError).not.toHaveBeenCalled();
    expect(setBusy.mock.calls).toEqual([[true], [false]]);
  });
});
