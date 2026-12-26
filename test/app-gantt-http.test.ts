// 甘特图 HTTP 读口（2026-12-27）：真 node:http + /api/auth/register 拿 cookie。
// 覆盖：未登录 401；登录后窗口/列头/分组/未排期；tz 决定「今天」；weeks 与 offset 生效。

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Server } from "node:http";
import { nodeEnv } from "../src/app/env";
import { SessionStore } from "../src/app/auth";
import { createAppServer, type ServerDeps } from "../src/app/server";
import { Ledger } from "../src/app/ledger";
import { testDb } from "./helpers-db";

const db = testDb();
const masterKey = Buffer.alloc(32, 7);
const NOW = Date.UTC(2026, 11, 27, 4, 0, 0); // 2026-12-27 12:00 +08:00

let server: Server;
let baseUrl: string;
let cookie: string;

interface GanttBody {
  today: string;
  from: string;
  to: string;
  days: number;
  weeks: number;
  todayIndex: number | null;
  columns: { date: string; weekday: string; isToday: boolean; isMonthStart: boolean }[];
  groups: {
    id: string;
    name: string;
    rows: { planId: string; title: string; kind: string; left: number; width: number }[];
  }[];
  unscheduled: { planId: string; title: string }[];
  outsideCount: number;
}

function authJson(path: string, method: string, body?: unknown): Promise<Response> {
  return fetch(`${baseUrl}${path}`, {
    method,
    headers: { "Content-Type": "application/json", cookie },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

beforeAll(async () => {
  const sessions = new SessionStore(db, () => NOW);
  const base = {
    env: { ...nodeEnv, now: () => NOW },
    db,
    masterKey,
    users: new Map(),
    usersByUid: new Map(),
    sessions,
    ledgerFor: async (uid: string) => Ledger.open(db, uid),
    tasks: { ensureBuiltins: async () => 0 },
    notifications: { push: async () => undefined },
  } as unknown as ServerDeps;
  server = createAppServer(base);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

  const reg = await fetch(`${baseUrl}/api/auth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: "gantt", password: "hunter2" }),
  });
  expect(reg.status).toBe(200);
  cookie = reg.headers.get("set-cookie")!.split(";")[0]!;
  // 三时间校验按档案时区落 tz：测试用户补一个 IANA 时区
  db.prepare("UPDATE users SET timezone = 'Asia/Shanghai' WHERE username = 'gantt'").run();
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe("GET /api/plans/gantt", () => {
  it("未登录 → 401", async () => {
    const res = await fetch(`${baseUrl}/api/plans/gantt?tz=480`);
    expect(res.status).toBe(401);
  });

  it("登录后：按清单分组、里程碑/条形落位、无日期进未排期；weeks 与 offset 生效", async () => {
    const container = (await (await authJson("/api/plan-containers", "POST", { name: "项目A" })).json()) as {
      containerId: string;
    };

    const bar = (await (await authJson("/api/plans", "POST", { title: "跨周任务", scope: "day" })).json()) as {
      planId: string;
    };
    expect(
      (
        await authJson(`/api/plans/${bar.planId}/times`, "PUT", {
          start: { date: "2026-12-23" },
          due: { date: "2026-12-29" },
        })
      ).status,
    ).toBe(200);

    const milestone = (await (
      await authJson("/api/plans", "POST", {
        title: "里程碑",
        scope: "deadline",
        due: "2026-12-30",
        containerId: container.containerId,
      })
    ).json()) as { planId: string };

    const res = await authJson("/api/plans/gantt?tz=480", "GET");
    expect(res.status).toBe(200);
    const body = (await res.json()) as GanttBody;
    expect(body.today).toBe("2026-12-27");
    expect(body.from).toBe("2026-12-21");
    expect(body.to).toBe("2027-01-17");
    expect(body.days).toBe(28);
    expect(body.weeks).toBe(4);
    expect(body.todayIndex).toBe(6);
    expect(body.columns[6]).toMatchObject({ date: "2026-12-27", weekday: "日", isToday: true });
    expect(body.columns[11]).toMatchObject({ date: "2027-01-01", isMonthStart: true });

    expect(body.groups.map((g) => g.id)).toEqual([container.containerId, "__ungrouped"]);
    expect(body.groups[0]!.name).toBe("项目A");
    expect(body.groups[0]!.rows[0]).toMatchObject({
      planId: milestone.planId,
      title: "里程碑",
      kind: "milestone",
      left: 9,
      width: 1,
    });
    const loose = body.groups[1]!;
    const barRow = loose.rows.find((r) => r.planId === bar.planId)!;
    expect(barRow).toMatchObject({ kind: "bar", left: 2, width: 7 });
    expect(body.unscheduled).toEqual([]);

    // 2 周窗口 + 往后滑 14 天：今天不在窗口内
    const shifted = (await (await authJson("/api/plans/gantt?tz=480&weeks=2&offset=14", "GET")).json()) as GanttBody;
    expect(shifted.from).toBe("2027-01-04");
    expect(shifted.to).toBe("2027-01-17");
    expect(shifted.days).toBe(14);
    expect(shifted.todayIndex).toBeNull();
    expect(shifted.groups).toEqual([]);
    expect(shifted.outsideCount).toBe(2);
  });
});
