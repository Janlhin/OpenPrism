// issue #11 · 清单/文件夹分组：任务可选归属一个清单；清单只存名字 + 排序，不承载状态。
// 链路：账本事件字段 → db.ts DDL/幂等迁移 → 投影列 → store/写路径 → HTTP 接口。
// 边界：分组只影响显示，不是第二个状态维度；删清单不级联删任务，归属计划回到未分组。

import { describe, expect, it } from "vitest";
import type { DatabaseSync } from "node:sqlite";
import { Ledger, insertLedgerRecord, type LedgerAppend, type LedgerRecord } from "../src/app/ledger";
import { rebuildPlans } from "../src/app/plan-store";
import { listProjectionPlans, type ProjectionPlanView } from "../src/app/plan-read";
import { setPlanContainer, type PlanWriteDeps } from "../src/app/plan-write";
import { createContainer, deleteContainer, listContainers, renameContainer } from "../src/app/plan-containers-store";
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
    randomUUID: () => "c-new",
    ledgerFor: async () => Ledger.open(db, UID),
  };
}

function readDeps(db: DatabaseSync) {
  return { db, now: () => NOW, today: TODAY };
}

/** 基线：c1 清单下两条（p1/p2），未分组一条（p3） */
function seedBaseline(db: DatabaseSync): void {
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
      dueDate: "2026-12-20",
      containerId: "c1",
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
      dueDate: "2026-12-15",
      containerId: "c1",
    },
    {
      kind: "plan",
      ts: NOW,
      source: "ui",
      planId: "p3",
      title: "买菜",
      scope: "deadline",
      due: "2026-12-18",
      status: "todo",
      dueDate: "2026-12-18",
    },
  ]);
  rebuildPlans(db, UID);
  createContainer({ db, now: () => NOW, randomUUID: () => "c1" }, UID, "家庭杂务");
}

function projectionById(db: DatabaseSync): Map<string, ProjectionPlanView> {
  return new Map(listProjectionPlans(readDeps(db), UID).map((p) => [p.planId, p] as const));
}

describe("清单归属落账本与投影", () => {
  it("带清单的计划读回 containerId 与清单名；未分组不带该段；账本行原样带回", async () => {
    const db = testDb();
    seedBaseline(db);

    const byId = projectionById(db);
    expect(byId.get("p1")!.containerId).toBe("c1");
    expect(byId.get("p1")!.containerName).toBe("家庭杂务");
    expect(byId.get("p2")!.containerName).toBe("家庭杂务");
    expect(byId.get("p3")!.containerId).toBeUndefined();
    expect(byId.get("p3")!.containerName).toBeUndefined();

    // 账本事件字段原样带回（投影可由账本全量重建）
    const ledger = await Ledger.open(db, UID);
    const p1 = ledger.activeRecords().find((r) => r.kind === "plan" && (r as { planId: string }).planId === "p1")!;
    expect((p1 as { containerId?: string }).containerId).toBe("c1");
  });

  it("全量重建后清单归属不丢", () => {
    const db = testDb();
    seedBaseline(db);
    rebuildPlans(db, UID);
    const byId = projectionById(db);
    expect(byId.get("p1")!.containerId).toBe("c1");
    expect(byId.get("p2")!.containerName).toBe("家庭杂务");
  });

  it("清单列表附计划数；重命名只改名字，归属计划不动", () => {
    const db = testDb();
    seedBaseline(db);

    const containers = listContainers(db, UID);
    expect(containers).toEqual([{ containerId: "c1", name: "家庭杂务", sortKey: "", planCount: 2 }]);

    renameContainer({ db, now: () => NOW, randomUUID: () => "c1" }, UID, "c1", "家事清单");
    const renamed = listContainers(db, UID);
    expect(renamed[0]!.name).toBe("家事清单");
    expect(projectionById(db).get("p1")!.containerName).toBe("家事清单");
  });
});

describe("删清单不删任务", () => {
  it("删除清单后归属计划保留、containerId 置空回到未分组，计划总数不变", () => {
    const db = testDb();
    seedBaseline(db);

    const before = (db.prepare("SELECT COUNT(*) AS n FROM plans WHERE uid = ?").get(UID) as { n: number }).n;
    deleteContainer({ db, now: () => NOW, randomUUID: () => "c1" }, UID, "c1");
    const after = (db.prepare("SELECT COUNT(*) AS n FROM plans WHERE uid = ?").get(UID) as { n: number }).n;

    expect(after).toBe(before); // 没有级联删任务
    const byId = projectionById(db);
    expect(byId.get("p1")!.containerId).toBeUndefined();
    expect(byId.get("p2")!.containerId).toBeUndefined();
    expect(byId.get("p3")!.containerId).toBeUndefined();
    expect(byId.get("p1")!.title).toBe("写周报"); // 任务本体还在
  });
});

describe("调整归属写路径", () => {
  it("移入既有清单落账本修订版本；置空回到未分组", async () => {
    const db = testDb();
    seedBaseline(db);

    // p3 移入 c1
    await setPlanContainer(writeDeps(db), { uid: UID, planId: "p3", containerId: "c1" });
    expect(projectionById(db).get("p3")!.containerId).toBe("c1");

    // p1 置空 = 未分组
    await setPlanContainer(writeDeps(db), { uid: UID, planId: "p1", containerId: null });
    expect(projectionById(db).get("p1")!.containerId).toBeUndefined();

    rebuildPlans(db, UID);
    expect(projectionById(db).get("p2")!.containerId).toBe("c1");
  });

  it("归属到不存在的清单被拒，账本不留半截事件", async () => {
    const db = testDb();
    seedBaseline(db);

    await expect(setPlanContainer(writeDeps(db), { uid: UID, planId: "p3", containerId: "ghost" })).rejects.toThrow(
      /清单/,
    );

    expect(projectionById(db).get("p3")!.containerId).toBeUndefined();
    const planCount = (
      db.prepare("SELECT COUNT(*) AS n FROM ledger_entries WHERE kind = 'plan'").get() as { n: number }
    ).n;
    expect(planCount).toBe(3); // 被拒未追加修订版本
  });

  it("调整不存在的计划被拒", async () => {
    const db = testDb();
    seedBaseline(db);
    await expect(setPlanContainer(writeDeps(db), { uid: UID, planId: "nope", containerId: "c1" })).rejects.toThrow(
      /不存在/,
    );
  });
});
