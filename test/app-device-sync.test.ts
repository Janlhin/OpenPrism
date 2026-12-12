// 设备日志同步 HTTP 接线：真 node:http + /api/auth/register 拿 cookie。
// 覆盖：两轮增量 ingest（第一批落账、第二批跨批次作废命中正确目标）、坏行跳过计数外露、
// 缺设备标识 400；设备日志落在 <dataRoot>/sync/ledger 既有数据目录下。

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Server } from "node:http";
import { appendFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { nodeEnv } from "../src/app/env";
import { SessionStore } from "../src/app/auth";
import { createAppServer, type ServerDeps } from "../src/app/server";
import { DeviceSync } from "../src/app/sync-device";
import { ledgerFilePath, type SyncEntry } from "../src/app/sync-log";
import { testDb } from "./helpers-db";

const db = testDb();
const masterKey = Buffer.alloc(32, 7);
const now = 1_700_000_000_000;

let root: string;
let server: Server;
let base: string;
let cookie: string;
let uid: string;

function appendEntry(dev: string, seq: number, planId: string, patch: SyncEntry["patch"], ts: number): SyncEntry {
  return { dev, seq, ts, op: "append", plan_id: planId, patch };
}

function voidEntry(
  dev: string,
  seq: number,
  targetDev: string,
  targetSeq: number,
  planId: string,
  ts: number,
): SyncEntry {
  return { dev, seq, ts, op: "void", plan_id: planId, patch: { target_dev: targetDev, target_seq: targetSeq } };
}

describe("POST /api/device-sync/ingest", () => {
  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "op-device-sync-"));
    const sessions = new SessionStore(db, () => now);
    const deviceSync = new DeviceSync({ db, dataRoot: root });
    const deps = {
      env: nodeEnv,
      db,
      masterKey,
      users: new Map(),
      usersByUid: new Map(),
      sessions,
      ledgerFor: async () => undefined,
      deviceSync,
    } as unknown as ServerDeps;
    server = createAppServer(deps);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

    const reg = await fetch(`${base}/api/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "dora", password: "hunter2" }),
    });
    expect(reg.status).toBe(200);
    uid = (await reg.json()).uid;
    cookie = reg.headers.get("set-cookie")!.split(";")[0]!;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  });

  it("第一轮落账两条计划，第二轮跨批次作废命中第一批目标；投影收敛且不误伤 p2", async () => {
    const round1 = await fetch(`${base}/api/device-sync/ingest`, {
      method: "POST",
      headers: { "Content-Type": "application/json", cookie },
      body: JSON.stringify({
        dev: "desktop-a1b2",
        entries: [
          appendEntry("desktop-a1b2", 1, "p1", { title: "晨跑", scope: "day" }, now + 100),
          appendEntry("desktop-a1b2", 2, "p2", { title: "夜读", scope: "week" }, now + 200),
        ],
      }),
    });
    expect(round1.status).toBe(200);
    const first = (await round1.json()) as { skipped: number; orphanVoids: unknown[] };
    expect(first.skipped).toBe(0);
    expect(first.orphanVoids).toEqual([]);

    const round2 = await fetch(`${base}/api/device-sync/ingest`, {
      method: "POST",
      headers: { "Content-Type": "application/json", cookie },
      body: JSON.stringify({
        dev: "phone",
        entries: [voidEntry("phone", 1, "desktop-a1b2", 1, "p1", now + 300)],
      }),
    });
    expect(round2.status).toBe(200);
    const second = (await round2.json()) as { skipped: number; orphanVoids: unknown[] };
    expect(second.skipped).toBe(0);
    expect(second.orphanVoids).toEqual([]);

    const plans = db.prepare("SELECT plan_id FROM plans WHERE uid = ? ORDER BY plan_id").all(uid) as unknown as {
      plan_id: string;
    }[];
    expect(plans.map((row) => row.plan_id)).toEqual(["p2"]);

    const p1Seq = (
      db.prepare("SELECT seq FROM ledger_entries WHERE kind = 'plan' AND plan_id = 'p1' AND uid = ?").get(uid) as {
        seq: number;
      }
    ).seq;
    const p2Seq = (
      db.prepare("SELECT seq FROM ledger_entries WHERE kind = 'plan' AND plan_id = 'p2' AND uid = ?").get(uid) as {
        seq: number;
      }
    ).seq;
    const voidTarget = (
      db.prepare("SELECT target_seq FROM ledger_entries WHERE kind = 'void' AND uid = ?").get(uid) as {
        target_seq: number;
      }
    ).target_seq;
    expect(voidTarget).toBe(p1Seq);
    expect(voidTarget).not.toBe(-1);
    expect(voidTarget).not.toBe(p2Seq);
  });

  it("设备日志里的坏行被隔离跳过，跳过计数在响应里外露", async () => {
    const file = ledgerFilePath(join(root, "sync", "ledger"), "desktop-a1b2");
    await appendFile(file, "{这不是合法JSON\n", "utf8");

    const res = await fetch(`${base}/api/device-sync/ingest`, {
      method: "POST",
      headers: { "Content-Type": "application/json", cookie },
      body: JSON.stringify({ dev: "desktop-a1b2", entries: [] }),
    });
    expect(res.status).toBe(200);
    const outcome = (await res.json()) as { skipped: number; orphanVoids: unknown[] };
    expect(outcome.skipped).toBe(1);
    expect(outcome.orphanVoids).toEqual([]);
  });

  it("缺设备标识回 400", async () => {
    const res = await fetch(`${base}/api/device-sync/ingest`, {
      method: "POST",
      headers: { "Content-Type": "application/json", cookie },
      body: JSON.stringify({ dev: "  ", entries: [] }),
    });
    expect(res.status).toBe(400);
  });
});
