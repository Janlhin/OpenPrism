// #376：Today 刷新策略的确定性请求次数契约（纯函数，node 环境可跑，不依赖 DOM/RTL）。
import { describe, expect, it } from "vitest";
import {
  AUX_REFRESH_MS,
  todayRefreshDomains,
  todayRefreshPaths,
  type TodayRefreshAction,
  type TodayRefreshDomain,
} from "./Today";

function countPaths(paths: string[]): Record<string, number> {
  return paths.reduce<Record<string, number>>((acc, path) => {
    acc[path] = (acc[path] ?? 0) + 1;
    return acc;
  }, {});
}

function fire(
  action: TodayRefreshAction,
  now: number,
  lastAuxAt: number,
): { domains: TodayRefreshDomain[]; paths: string[] } {
  const domains = todayRefreshDomains(action, now, lastAuxAt);
  return { domains, paths: todayRefreshPaths(domains) };
}

describe("Today 刷新策略（#376）", () => {
  it("首屏挂载仅 3 个请求（today + 未读简报 + 卡片）", () => {
    const { paths } = fire("mount", 0, 0);
    expect(paths).toEqual(["/api/today", "/api/notifications?unread=1", "/api/widgets"]);
    expect(countPaths(paths)).toEqual({
      "/api/today": 1,
      "/api/notifications?unread=1": 1,
      "/api/widgets": 1,
    });
  });

  it("打卡/编辑每次只新增 1 个 /api/today 请求", () => {
    for (let i = 0; i < 5; i++) {
      expect(fire("checkin", i * 1000, 0).paths).toEqual(["/api/today"]);
    }
  });

  it("惰性辅助数据按 60 秒节流，窗口内不重复拉取", () => {
    const t0 = 100000;
    expect(fire("lazy", t0, 0).paths).toEqual(["/api/memory/items?status=pending&limit=20", "/api/experiments"]);
    expect(fire("lazy", t0 + AUX_REFRESH_MS - 1, t0).paths).toEqual([]);
    expect(fire("lazy", t0 + AUX_REFRESH_MS, t0).paths).toEqual([
      "/api/memory/items?status=pending&limit=20",
      "/api/experiments",
    ]);
  });

  it("回到前台的辅助刷新同样受 60 秒节流，且不含 today", () => {
    const t0 = 100000;
    expect(fire("visible", t0 + 1000, t0).paths).toEqual([]);
    expect(fire("visible", t0 + AUX_REFRESH_MS, t0).paths).toEqual([
      "/api/notifications?unread=1",
      "/api/memory/items?status=pending&limit=20",
      "/api/experiments",
      "/api/widgets",
    ]);
  });

  it("卡片与整理箱操作只刷新各自受影响的数据", () => {
    expect(fire("widget", 0, 0).paths).toEqual(["/api/today", "/api/widgets"]);
    expect(fire("inbox", 0, 0).paths).toEqual(["/api/today", "/api/memory/items?status=pending&limit=20"]);
  });

  it("首屏 + 连续 3 次打卡 + 惰性加载的请求计数符合验收上限", () => {
    const t0 = 200000;
    const paths = [
      ...fire("mount", t0, 0).paths,
      ...fire("checkin", t0 + 1000, 0).paths,
      ...fire("checkin", t0 + 2000, 0).paths,
      ...fire("checkin", t0 + 3000, 0).paths,
      ...fire("lazy", t0 + 4000, 0).paths,
    ];
    expect(countPaths(paths)).toEqual({
      "/api/today": 4,
      "/api/notifications?unread=1": 1,
      "/api/widgets": 1,
      "/api/memory/items?status=pending&limit=20": 1,
      "/api/experiments": 1,
    });
  });
});
