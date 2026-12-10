// 任务模型 v2 第 3 片 · A5 完成记录与重复开期（docs/design/task-model.md §5/§11 A5）。
// 非重复：落完成记录 + 当期终态；重复：保留当期、开下一期、谱系指回；账本只追加不 UPDATE/DELETE；
// again 自增；同参数幂等；重建后 recur 字段与谱系逐行一致；lunar 完成按历表开下一期，legal 完成拒收不留半截。

import { describe, expect, it } from "vitest";
import type { DatabaseSync } from "node:sqlite";
import { Ledger, insertLedgerRecord, type LedgerAppend, type LedgerRecord } from "../src/app/ledger";
import { completePlan, type CompleteDeps } from "../src/app/plan-complete";
import { rebuildPlans } from "../src/app/plan-store";
import { testDb } from "./helpers-db";

const NOW = Date.UTC(2026, 11, 9, 4, 0, 0);

interface PlanDbRow {
  plan_id: string;
  uid: string;
  title: string;
  status: string;
  parent_id: string | null;
  due_date: string | null;
  recur_every: number | null;
  recur_unit: string | null;
  recur_mode: string | null;
  recur_base: string | null;
  recur_days: number | null;
  recur_monthdays: number | null;
  recur_lunar: number | null;
  recur_legal: number | null;
  recur_until: string | null;
}

function readPlans(db: DatabaseSync, uid: string): PlanDbRow[] {
  return db
    .prepare("SELECT * FROM plans WHERE uid = ? ORDER BY plan_id")
    .all(uid) as unknown as PlanDbRow[] as PlanDbRow[];
}

function seedLedger(db: DatabaseSync, uid: string, items: Array<LedgerAppend & { ts: number }>): void {
  items.forEach((item, seq) => insertLedgerRecord(db, uid, { ...item, seq } as LedgerRecord));
}

function depsFor(db: DatabaseSync, uid: string): CompleteDeps {
  return {
    db,
    now: () => NOW,
    randomUUID: () => "abcdef12",
    ledgerFor: async () => Ledger.open(db, uid),
  };
}

const WEEKLY = {
  scope: "deadline" as const,
  recurEvery: 1,
  recurUnit: "week" as const,
  recurMode: "fixed" as const,
  recurBase: "due" as const,
};

describe("A5-1 非重复任务完成", () => {
  it("completion 落库、当期 done、again=0、不开新期", async () => {
    const db = testDb();
    const uid = "u1";
    seedLedger(db, uid, [
      { kind: "plan", ts: NOW, source: "ui", planId: "p1", title: "交报告", scope: "deadline", due: "2026-12-20" },
    ]);
    rebuildPlans(db, uid);

    const result = await completePlan(depsFor(db, uid), { uid, planId: "p1", doneOn: "2026-12-09" });

    expect(result.completion).toEqual({ planId: "p1", dueDate: "2026-12-20", again: 0, doneOn: "2026-12-09" });
    expect(result.nextPlanId).toBeNull();

    const completion = db
      .prepare("SELECT plan_id, due_date, again, done_on FROM plan_completions WHERE plan_id = ?")
      .get("p1") as { plan_id: string; due_date: string; again: number; done_on: string };
    expect(completion).toEqual({ plan_id: "p1", due_date: "2026-12-20", again: 0, done_on: "2026-12-09" });

    const p1 = readPlans(db, uid).find((p) => p.plan_id === "p1")!;
    expect(p1.status).toBe("done");
  });
});

