// 任务模型 v2 第 1 片 · A2 存量迁移幂等（docs/design/task-model.md §9/§11 A2）：
// 未被 void 的最新 plan 版本入投影；scope → 三时间映射正确；连跑两次行数与内容不变；账本一行不删。

import { describe, expect, it } from "vitest";
import type { DatabaseSync } from "node:sqlite";
import { insertLedgerRecord, Ledger, type LedgerAppend, type LedgerRecord } from "../src/app/ledger";
import type { PlanRow } from "../src/app/plan-project";
import { migrateLedgerToPlans, rebuildPlans } from "../src/app/plan-store";
import { testDb } from "./helpers-db";

// 固定锚点：2026-09-28 04:00 UTC = 上海（+480）12:00 周一（与 app-fold-plan.test.ts 同锚）
const NOW = Date.UTC(2026, 8, 28, 4, 0, 0);

interface PlanDbRow {
  plan_id: string;
  uid: string;
  title: string;
  details: string | null;
  status: string;
  dropped: number;
  drop_reason: string | null;
  start_date: string | null;
  start_time: string | null;
  scheduled_date: string | null;
  scheduled_time: string | null;
  wait_date: string | null;
  wait_time: string | null;
  due_date: string | null;
  due_time: string | null;
  tz: string;
  priority: string | null;
  sort_key: string | null;
  habit_times: number | null;
  parent_id: string | null;
  ledger_seq: number;
  created_ts: number;
  updated_ts: number;
}

function normalize(row: PlanDbRow): PlanRow {
  return {
    planId: row.plan_id,
    uid: row.uid,
    title: row.title,
    details: row.details ?? undefined,
    status: row.status as PlanRow["status"],
    dropped: row.dropped,
    dropReason: row.drop_reason ?? undefined,
    startDate: row.start_date ?? undefined,
    startTime: row.start_time ?? undefined,
    scheduledDate: row.scheduled_date ?? undefined,
    scheduledTime: row.scheduled_time ?? undefined,
    waitDate: row.wait_date ?? undefined,
    waitTime: row.wait_time ?? undefined,
    dueDate: row.due_date ?? undefined,
    dueTime: row.due_time ?? undefined,
    tz: row.tz,
    priority: row.priority ?? undefined,
    sortKey: row.sort_key ?? undefined,
    habitTimes: row.habit_times ?? undefined,
    parentId: row.parent_id ?? undefined,
    ledgerSeq: row.ledger_seq,
    createdTs: row.created_ts,
    updatedTs: row.updated_ts,
  };
}

function readPlans(db: DatabaseSync, uid: string): PlanRow[] {
  return (db.prepare("SELECT * FROM plans WHERE uid = ? ORDER BY plan_id").all(uid) as unknown as PlanDbRow[]).map(
    normalize,
  );
}

/** 直接种账本行：seq 按数组顺序编号 */
function seedLedger(db: DatabaseSync, uid: string, items: Array<LedgerAppend & { ts: number }>): void {
  items.forEach((item, seq) => insertLedgerRecord(db, uid, { ...item, seq } as LedgerRecord));
}

/** 种一个带时区档案的用户（+480 = Asia/Shanghai） */
function seedUser(db: DatabaseSync, uid: string): void {
  db.prepare(
    "INSERT INTO users (uid, username, salt, pwd_hash, created_ts, tz_offset_minutes) VALUES (?, ?, ?, ?, ?, ?)",
  ).run(uid, "tester", "salt", "hash", 1000, 480);
}

