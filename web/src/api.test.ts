// #270 导出端点的前端 URL 拼接契约（不依赖 DOM/浏览器全局，node 环境可跑）。
import { describe, expect, it, vi } from "vitest";
import { api2, notifyUnauthorized, setUnauthorizedHandler } from "./api";

describe("api2 导出端点 URL 契约", () => {
  it("exportDataUrl 拼接 json/md 两种格式", () => {
    expect(api2.exportDataUrl("json")).toBe("/api/export/data.json");
    expect(api2.exportDataUrl("md")).toBe("/api/export/data.md");
  });

  it("exportMemoryUrl 指向长期记忆导出附件", () => {
    expect(api2.exportMemoryUrl()).toBe("/api/memory/export");
  });
});

describe("#53 401 会话失效广播", () => {
  it("业务 API 401 触发回调，登录/注册凭据错误与其他状态码不触发", () => {
    const handler = vi.fn();
    setUnauthorizedHandler(handler);
    try {
      notifyUnauthorized(new Response(null, { status: 401 }), "/api/today");
      notifyUnauthorized(new Response(null, { status: 401 }), "/api/auth/me");
      notifyUnauthorized(new Response(null, { status: 401 }), "/api/auth/login");
      notifyUnauthorized(new Response(null, { status: 401 }), "/api/auth/register");
      notifyUnauthorized(new Response(null, { status: 403 }), "/api/today");
      expect(handler).toHaveBeenCalledTimes(2);
    } finally {
      setUnauthorizedHandler(null);
    }
  });
});
