// RTC HTTP 路由冒烟：真 node:http + /api/auth/register 拿 cookie。
// 覆盖：未登录 401；登录后 overview 200 且 mode 合法；simulate 200 且不写 rtc_windows；deps 未挂 rtc → 404。

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Server } from "node:http";
import { nodeEnv } from "../src/app/env";
import { SessionStore } from "../src/app/auth";
import { createAppServer, type ServerDeps } from "../src/app/server";
import { RtcEngine } from "../src/app/rtc/engine";
import { testDb } from "./helpers-db";

const db = testDb();
const masterKey = Buffer.alloc(32, 7);
const now = 1_700_000_000_000;

let sessions: SessionStore;
let uid = "rc";
let engine: RtcEngine;
let serverWith: Server;
let serverWithout: Server;
let baseWith: string;
let baseWithout: string;
let cookie: string;

function countWindows(uid: string): number {
  const row = db.prepare("SELECT COUNT(*) AS n FROM rtc_windows WHERE uid = ?").get(uid) as { n: number };
  return row.n;
}

beforeAll(async () => {
  sessions = new SessionStore(db, () => now);

  engine = new RtcEngine({
    db,
    now: () => now,
    randomUUID: () => "rtc-uuid",
    uids: () => [uid],
  });

  const base = {
    env: nodeEnv,
    db,
    masterKey,
    users: new Map(),
    usersByUid: new Map(),
    sessions,
    ledgerFor: async () => {
      // 注册即开账本：路由冒烟不需要真账本，给个空实现
    },
    tasks: { ensureBuiltins: async () => 0 },
    notifications: { push: async () => undefined },
  } as unknown as ServerDeps;

  serverWith = createAppServer({ ...base, rtc: engine });
  serverWithout = createAppServer(base);

  await new Promise<void>((resolve) => serverWith.listen(0, "127.0.0.1", () => resolve()));
  await new Promise<void>((resolve) => serverWithout.listen(0, "127.0.0.1", () => resolve()));
  baseWith = `http://127.0.0.1:${(serverWith.address() as { port: number }).port}`;
  baseWithout = `http://127.0.0.1:${(serverWithout.address() as { port: number }).port}`;

  // 走真注册入口拿 cookie（与 app-server.test.ts 同一写法）
  const reg = await fetch(`${baseWith}/api/auth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: "carol", password: "hunter2" }),
  });
  expect(reg.status).toBe(200);
  uid = (await reg.json()).uid as string;
  cookie = reg.headers.get("set-cookie")!.split(";")[0]!;
});

afterAll(async () => {
  await new Promise<void>((resolve) => serverWith.close(() => resolve()));
  await new Promise<void>((resolve) => serverWithout.close(() => resolve()));
});

describe("GET /api/rtc/overview", () => {
  it("未登录 → 401", async () => {
    const res = await fetch(`${baseWith}/api/rtc/overview`);
    expect(res.status).toBe(401);
  });

  it("登录后 200，mode ∈ off|shadow|on，返回今日窗口与最近事件", async () => {
    const res = await fetch(`${baseWith}/api/rtc/overview`, { headers: { cookie } });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      mode: string;
      zone: { kind: string; iana: string | null; offsetMinutes: number; notice: string | null };
      routines: number;
      windowsToday: unknown[];
      events: unknown[];
    };
    expect(["off", "shadow", "on"]).toContain(body.mode);
    expect(body.zone.offsetMinutes).toBe(480);
    expect(Array.isArray(body.windowsToday)).toBe(true);
    expect(Array.isArray(body.events)).toBe(true);
  });

  it("deps 未挂 rtc → 404", async () => {
    const res = await fetch(`${baseWithout}/api/rtc/overview`, { headers: { cookie } });
    expect(res.status).toBe(404);
  });
});

describe("GET /api/rtc/simulate", () => {
  it("未登录 → 401", async () => {
    const res = await fetch(`${baseWith}/api/rtc/simulate`);
    expect(res.status).toBe(401);
  });

  it("登录后 200，且调用前后 rtc_windows 行数不变（只读）", async () => {
    const before = countWindows(uid);
    const res = await fetch(`${baseWith}/api/rtc/simulate`, { headers: { cookie } });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { dayKey: string; windows: unknown[]; totalFires: number };
    expect(body.dayKey).toBeTruthy();
    expect(Array.isArray(body.windows)).toBe(true);
    expect(typeof body.totalFires).toBe("number");
    expect(countWindows(uid)).toBe(before);
  });

  it("deps 未挂 rtc → 404", async () => {
    const res = await fetch(`${baseWithout}/api/rtc/simulate`, { headers: { cookie } });
    expect(res.status).toBe(404);
  });
});