describe("A5-2 重复任务完成：保留当期 + 开下一期", () => {
  it("旧期保留终态，新期新 planId、parent_id 指回、due 按周推进；账本两期都在（无 UPDATE/DELETE）", async () => {
    const db = testDb();
    const uid = "u1";
    seedLedger(db, uid, [
      {
        kind: "plan",
        ts: NOW,
        source: "ui",
        planId: "p1",
        title: "每周跑步",
        ...WEEKLY,
        due: "2026-12-09",
      },
    ]);
    rebuildPlans(db, uid);

    const result = await completePlan(depsFor(db, uid), { uid, planId: "p1", doneOn: "2026-12-09" });

    expect(result.nextPlanId).toBe("plan-abcdef12");
    const p1 = readPlans(db, uid).find((p) => p.plan_id === "p1")!;
    expect(p1.status).toBe("done");
    const p2 = readPlans(db, uid).find((p) => p.plan_id === "plan-abcdef12")!;
    expect(p2.parent_id).toBe("p1");
    expect(p2.due_date).toBe("2026-12-16");
    expect(p2.recur_every).toBe(1);
    expect(p2.recur_unit).toBe("week");
    expect(p2.recur_mode).toBe("fixed");
    expect(p2.recur_base).toBe("due");

    // 账本：两条 plan 事件 + 一条 checkin，两期都原样在账本里
    const planLedger = db.prepare("SELECT plan_id FROM ledger_entries WHERE kind = 'plan' ORDER BY plan_id").all() as {
      plan_id: string;
    }[];
    expect(planLedger.map((r) => r.plan_id)).toEqual(["p1", "plan-abcdef12"]);
    const checkins = (
      db.prepare("SELECT COUNT(*) AS n FROM ledger_entries WHERE kind = 'checkin'").get() as { n: number }
    ).n;
    expect(checkins).toBe(1);
  });
});

describe("A5-3 同一期再完成：again 自增到 1，不重复开期", () => {
  it("两次完成（不同 done_on）→ again 0/1 两行，衍生期仍只有一条", async () => {
    const db = testDb();
    const uid = "u1";
    seedLedger(db, uid, [
      { kind: "plan", ts: NOW, source: "ui", planId: "p1", title: "每周跑步", ...WEEKLY, due: "2026-12-09" },
    ]);
    rebuildPlans(db, uid);

    await completePlan(depsFor(db, uid), { uid, planId: "p1", doneOn: "2026-12-09" });
    const second = await completePlan(depsFor(db, uid), { uid, planId: "p1", doneOn: "2026-12-10" });

    const completions = db
      .prepare("SELECT again, done_on FROM plan_completions WHERE plan_id = ? ORDER BY again")
      .all("p1") as { again: number; done_on: string }[];
    expect(completions).toEqual([
      { again: 0, done_on: "2026-12-09" },
      { again: 1, done_on: "2026-12-10" },
    ]);

    const children = readPlans(db, uid).filter((p) => p.parent_id === "p1");
    expect(children).toHaveLength(1);
    expect(second.nextPlanId).toBe(children[0].plan_id);
  });
});

describe("A5-4 幂等：同参数重复调用不重复开新期", () => {
  it("第二次调用返回既有衍生期，completion 不重复落行", async () => {
    const db = testDb();
    const uid = "u1";
    seedLedger(db, uid, [
      { kind: "plan", ts: NOW, source: "ui", planId: "p1", title: "每周跑步", ...WEEKLY, due: "2026-12-09" },
    ]);
    rebuildPlans(db, uid);

    const first = await completePlan(depsFor(db, uid), { uid, planId: "p1", doneOn: "2026-12-09" });
    const second = await completePlan(depsFor(db, uid), { uid, planId: "p1", doneOn: "2026-12-09" });

    expect(second.nextPlanId).toBe(first.nextPlanId);
    expect(second.completion).toEqual(first.completion);

    const completionCount = (
      db.prepare("SELECT COUNT(*) AS n FROM plan_completions WHERE plan_id = ?").get("p1") as { n: number }
    ).n;
    expect(completionCount).toBe(1);
    const planCount = readPlans(db, uid).length;
    expect(planCount).toBe(2);
  });
});

