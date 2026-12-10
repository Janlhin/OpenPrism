// 任务模型 v2 第 6 片 · 投影读口子 + 状态/时间写回账本（docs/design/task-model.md §3/§6/§7/§13 第 6 片）。
// 覆盖：
// 1. plans_source 开关：缺省 projection，切 ledger，坏值回落 projection；
// 2. 投影读口子：四态 + 三时间 + priority 返回；blocked 带 blockers/blockerTitles/文案；排序走 comparePlans；
// 3. 状态切换落账本（账本多事件、投影同步），投影不超前账本；终态拒收回退；
// 4. 三时间编辑落账本快照；裸时分被拒；重建后状态/时间不丢。

import { describe, expect, it } from "vitest";
import type { DatabaseSync } from "node:sqlite";
import { Ledger, insertLedgerRecord, type LedgerAppend, type LedgerRecord } from "../src/app/ledger";
import { rebuildPlans } from "../src/app/plan-store";
import { plansSource, setPlansSource } from "../src/app/plan-source";
import { listProjectionPlans, type ProjectionPlanView } from "../src/app/plan-read";
import { setPlanStatus, updatePlanTimes, type PlanWriteDeps } from "../src/app/plan-write";
import { addDep } from "../src/app/plan-deps-store";
import { todayView } from "../src/app/fold";
import { testDb } from "./helpers-db";

const NOW = Date.UTC(2026, 11, 9, 4, 0, 0);
const TODAY = "2026-12-09";
const UID = "u1";

type SeedItem = LedgerAppend & { ts: number };

function seedLedger(db: DatabaseSync, items: SeedItem[]): void {
  items.forEach((item, seq) => insertLedgerRecord(db, UID, { ...item, seq } as LedgerRecord));
}

function writeDeps(db: DatabaseSync): PlanWriteDeps {
  return {
    db,
    now: () => NOW,
    randomUUID: () => "00000000",
    ledgerFor: async () => Ledger.open(db, UID),
  };
}

function readDeps(db: DatabaseSync) {
  return { db, now: () => NOW, today: TODAY };
}

/** 基线账本：四态各一 + 放弃一条；p3（testing 未完成）hard 前置拦截 p1 */
function seedBaseline(db: DatabaseSync): void {
  // 档案时区：三时间校验缺省口径（第 2 片 resolvePlanTimes），不暴露给界面
  db.prepare("INSERT INTO users (uid, username, salt, pwd_hash, created_ts, timezone) VALUES (?, ?, ?, ?, ?, ?)").run(
    UID,
    "u1",
    "salt",
    "hash",
    NOW,
    "Asia/Shanghai",
  );
  seedLedger(db, [
    {
      kind: "plan",
      ts: NOW,
      source: "ui",
      planId: "p1",
      title: "写周报",
      scope: "deadline",
      due: "2026-12-20",
      status: "todo",
      priority: "critical",
      scheduledDate: "2026-12-10",
      scheduledTime: "09:00",
      dueDate: "2026-12-20",
    },
    {
      kind: "plan",
      ts: NOW,
      source: "ui",
      planId: "p2",
      title: "买礼物",
      scope: "deadline",
      due: "2026-12-15",
      status: "in_progress",
      priority: "high",
      waitDate: "2026-12-12",
      dueDate: "2026-12-15",
    },
    {
      kind: "plan",
      ts: NOW,
      source: "ui",
      planId: "p3",
      title: "定大纲",
      scope: "deadline",
      due: "2026-12-11",
      status: "testing",
      priority: "medium",
      dueDate: "2026-12-11",
    },
    {
      kind: "plan",
      ts: NOW,
      source: "ui",
      planId: "p4",
      title: "旧里程碑",
      scope: "deadline",
      due: "2026-12-08",
      status: "done",
      priority: "low",
      dueDate: "2026-12-08",
    },
    {
      kind: "plan",
      ts: NOW,
      source: "ui",
      planId: "p5",
      title: "放弃的事",
      scope: "deadline",
      due: "2026-12-19",
      status: "todo",
      dropped: true,
      dropReason: "没兴趣",
      dueDate: "2026-12-19",
    },
  ]);
  rebuildPlans(db, UID);
  addDep({ db, now: () => NOW, today: TODAY }, UID, { beforeId: "p3", afterId: "p1", mode: "hard" });
}

function projectionById(db: DatabaseSync): Map<string, ProjectionPlanView> {
  return new Map(listProjectionPlans(readDeps(db), UID).map((p) => [p.planId, p] as const));
}

describe("plans_source 开关", () => {
  it("缺省读 projection；显式切 ledger；坏值回落 projection", () => {
    const db = testDb();
    expect(plansSource(db)).toBe("projection");

    setPlansSource(db, "ledger");
    expect(plansSource(db)).toBe("ledger");

    db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('plans_source', 'bogus')").run();
    expect(plansSource(db)).toBe("projection");
  });
});

