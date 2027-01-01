// #61 今天页快速记录与作废的错误提示契约（纯逻辑，node 环境可跑）。
import { describe, expect, it } from "vitest";
import { quickFlowInput, readableError } from "./today-actions";

describe("readableError", () => {
  it("提取 Error.message，非 Error 拒绝值也可读", () => {
    expect(readableError(new Error("HTTP 400"))).toBe("HTTP 400");
    expect(readableError("网络已断开")).toBe("网络已断开");
  });
});

describe("quickFlowInput", () => {
  const base = { category: "餐饮", note: "", value: "", unit: "" };

  it("分类为空时返回提示且不给 payload", () => {
    const r = quickFlowInput({ ...base, category: "  " });
    expect(r.error).toBe("分类必填（如：餐饮 / 运动 / 心情）");
    expect(r.payload).toBeUndefined();
  });

  it("数值非法时返回提示且不给 payload", () => {
    const r = quickFlowInput({ ...base, value: "abc" });
    expect(r.error).toBe("数值需为有效数字");
    expect(r.payload).toBeUndefined();
  });

  it("仅填分类时只传 category，空白首尾空格被裁掉", () => {
    expect(quickFlowInput({ ...base, category: " 餐饮 " }).payload).toEqual({ category: "餐饮" });
  });

  it("备注/数值/单位齐全时构造完整请求体（0 与负数按数值保留）", () => {
    expect(quickFlowInput({ category: "餐饮", note: " 午餐 ", value: " 0 ", unit: " ¥ " }).payload).toEqual({
      category: "餐饮",
      note: "午餐",
      value: 0,
      unit: "¥",
    });
    expect(quickFlowInput({ ...base, value: "-12.5" }).payload).toEqual({ category: "餐饮", value: -12.5 });
  });
});
