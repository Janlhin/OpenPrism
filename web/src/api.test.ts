// #270 导出端点的前端 URL 拼接契约（不依赖 DOM/浏览器全局，node 环境可跑）。
import { describe, expect, it } from "vitest";
import { api2 } from "./api";

describe("api2 导出端点 URL 契约", () => {
  it("exportDataUrl 拼接 json/md 两种格式", () => {
    expect(api2.exportDataUrl("json")).toBe("/api/export/data.json");
    expect(api2.exportDataUrl("md")).toBe("/api/export/data.md");
  });

  it("exportMemoryUrl 指向长期记忆导出附件", () => {
    expect(api2.exportMemoryUrl()).toBe("/api/memory/export");
  });
});