describe("投影读口子", () => {
  it("返回四态与三时间、优先级；被拦截项带 blockers 与等前置文案", () => {
    const db = testDb();
    seedBaseline(db);
    const byId = projectionById(db);

    expect(byId.get("p1")!.status).toBe("todo");
    expect(byId.get("p2")!.status).toBe("in_progress");
    expect(byId.get("p3")!.status).toBe("testing");
    expect(byId.get("p4")!.status).toBe("done");

    const p1 = byId.get("p1")!;
    expect(p1.scheduledDate).toBe("2026-12-10");
    expect(p1.scheduledTime).toBe("09:00");
    expect(p1.dueDate).toBe("2026-12-20");
    expect(p1.priority).toBe("critical");

    const p2 = byId.get("p2")!;
    expect(p2.waitDate).toBe("2026-12-12");
    expect(p2.dueDate).toBe("2026-12-15");

    const p5 = byId.get("p5")!;
    expect(p5.dropped).toBe(true);
    expect(p5.dropReason).toBe("没兴趣");

    // p3 未完成 → p1 被 hard 拦截：留在列表，但 blockers/文案齐全
    expect(p1.blocked).toBe(true);
    expect(p1.blockers).toEqual(["p3"]);
    expect(p1.blockerTitles).toEqual(["定大纲"]);
    expect(p1.blockedReason).toBe("等前置：定大纲");
    expect(p2.blocked).toBe(false);
  });

  it("排序走 comparePlans：scheduled 优先，其后 due 日期升序", () => {
    const db = testDb();
    seedBaseline(db);
    const list = listProjectionPlans(readDeps(db), UID);
    const order = list.map((p) => p.planId);

    // 带 scheduled 的 p1 排最前；其余按 due 日期升序：p4(12-08) → p3(12-11) → p2(12-15) → p5(12-19)
    expect(order[0]).toBe("p1");
    expect(order.slice(1)).toEqual(["p4", "p3", "p2", "p5"]);
  });

  it("投影面与账本折叠面字段级差异：投影带 status/三时间，旧折叠面没有", async () => {
    const db = testDb();
    seedBaseline(db);

    const ledger = await Ledger.open(db, UID);
    const ledgerView = todayView(ledger.readAll(), NOW, 0, { includePlanDetails: true });
    const ledgerP2 = ledgerView.plans.find((p) => p.planId === "p2")!;
    const projectionP2 = projectionById(db).get("p2")!;

    // 旧折叠面：只有 legacy scope/due，不显式四态与新三时间
    expect((ledgerP2 as { status?: unknown }).status).toBeUndefined();
    expect((ledgerP2 as { waitDate?: unknown }).waitDate).toBeUndefined();
    // 投影面：四态 + 等待日 + 截止日齐全
    expect(projectionP2.status).toBe("in_progress");
    expect(projectionP2.waitDate).toBe("2026-12-12");
    expect(projectionP2.dueDate).toBe("2026-12-15");
  });
});

describe("脏排序键读回兜底", () => {
  it("非法字符 / 超长 sort_key 按无分数索引处理：视图不带 sortKey、排序回落 planId 兜底、不崩、不回写库", () => {
    const db = testDb();
    seedBaseline(db);

    db.prepare("UPDATE plans SET sort_key = ? WHERE plan_id = ?").run("a0!", "p2");
    db.prepare("UPDATE plans SET sort_key = ? WHERE plan_id = ?").run("x".repeat(257), "p3");
    db.prepare("UPDATE plans SET sort_key = ? WHERE plan_id = ?").run("V", "p1");

    const list = listProjectionPlans(readDeps(db), UID);
    const byId = new Map(list.map((p) => [p.planId, p] as const));

    // 脏键不带上视图；合法键正常带出
    expect(byId.get("p2")!.sortKey).toBeUndefined();
    expect(byId.get("p3")!.sortKey).toBeUndefined();
    expect(byId.get("p1")!.sortKey).toBe("V");

    // 排序不被脏键带偏：仍按 scheduled → due → priority → planId 兜底
    expect(list.map((p) => p.planId)).toEqual(["p1", "p4", "p3", "p2", "p5"]);

    // 脏原值留在库里，读路径不回写
    const row2 = db.prepare("SELECT sort_key FROM plans WHERE plan_id = ?").get("p2") as {
      sort_key: string | null;
    };
    expect(row2.sort_key).toBe("a0!");
  });
});

