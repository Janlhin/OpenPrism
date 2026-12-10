// 任务模型 v2 · 状态迁移独立事件（kind='status'）验收：
// 1. 切一次状态：账本恰好一条 status 事件，plan 快照条数不变；
// 2. 全量重建后状态与切换后一致；
// 3. 终态回退被拒，且不留半截事件；
// 4. 同日连切三次，回放后是最后一次。

import { describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { Ledger, insertLedgerRecord, type LedgerAppend, type LedgerRecord } from "../src/app/ledger";
import { migrateLedgerToPlans, rebuildPlans } from "../src/app/plan-store";
import { ensureStatusKind } from "../src/app/db";
import { setPlanStatus, type PlanWriteDeps } from "../src/app/plan-write";
import { testDb } from "./helpers-db";

const NOW = Date.UTC(2026, 11, 9, 4, 0, 0);
const UID = "u1";

type SeedItem = LedgerAppend & { ts: number };

function seedUser(db: DatabaseSync): void {
  db.prepare("INSERT INTO users (uid, username, salt, pwd_hash, created_ts, timezone) VALUES (?, ?, ?, ?, ?, ?)").run(
    UID,
    "u1",
    "salt",
    "hash",
    NOW,
    "Asia/Shanghai",
  );
}

function writeDeps(db: DatabaseSync): PlanWriteDeps {
  return {
    db,
    now: () => NOW,
    randomUUID: () => "00000000",
    ledgerFor: async () => Ledger.open(db, UID),
  };
}

function seedLedger(db: DatabaseSync, items: SeedItem[]): void {
  items.forEach((item, seq) => insertLedgerRecord(db, UID, { ...item, seq } as LedgerRecord));
}

/** 种一条基线计划（todo），并把投影对齐到账本 */
function seedPlan(db: DatabaseSync, planId: string, title: string): void {
  seedUser(db);
  seedLedger(db, [
    {
      kind: "plan",
      ts: NOW,
      source: "ui",
      planId,
      title,
      scope: "deadline",
      due: "2026-12-20",
      status: "todo",
      dueDate: "2026-12-20",
    },
  ]);
  rebuildPlans(db, UID);
}

function countKind(db: DatabaseSync, kind: string): number {
  return (db.prepare("SELECT COUNT(*) AS n FROM ledger_entries WHERE kind = ?").get(kind) as { n: number }).n;
}

function readPlan(db: DatabaseSync, planId: string): { status: string; dropped: number; drop_reason: string | null } {
  return db
    .prepare("SELECT status, dropped, drop_reason FROM plans WHERE uid = ? AND plan_id = ?")
    .get(UID, planId) as {
    status: string;
    dropped: number;
    drop_reason: string | null;
  };
}

interface ProjRow {
  plan_id: string;
  status: string;
  dropped: number;
  drop_reason: string | null;
  ledger_seq: number;
  updated_ts: number;
}

function readAllPlans(db: DatabaseSync): ProjRow[] {
  return db
    .prepare(
      "SELECT plan_id, status, dropped, drop_reason, ledger_seq, updated_ts FROM plans WHERE uid = ? ORDER BY plan_id",
    )
    .all(UID) as unknown as ProjRow[];
}

describe("状态迁移独立事件", () => {
  it("① 切一次状态：账本恰好一条 status 事件，plan 快照条数不变", async () => {
    const db = testDb();
    seedPlan(db, "p1", "写周报");

    const planBefore = countKind(db, "plan");
    const statusBefore = countKind(db, "status");

    await setPlanStatus(writeDeps(db), { uid: UID, planId: "p1", status: "in_progress" });

    expect(countKind(db, "plan")).toBe(planBefore); // 不追加计划快照
    expect(countKind(db, "status")).toBe(statusBefore + 1); // 恰好一条状态事件
    expect(readPlan(db, "p1").status).toBe("in_progress");
  });

  it("② 全量重建后状态与切换后一致", async () => {
    const db = testDb();
    seedPlan(db, "p1", "写周报");

    await setPlanStatus(writeDeps(db), { uid: UID, planId: "p1", status: "done" });
    expect(readPlan(db, "p1").status).toBe("done");

    // 模拟投影丢失：整表清空后全量重建
    db.prepare("DELETE FROM plans").run();
    rebuildPlans(db, UID);
    expect(readPlan(db, "p1").status).toBe("done");
  });

  it("③ 终态回退被拒，且账本不留半截事件", async () => {
    const db = testDb();
    seedUser(db);
    seedLedger(db, [
      {
        kind: "plan",
        ts: NOW,
        source: "ui",
        planId: "p4",
        title: "已完成",
        scope: "deadline",
        due: "2026-12-08",
        status: "done",
        dueDate: "2026-12-08",
      },
      {
        kind: "plan",
        ts: NOW,
        source: "ui",
        planId: "p5",
        title: "已放弃",
        scope: "deadline",
        due: "2026-12-19",
        status: "todo",
        dropped: true,
        dropReason: "没兴趣",
        dueDate: "2026-12-19",
      },
    ]);
    rebuildPlans(db, UID);

    await expect(setPlanStatus(writeDeps(db), { uid: UID, planId: "p4", status: "in_progress" })).rejects.toThrow(
      /终态/,
    );
    await expect(setPlanStatus(writeDeps(db), { uid: UID, planId: "p5", status: "todo" })).rejects.toThrow(/终态/);

    // 被拒的回退：账本不留任何 status 事件，投影终态不变
    expect(countKind(db, "status")).toBe(0);
    expect(readPlan(db, "p4").status).toBe("done");
    expect(readPlan(db, "p5").dropped).toBe(1);
  });

  it("④ 同日连切三次，回放后是最后一次", async () => {
    const db = testDb();
    seedPlan(db, "p1", "写周报");

    await setPlanStatus(writeDeps(db), { uid: UID, planId: "p1", status: "in_progress" });
    await setPlanStatus(writeDeps(db), { uid: UID, planId: "p1", status: "testing" });
    await setPlanStatus(writeDeps(db), { uid: UID, planId: "p1", status: "done" });

    const ledger = await Ledger.open(db, UID);
    const events = ledger
      .activeRecords()
      .filter((r) => r.kind === "status")
      .filter((r) => (r as { planId: string }).planId === "p1");
    expect(events).toHaveLength(3);
    const last = events[events.length - 1] as { fromStatus: string; toStatus: string };
    expect(last.fromStatus).toBe("testing");
    expect(last.toStatus).toBe("done");

    // 全量重建回放：最终状态是最后一次切换
    db.prepare("DELETE FROM plans").run();
    rebuildPlans(db, UID);
    expect(readPlan(db, "p1").status).toBe("done");
  });
});

describe("启动迁移路径回放 status 事件", () => {
  it("切状态 + 放弃后重跑迁移两次：状态/放弃标记不变、账本行数不变、两次结果相同", async () => {
    const db = testDb();
    seedUser(db);
    seedLedger(db, [
      {
        kind: "plan",
        ts: NOW,
        source: "ui",
        planId: "p1",
        title: "进行中",
        scope: "deadline",
        due: "2026-12-20",
        status: "todo",
        dueDate: "2026-12-20",
      },
      {
        kind: "plan",
        ts: NOW,
        source: "ui",
        planId: "p2",
        title: "被放弃",
        scope: "deadline",
        due: "2026-12-19",
        status: "todo",
        dueDate: "2026-12-19",
      },
    ]);
    rebuildPlans(db, UID);

    await setPlanStatus(writeDeps(db), { uid: UID, planId: "p1", status: "in_progress" });
    await setPlanStatus(writeDeps(db), { uid: UID, planId: "p2", dropped: true, dropReason: "排不进时间" });

    const ledgerBefore = countKind(db, "plan") + countKind(db, "status") + countKind(db, "void");

    migrateLedgerToPlans(db);
    const afterFirst = readAllPlans(db);
    expect(afterFirst.find((p) => p.plan_id === "p1")!.status).toBe("in_progress");
    const p2 = afterFirst.find((p) => p.plan_id === "p2")!;
    expect(p2.dropped).toBe(1);
    expect(p2.drop_reason).toBe("排不进时间");

    migrateLedgerToPlans(db);
    const afterSecond = readAllPlans(db);
    expect(afterSecond).toEqual(afterFirst);

    expect(countKind(db, "plan") + countKind(db, "status") + countKind(db, "void")).toBe(ledgerBefore);
  });

  it("增量投影与全量重建逐行相等（含 ledger_seq / updated_ts 水位）", async () => {
    const db = testDb();
    seedPlan(db, "p1", "写周报");

    await setPlanStatus(writeDeps(db), { uid: UID, planId: "p1", status: "testing" });
    const incremental = readAllPlans(db);

    db.prepare("DELETE FROM plans").run();
    rebuildPlans(db, UID);
    const rebuilt = readAllPlans(db);
    expect(rebuilt).toEqual(incremental);
  });
});

describe("ensureStatusKind 存量迁移幂等", () => {
  /** 直接建一张指定 kind CHECK 的旧表，插一条样本行 */
  function seedLegacy(allowed: string[]): DatabaseSync {
    const db = new DatabaseSync(":memory:");
    db.exec(`
      CREATE TABLE ledger_entries (
        uid TEXT NOT NULL, seq INTEGER NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN (${allowed.map((k) => `'${k}'`).join(",")})),
        ts INTEGER NOT NULL, source TEXT NOT NULL CHECK (source IN ('agent','ui')),
        actor_conv TEXT, actor_agent TEXT, time INTEGER, category TEXT, note TEXT, value REAL, unit TEXT, attrs_json TEXT,
        plan_id TEXT, title TEXT, scope TEXT, due TEXT, ndays INTEGER,
        checkin_plan_id TEXT, at INTEGER, done INTEGER, target_seq INTEGER, reason TEXT,
        PRIMARY KEY (uid, seq)
      );
      INSERT INTO ledger_entries (uid, seq, kind, ts, source, plan_id, title, scope)
        VALUES ('u1', 0, 'plan', 100, 'ui', 'p-1', '旧计划', 'day');
    `);
    return db;
  }

  it("无 goal 的旧库：重建后旧数据保留，status 可写可读，连跑两次不变", () => {
    const db = seedLegacy(["event", "plan", "checkin", "void"]);
    ensureStatusKind(db);
    ensureStatusKind(db); // 幂等

    const oldRow = db
      .prepare("SELECT plan_id, title FROM ledger_entries WHERE uid = 'u1' AND seq = 0")
      .get() as unknown as { plan_id: string; title: string };
    expect(oldRow).toEqual({ plan_id: "p-1", title: "旧计划" });

    insertLedgerRecord(db, "u1", {
      kind: "status",
      seq: 1,
      ts: 200,
      source: "ui",
      planId: "p-1",
      fromStatus: "todo",
      toStatus: "in_progress",
      at: 200,
    });
    const row = db
      .prepare("SELECT kind, plan_id, plan_status, from_status FROM ledger_entries WHERE seq = 1")
      .get() as unknown as { kind: string; plan_id: string; plan_status: string; from_status: string };
    expect(row).toEqual({ kind: "status", plan_id: "p-1", plan_status: "in_progress", from_status: "todo" });
  });

  it("已是 goal 级：重建后旧行保留，连跑两次不变", () => {
    const db = seedLegacy(["event", "plan", "checkin", "void", "goal"]);
    ensureStatusKind(db);
    ensureStatusKind(db);

    const oldRow = db
      .prepare("SELECT plan_id, title FROM ledger_entries WHERE uid = 'u1' AND seq = 0")
      .get() as unknown as { plan_id: string; title: string };
    expect(oldRow).toEqual({ plan_id: "p-1", title: "旧计划" });
  });

  it("已是 status 级：直接跳过，连跑两次不报错、不重复搬行", () => {
    const db = seedLegacy(["event", "plan", "checkin", "void", "goal", "status"]);
    ensureStatusKind(db);
    ensureStatusKind(db);
    const n = (db.prepare("SELECT COUNT(*) AS n FROM ledger_entries").get() as { n: number }).n;
    expect(n).toBe(1);
  });
});