describe("A5-5 重建后谱系与 recur 字段逐行一致", () => {
  it("rebuildPlans 后新期与 parent 关系、recur 字段不丢（证明重复字段真进了账本）", async () => {
    const db = testDb();
    const uid = "u1";
    seedLedger(db, uid, [
      { kind: "plan", ts: NOW, source: "ui", planId: "p1", title: "每周跑步", ...WEEKLY, due: "2026-12-09" },
    ]);
    rebuildPlans(db, uid);
    await completePlan(depsFor(db, uid), { uid, planId: "p1", doneOn: "2026-12-09" });

    const before = readPlans(db, uid);
    db.prepare("DELETE FROM plans").run();
    rebuildPlans(db, uid);
    const after = readPlans(db, uid);

    expect(after).toHaveLength(before.length);
    const beforeChild = before.find((p) => p.parent_id === "p1")!;
    const afterChild = after.find((p) => p.parent_id === "p1")!;
    expect(afterChild).toMatchObject({
      plan_id: beforeChild.plan_id,
      parent_id: "p1",
      due_date: beforeChild.due_date,
      recur_every: 1,
      recur_unit: "week",
      recur_mode: "fixed",
      recur_base: "due",
    });
  });
});

describe("A5-6 农历完成开下一期；法定节假日仍拒收", () => {
  it("lunar 计划完成：按农历历表开衍生期，当期留旧期", async () => {
    const db = testDb();
    const uid = "u1";
    seedLedger(db, uid, [
      {
        kind: "plan",
        ts: NOW,
        source: "ui",
        planId: "p-lunar",
        title: "农历每月初一",
        scope: "month",
        recurEvery: 1,
        recurUnit: "month",
        recurMode: "fixed",
        recurBase: "due",
        recurMonthdays: 1,
        recurLunar: true,
        due: "2026-12-09",
      },
    ]);
    rebuildPlans(db, uid);

    const result = await completePlan(depsFor(db, uid), { uid, planId: "p-lunar", doneOn: "2026-12-09" });

    const plans = readPlans(db, uid);
    expect(plans).toHaveLength(2);
    const child = plans.find((p) => p.parent_id === "p-lunar")!;
    expect(child).toMatchObject({ recur_lunar: 1, recur_unit: "month" });
    // 衍生期是 2026-12-09 之后的下一个农历初一（2027-01-08 腊月初一）
    expect(child.due_date).toBe("2027-01-08");
    expect(result.nextPlanId).toBe(child.plan_id);
  });

  it("legal 计划完成抛 recur_legal_unsupported；无 completion、无衍生期、当期未被改动", async () => {
    const db = testDb();
    const uid = "u1";
    seedLedger(db, uid, [
      {
        kind: "plan",
        ts: NOW,
        source: "ui",
        planId: "p-legal",
        title: "法定工作日重复",
        scope: "month",
        recurEvery: 1,
        recurUnit: "week",
        recurMode: "fixed",
        recurBase: "due",
        recurDays: 31,
        recurLegal: true,
        due: "2026-12-09",
      },
    ]);
    rebuildPlans(db, uid);

    await expect(completePlan(depsFor(db, uid), { uid, planId: "p-legal", doneOn: "2026-12-09" })).rejects.toThrow(
      /法定节假日重复暂未支持/,
    );

    const completionCount = (db.prepare("SELECT COUNT(*) AS n FROM plan_completions").get() as { n: number }).n;
    expect(completionCount).toBe(0);
    const plans = readPlans(db, uid);
    expect(plans).toHaveLength(1);
    expect(plans[0].status).toBe("todo");
  });

  it("农历计划超出历表窗口：完成后不开新期，留旧期", async () => {
    const db = testDb();
    const uid = "u1";
    seedLedger(db, uid, [
      {
        kind: "plan",
        ts: NOW,
        source: "ui",
        planId: "p-far",
        title: "腊月初一（窗口外）",
        scope: "month",
        recurEvery: 1,
        recurUnit: "month",
        recurMode: "fixed",
        recurBase: "due",
        recurMonthdays: 1,
        recurLunar: true,
        due: "2101-01-01",
      },
    ]);
    rebuildPlans(db, uid);

    const result = await completePlan(depsFor(db, uid), { uid, planId: "p-far", doneOn: "2101-01-01" });

    expect(result.nextPlanId).toBeNull();
    const plans = readPlans(db, uid);
    expect(plans).toHaveLength(1);
    expect(plans[0].status).toBe("done");
    const completionCount = (db.prepare("SELECT COUNT(*) AS n FROM plan_completions").get() as { n: number }).n;
    expect(completionCount).toBe(1);
  });
});