describe("状态切换落账本", () => {
  it("切到完成：账本恰好一条 status 事件，plan 快照条数不变、void 不新增，投影同步 done", async () => {
    const db = testDb();
    seedBaseline(db);

    const planLedgerBefore = (
      db.prepare("SELECT COUNT(*) AS n FROM ledger_entries WHERE kind = 'plan'").get() as { n: number }
    ).n;
    const voidBefore = (
      db.prepare("SELECT COUNT(*) AS n FROM ledger_entries WHERE kind = 'void'").get() as { n: number }
    ).n;
    const statusBefore = (
      db.prepare("SELECT COUNT(*) AS n FROM ledger_entries WHERE kind = 'status'").get() as { n: number }
    ).n;

    await setPlanStatus(writeDeps(db), { uid: UID, planId: "p2", status: "done" });

    const planLedgerAfter = (
      db.prepare("SELECT COUNT(*) AS n FROM ledger_entries WHERE kind = 'plan'").get() as { n: number }
    ).n;
    const voidAfter = (
      db.prepare("SELECT COUNT(*) AS n FROM ledger_entries WHERE kind = 'void'").get() as { n: number }
    ).n;
    const statusAfter = (
      db.prepare("SELECT COUNT(*) AS n FROM ledger_entries WHERE kind = 'status'").get() as { n: number }
    ).n;
    expect(planLedgerAfter - planLedgerBefore).toBe(0); // 不再追加计划快照
    expect(voidAfter - voidBefore).toBe(0); // 不再作废旧版本
    expect(statusAfter - statusBefore).toBe(1); // 恰好一条状态迁移事件

    const byId = projectionById(db);
    expect(byId.get("p2")!.status).toBe("done");
    expect(byId.get("p2")!.done).toBe(true);

    // 投影每条都能在存活账本 plan 记录里找到对应版本（投影不超前账本）
    const ledger = await Ledger.open(db, UID);
    const livePlanIds = new Set(
      ledger
        .activeRecords()
        .filter((r) => r.kind === "plan")
        .map((r) => (r as { planId: string }).planId),
    );
    for (const row of db.prepare("SELECT plan_id FROM plans WHERE uid = ?").all(UID) as { plan_id: string }[]) {
      expect(livePlanIds.has(row.plan_id)).toBe(true);
    }

    // 重建后状态不丢（账本快照可回放）
    rebuildPlans(db, UID);
    expect(projectionById(db).get("p2")!.status).toBe("done");
  });

  it("终态不可回退：完成/放弃再改状态被拒，账本不留半截事件", async () => {
    const db = testDb();
    seedBaseline(db);

    await expect(setPlanStatus(writeDeps(db), { uid: UID, planId: "p4", status: "in_progress" })).rejects.toThrow(
      /终态/,
    );
    await expect(setPlanStatus(writeDeps(db), { uid: UID, planId: "p5", status: "todo" })).rejects.toThrow(/终态/);

    // 放弃必须带原因
    await expect(setPlanStatus(writeDeps(db), { uid: UID, planId: "p1", dropped: true })).rejects.toThrow(/原因/);

    // 被拒的两次回退与一次缺原因放弃：账本不留任何 status 事件
    const statusCount = (
      db.prepare("SELECT COUNT(*) AS n FROM ledger_entries WHERE kind = 'status'").get() as { n: number }
    ).n;
    expect(statusCount).toBe(0);
  });

  it("放弃：status 事件带 dropped 标记与原因，投影同步", async () => {
    const db = testDb();
    seedBaseline(db);

    await setPlanStatus(writeDeps(db), { uid: UID, planId: "p1", dropped: true, dropReason: "排不进时间" });

    const p1 = projectionById(db).get("p1")!;
    expect(p1.dropped).toBe(true);
    expect(p1.dropReason).toBe("排不进时间");

    const ledger = await Ledger.open(db, UID);
    const statusEvt = ledger
      .activeRecords()
      .filter((r) => r.kind === "status")
      .find((r) => (r as { planId: string }).planId === "p1")!;
    expect((statusEvt as { dropped?: boolean }).dropped).toBe(true);
    expect((statusEvt as { reason?: string }).reason).toBe("排不进时间");
  });
});

describe("三时间编辑落账本", () => {
  it("改截止日+时分：投影与账本胜出版本同步；重建后保留", async () => {
    const db = testDb();
    seedBaseline(db);

    await updatePlanTimes(writeDeps(db), {
      uid: UID,
      planId: "p1",
      times: { due: { date: "2026-12-25", time: "18:00" } },
    });

    const p1 = projectionById(db).get("p1")!;
    expect(p1.dueDate).toBe("2026-12-25");
    expect(p1.dueTime).toBe("18:00");

    const ledger = await Ledger.open(db, UID);
    const winner = ledger
      .activeRecords()
      .filter((r) => r.kind === "plan")
      .find((r) => (r as { planId: string }).planId === "p1")!;
    expect((winner as { dueDate?: string }).dueDate).toBe("2026-12-25");
    expect((winner as { dueTime?: string }).dueTime).toBe("18:00");

    rebuildPlans(db, UID);
    const rebuilt = projectionById(db).get("p1")!;
    expect(rebuilt.dueDate).toBe("2026-12-25");
    expect(rebuilt.dueTime).toBe("18:00");
  });

  it("裸时分（没日期）被拒，投影不变", async () => {
    const db = testDb();
    seedBaseline(db);

    await expect(
      updatePlanTimes(writeDeps(db), { uid: UID, planId: "p1", times: { wait: { time: "09:00" } } }),
    ).rejects.toThrow(/日期|时间/);

    expect(projectionById(db).get("p1")!.waitDate).toBeUndefined();
  });
});
