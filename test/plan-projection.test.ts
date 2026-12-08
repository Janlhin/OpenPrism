// 任务模型 v2 第 1 片 · A1 投影与账本一致（docs/design/task-model.md §11 A1）：
// 纯折叠胜出/回落/全作废口径、增量 upsert 与全量重建逐行相等、plan 事件账本+投影同事务回滚。

import { describe, expect, it } from "vitest";
import type { DatabaseSync } from "node:sqlite";
import { Ledger, insertLedgerRecord, type LedgerAppend, type LedgerRecord, type PlanRecord } from "../src/app/ledger";
import { projectPlans, type PlanRow } from "../src/app/plan-project";
import { rebuildPlans, upsertPlanFromRecord } from "../src/app/plan-store";
import { testDb } from "./helpers-db";

// 便利构造：seq 自动编号；ts = 记录落账时间（与 app-fold-plan.test.ts 同风格）
function records(...items: Array<LedgerAppend & { ts: number }>): LedgerRecord[] {
  return items.map((item, seq) => ({ ...item, seq }) as LedgerRecord);
}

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

/** 库行 → camelCase 普通对象（undefined 代替 NULL，便于逐行 toEqual） */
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

/** 直接种账本行（绕过 append 队列）：seq 按数组顺序编号 */
function seedLedger(db: DatabaseSync, uid: string, items: Array<LedgerAppend & { ts: number }>): void {
  items.forEach((item, seq) => insertLedgerRecord(db, uid, { ...item, seq } as LedgerRecord));
}

describe("A1 投影与账本一致", () => {
  it("A1-1 新建 → 修订：投影只有一行且是最新版本，ledger_seq/updated_ts 对齐", () => {
    const rows = projectPlans(
      records(
        { kind: "plan", ts: 1000, source: "ui", planId: "p1", title: "初版", scope: "day" },
        { kind: "plan", ts: 2000, source: "ui", planId: "p1", title: "修订版", scope: "day" },
      ),
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      planId: "p1",
      title: "修订版",
      ledgerSeq: 1,
      createdTs: 1000,
      updatedTs: 2000,
    });
  });

  it("A1-2 修订后 void 最新版本：投影回落到上一版本", () => {
    const rows = projectPlans(
      records(
        { kind: "plan", ts: 1000, source: "ui", planId: "p1", title: "初版", scope: "day" },
        { kind: "plan", ts: 2000, source: "ui", planId: "p1", title: "修订版", scope: "day" },
        { kind: "void", ts: 2001, source: "ui", targetSeq: 1, reason: "改坏了" },
      ),
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ title: "初版", ledgerSeq: 0, updatedTs: 1000 });
  });

  it("A1-3 全部版本被 void：投影无行", () => {
    const rows = projectPlans(
      records(
        { kind: "plan", ts: 1000, source: "ui", planId: "p1", title: "初版", scope: "day" },
        { kind: "void", ts: 1001, source: "ui", targetSeq: 0 },
      ),
    );
    expect(rows).toHaveLength(0);
  });

  it("A1-4 增量 upsert 累积结果与 rebuildPlans 全量重建逐行相等（先 DELETE 模拟投影丢失）", async () => {
    const db = testDb();
    const uid = "u1";
    seedLedger(db, uid, [
      { kind: "plan", ts: 1000, source: "ui", planId: "p1", title: "初版", scope: "day" },
      { kind: "plan", ts: 2000, source: "ui", planId: "p1", title: "修订版", scope: "day" },
      { kind: "checkin", ts: 2500, source: "ui", planId: "p1", at: 2500, done: true },
      { kind: "plan", ts: 3000, source: "ui", planId: "p2", title: "截止任务", scope: "deadline", due: "2026-12-20" },
      { kind: "plan", ts: 4000, source: "ui", planId: "p3", title: "周习惯", scope: "week", timesPerPeriod: 3 },
      { kind: "plan", ts: 5000, source: "ui", planId: "p4", title: "被作废", scope: "day" },
      { kind: "void", ts: 5001, source: "ui", targetSeq: 5 },
    ]);

    // 逐条增量 upsert（只回放存活 plan 事件；void 不写投影，与 append 路径同口径）
    const ledger = await Ledger.open(db, uid);
    for (const record of ledger.activeRecords()) {
      if (record.kind === "plan") {
        upsertPlanFromRecord({ db, uid, now: () => Date.now() }, record as PlanRecord, {
          validate: false,
        });
      }
    }
    const incremental = readPlans(db, uid);

    // 模拟投影丢失：整表清空后全量重建
    db.prepare("DELETE FROM plans").run();
    const rebuilt = rebuildPlans(db, uid);
    const afterRebuild = readPlans(db, uid);

    expect(rebuilt.upserted).toBe(incremental.length);
    expect(afterRebuild).toEqual(incremental);
  });

  it("A1-5 事务性：投影写入失败时账本行一并回滚，不留半成品", async () => {
    const db = testDb();
    const ledger = await Ledger.open(db, "u1");
    // 把 plans 表改名 → 投影 upsert 找不到表，制造一次投影写入失败
    db.exec("ALTER TABLE plans RENAME TO plans_bak");

    await expect(
      ledger.append({ kind: "plan", source: "ui", planId: "p1", title: "坏行", scope: "day" }, 1234),
    ).rejects.toThrow();

    const ledgerCount = (db.prepare("SELECT COUNT(*) AS n FROM ledger_entries WHERE uid = 'u1'").get() as { n: number })
      .n;
    expect(ledgerCount).toBe(0); // 账本没留下行
    const bakCount = (db.prepare("SELECT COUNT(*) AS n FROM plans_bak").get() as { n: number }).n;
    expect(bakCount).toBe(0); // 投影也没留下行
    expect(ledger.readAll()).toHaveLength(0); // 内存不留幻影记录
  });
});