describe("A2 存量迁移幂等", () => {
  it("A2-1 三种 scope + 一条被 void 的旧版本：连跑两次行数相同、逐行相同", () => {
    const db = testDb();
    const uid = "u1";
    seedUser(db, uid);
    seedLedger(db, uid, [
      { kind: "plan", ts: NOW - 2000, source: "ui", planId: "p-old", title: "旧版本", scope: "day" },
      { kind: "plan", ts: NOW - 1000, source: "ui", planId: "p-old", title: "新版本", scope: "day" },
      { kind: "void", ts: NOW - 900, source: "ui", targetSeq: 0, reason: "修订" },
      {
        kind: "plan",
        ts: NOW,
        source: "ui",
        planId: "p-dead",
        title: "截止任务",
        scope: "deadline",
        due: "2026-12-20",
      },
      { kind: "plan", ts: NOW, source: "ui", planId: "p-week", title: "周习惯", scope: "week", timesPerPeriod: 3 },
      { kind: "plan", ts: NOW, source: "ui", planId: "p-year", title: "年计划", scope: "year" },
    ]);

    const first = migrateLedgerToPlans(db);
    const snap1 = readPlans(db, uid);
    const second = migrateLedgerToPlans(db);
    const snap2 = readPlans(db, uid);

    expect(first.upserted).toBe(4);
    expect(second.upserted).toBe(4); // 重跑仍是同一批行，不产生重复
    expect(snap2).toHaveLength(snap1.length);
    expect(snap2).toEqual(snap1);
    // 被作废的旧版本不出行；胜出的是新版本
    const old = snap2.find((p) => p.planId === "p-old")!;
    expect(old.title).toBe("新版本");
    expect(old.ledgerSeq).toBe(1);
  });

  it("A2-2 scope 映射正确：deadline 原样；周期型 due=周期末日；habit_times=times_per_period", () => {
    const db = testDb();
    const uid = "u1";
    seedUser(db, uid);
    seedLedger(db, uid, [
      { kind: "plan", ts: NOW, source: "ui", planId: "p-dead", title: "截止", scope: "deadline", due: "2026-12-20" },
      { kind: "plan", ts: NOW, source: "ui", planId: "p-day", title: "日计划", scope: "day" },
      { kind: "plan", ts: NOW, source: "ui", planId: "p-week", title: "周习惯", scope: "week", timesPerPeriod: 3 },
      { kind: "plan", ts: NOW, source: "ui", planId: "p-month", title: "月计划", scope: "month" },
      { kind: "plan", ts: NOW, source: "ui", planId: "p-year", title: "年计划", scope: "year" },
      { kind: "plan", ts: NOW, source: "ui", planId: "p-ndays", title: "近 7 天", scope: "ndays", ndays: 7 },
    ]);

    migrateLedgerToPlans(db);
    const byId = new Map(readPlans(db, uid).map((p) => [p.planId, p]));

    expect(byId.get("p-dead")!.dueDate).toBe("2026-12-20"); // deadline 的 due 原样
    expect(byId.get("p-day")!).toMatchObject({ scheduledDate: "2026-09-28", dueDate: "2026-09-28" });
    expect(byId.get("p-week")!).toMatchObject({
      scheduledDate: "2026-09-28", // 本周一
      dueDate: "2026-10-04", // 本周日
      habitTimes: 3,
    });
    expect(byId.get("p-month")!).toMatchObject({ scheduledDate: "2026-09-28", dueDate: "2026-09-30" });
    expect(byId.get("p-year")!).toMatchObject({ scheduledDate: "2026-09-28", dueDate: "2026-12-31" });
    expect(byId.get("p-ndays")!.dueDate).toBe("2026-10-05"); // 创建当天 + ndays(7)
    expect(byId.get("p-dead")!.habitTimes).toBeUndefined(); // 一次性计划不带配额
    expect(byId.get("p-week")!.tz).toBe("Asia/Shanghai"); // +480 → 上海
  });

  it("A2-3 迁移后 ledger_entries 行数不变（账本一行不删）", () => {
    const db = testDb();
    const uid = "u1";
    seedUser(db, uid);
    seedLedger(db, uid, [
      { kind: "plan", ts: NOW, source: "ui", planId: "p1", title: "任务一", scope: "deadline", due: "2026-12-20" },
      { kind: "checkin", ts: NOW + 1000, source: "ui", planId: "p1", at: NOW + 1000, done: true },
      { kind: "event", ts: NOW + 2000, source: "ui", time: NOW + 2000, category: "餐饮", note: "流水也在" },
    ]);

    const before = (db.prepare("SELECT COUNT(*) AS n FROM ledger_entries").get() as { n: number }).n;
    migrateLedgerToPlans(db);
    migrateLedgerToPlans(db); // 再跑一次，幂等
    const after = (db.prepare("SELECT COUNT(*) AS n FROM ledger_entries").get() as { n: number }).n;

    expect(after).toBe(before);
    expect(after).toBe(3);
  });

  it("A2-4 用户填的三时间与时区：重跑迁移（每次启动）后原样保留", async () => {
    const db = testDb();
    const uid = "u1";
    const ledger = await Ledger.open(db, uid);
    await ledger.append(
      {
        kind: "plan",
        source: "ui",
        planId: "p1",
        title: "三时间都填了",
        scope: "deadline",
        due: "2026-10-01",
        tz: "America/Los_Angeles",
        startDate: "2026-10-02",
        startTime: "08:00",
        scheduledDate: "2026-10-03",
        scheduledTime: "15:00",
        waitDate: "2026-10-01",
        dueDate: "2026-10-05",
        dueTime: "18:00",
      },
      NOW,
    );
    await ledger.append(
      {
        kind: "plan",
        source: "ui",
        planId: "p2",
        title: "日计划改了截止",
        scope: "day",
        tz: "UTC",
        dueDate: "2026-11-01",
      },
      NOW + 1,
    );
    const read = () => db.prepare("SELECT * FROM plans WHERE uid = ? ORDER BY plan_id").all(uid);
    const before = read();

    migrateLedgerToPlans(db);
    expect(read()).toEqual(before);

    // 全量重建同样不改时区（docs §8 不变量 9：重建前后逐行相等）
    rebuildPlans(db, uid);
    expect(read()).toEqual(before);
  });
  it("A2-5 作废按用户隔离：甲作废的序号不影响乙同序号的计划与打卡", () => {
    const db = testDb();
    for (const uid of ["a", "b"]) {
      db.prepare("INSERT INTO users (uid, username, salt, pwd_hash, created_ts) VALUES (?, ?, 's', 'h', 1)").run(
        uid,
        uid,
      );
      seedLedger(db, uid, [
        { kind: "plan", ts: NOW, source: "ui", planId: `${uid}-1`, title: "一", scope: "deadline" },
        { kind: "checkin", ts: NOW, source: "ui", planId: `${uid}-1`, at: NOW, done: true },
        { kind: "plan", ts: NOW, source: "ui", planId: `${uid}-2`, title: "二", scope: "deadline" },
        // 只有甲撤了打卡、取消了第二条
        ...(uid === "a"
          ? ([
              { kind: "void", ts: NOW, source: "ui", targetSeq: 1 },
              { kind: "void", ts: NOW, source: "ui", targetSeq: 2 },
            ] as const)
          : []),
      ]);
    }

    migrateLedgerToPlans(db);

    const of = (uid: string) => readPlans(db, uid).map((p) => [p.planId, p.status]);
    expect(of("a")).toEqual([["a-1", "todo"]]);
    expect(of("b")).toEqual([
      ["b-1", "done"],
      ["b-2", "todo"],
    ]);
  });
});
