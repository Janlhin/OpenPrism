// #270 导出端点的前端 URL 拼接契约（不依赖 DOM/浏览器全局，node 环境可跑）。
import { describe, expect, it } from "vitest";
import { api2, isRevConflict } from "./api";

describe("api2 导出端点 URL 契约", () => {
  it("exportDataUrl 拼接 json/md 两种格式", () => {
    expect(api2.exportDataUrl("json")).toBe("/api/export/data.json");
    expect(api2.exportDataUrl("md")).toBe("/api/export/data.md");
  });

  it("exportMemoryUrl 指向长期记忆导出附件", () => {
    expect(api2.exportMemoryUrl()).toBe("/api/memory/export");
  });
});

describe("409 E_REV_CONFLICT 识别", () => {
  it("仅 409 + E_REV_CONFLICT 判为版本冲突", () => {
    const conflict = Object.assign(new Error("版本冲突"), {
      status: 409,
      code: "E_REV_CONFLICT",
      rev: 2,
      expectedRev: 1,
    });
    expect(isRevConflict(conflict)).toBe(true);
    expect(isRevConflict(Object.assign(new Error("其他冲突"), { status: 409, code: "RUN_CONFLICT" }))).toBe(false);
    expect(isRevConflict(new Error("普通错误"))).toBe(false);
  });
});
