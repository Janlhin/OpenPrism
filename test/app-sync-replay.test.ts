// 日志重放：同一组日志重放两次输出逐字节一致；void 后被撤销条目消失或正确回退；
// 跨批次 void 命中第一批落账的正确目标（不是 orphan、不是 -1、不误伤别的任务）；
// 落库走既有账本追加与全量重建通道，投影丢失后可从日志重建回来。

import { describe, expect, it } from "vitest";
import type { DatabaseSync } from "node:sqlite";
import { Ledger } from "../src/app/ledger";
import { type PlanRow } from "../src/app/plan-project";
import { rebuildPlans } from "../src/app/plan-store";
import { replayAndRebuild, replayPlans, replayToLedger } from "../src/app/sync-replay";
import type { SyncEntry } from "../src/app/sync-log";
import { testDb } from "./helpers-db";

const BASE_TS = 1_700_000_000_000;

function append(dev: string, seq: number, planId: string, patch: SyncEntry["patch"], ts: number): SyncEntry {
  return { dev, seq, ts, op: "append", plan_id: planId, patch };
}

function patchRow(dev: string, seq: number, planId: string, patch: SyncEntry["patch"], ts: number): SyncEntry {
  return { dev, seq, ts, op: "patch", plan_id: planId, patch };
}

function voidRow(
  dev: string,
  seq: number,
  targetDev: string,
  targetSeq: number,
  planId: string,
  ts: number,
): SyncEntry {
  return {
    dev,
    seq,
    ts,
    op: "void",
    plan_id: planId,
    patch: { target_dev: targetDev, target_seq: targetSeq },
  };
}

interface PlanDbRow {
  plan_id: string;
  title: string;
  status: string;
  dropped: number;
  tz: string;
  ledger_seq: number;
  created_ts: number;
  updated_ts: number;
}

function readPlans(db: DatabaseSync, uid: string): PlanRow[] {
  const rows = db.prepare("SELECT * FROM plans WHERE uid = ? ORDER BY plan_id").all(uid) as unknown as PlanDbRow[];
  return rows.map((row) => ({
    planId: row.plan_id,
    uid,
    title: row.title,
    status: row.status as PlanRow["status"],
    dropped: row.dropped,
    tz: row.tz,
    ledgerSeq: row.ledger_seq,
    createdTs: row.created_ts,
    updatedTs: row.updated_ts,
  }));
}

describe("replayPlans 纯重放", () => {
  it("同一组日志重放两次，JSON 序列化结果严格相等（逐字节一致）", () => {
    const entries = [
      append("desktop-a1b2", 1, "p1", { title: "晨跑", scope: "day" }, BASE_TS + 100),
      patchRow("phone", 1, "p2", { title: "夜读", scope: "week" }, BASE_TS + 200),
      patchRow("desktop-a1b2", 2, "p1", { status: "done" }, BASE_TS + 300),
      append("phone", 2, "p3", { title: "周报", scope: "month" }, BASE_TS + 400),
    ];

    const first = JSON.stringify(replayPlans(entries));
    const second = JSON.stringify(replayPlans(entries));
    expect(second).toBe(first);
  });

  it("void 掉一条后：整条作废的条目不出现在投影里", () => {
    const entries = [
      append("desktop-a1b2", 1, "p1", { title: "晨跑", scope: "day" }, BASE_TS + 100),
      append("phone", 1, "p2", { title: "夜读", scope: "week" }, BASE_TS + 200),
      voidRow("desktop-a1b2", 2, "desktop-a1b2", 1, "p1", BASE_TS + 300),
    ];

    const rows = replayPlans(entries);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.planId).toBe("p2");
  });

  it("void 最新版本后：投影回落到上一存活版本", () => {
    const entries = [
      append("desktop-a1b2", 1, "p1", { title: "初版", scope: "day" }, BASE_TS + 100),
      patchRow("desktop-a1b2", 2, "p1", { title: "修订版" }, BASE_TS + 200),
      voidRow("desktop-a1b2", 3, "desktop-a1b2", 2, "p1", BASE_TS + 300),
    ];

    const rows = replayPlans(entries);
    expect(rows).toHaveLength(1);
    expect(rows[0]!).toMatchObject({ title: "初版", ledgerSeq: 0 });
  });
});

describe("日志落库与重建", () => {
  it("日志经账本追加通道写入，全量重建后投影与纯重放一致；清空投影后可从日志重建回来", async () => {
    const db = testDb();
    const uid = "u1";
    const entries = [
      append("desktop-a1b2", 1, "p1", { title: "晨跑", scope: "day" }, BASE_TS + 100),
      patchRow("desktop-a1b2", 2, "p1", { status: "done" }, BASE_TS + 200),
      append("phone", 1, "p2", { title: "夜读", scope: "week" }, BASE_TS + 300),
    ];

    const outcome = await replayToLedger(db, uid, entries);
    expect(outcome.orphanVoids).toEqual([]);
    const firstPass = readPlans(db, uid);
    expect(firstPass.map((row) => row.planId)).toEqual(["p1", "p2"]);

    db.prepare("DELETE FROM plans").run();
    const rebuilt = rebuildPlans(db, uid);
    const afterRebuild = readPlans(db, uid);

    expect(rebuilt.upserted).toBe(firstPass.length);
    expect(afterRebuild).toEqual(firstPass);
  });

  it("replayAndRebuild：空库从日志落账并重建投影，写入行数与存活条目一致", async () => {
    const db = testDb();
    const uid = "u1";
    const entries = [
      append("desktop-a1b2", 1, "p1", { title: "晨跑", scope: "day" }, BASE_TS + 100),
      append("phone", 1, "p2", { title: "夜读", scope: "week" }, BASE_TS + 200),
      voidRow("phone", 2, "phone", 1, "p2", BASE_TS + 300),
    ];

    const rebuilt = await replayAndRebuild(db, uid, entries);
    const rows = readPlans(db, uid);
    expect(rebuilt.upserted).toBe(1);
    expect(rows.map((row) => row.planId)).toEqual(["p1"]);
  });

  it("交错场景：void 指向 p1 修订版，p1 回初版、p2 存活，不误伤 p2", async () => {
    const db = testDb();
    const uid = "u1";
    const entries = [
      append("desktop-a1b2", 1, "p1", { title: "初版", scope: "day" }, BASE_TS + 100),
      append("phone", 1, "p2", { title: "夜读", scope: "week" }, BASE_TS + 200),
      patchRow("desktop-a1b2", 2, "p1", { title: "修订版" }, BASE_TS + 300),
      voidRow("desktop-a1b2", 3, "desktop-a1b2", 2, "p1", BASE_TS + 400),
    ];

    await replayAndRebuild(db, uid, entries);
    const rows = readPlans(db, uid);
    const byId = new Map(rows.map((row) => [row.planId, row]));

    expect(byId.has("p2")).toBe(true);
    expect(byId.get("p2")!.title).toBe("夜读");
    expect(byId.get("p1")!.title).toBe("初版");

    const voidEntry = db.prepare("SELECT target_seq FROM ledger_entries WHERE kind = 'void' AND uid = ?").get(uid) as {
      target_seq: number;
    };
    const p2Seq = db
      .prepare("SELECT seq FROM ledger_entries WHERE kind = 'plan' AND plan_id = 'p2' AND uid = ?")
      .get(uid) as { seq: number };
    expect(voidEntry.target_seq).not.toBe(p2Seq.seq);
  });

  it("账本已有历史行时二次重放：void 仍指向正确目标，既有计划不误伤", async () => {
    const db = testDb();
    const uid = "u1";
    const history = await Ledger.open(db, uid);
    await history.append({ kind: "plan", source: "ui", planId: "p0", title: "既有计划", scope: "day" }, 500);

    const entries = [
      append("desktop-a1b2", 1, "p1", { title: "初版", scope: "day" }, BASE_TS + 100),
      append("phone", 1, "p2", { title: "夜读", scope: "week" }, BASE_TS + 200),
      patchRow("desktop-a1b2", 2, "p1", { title: "修订版" }, BASE_TS + 300),
      voidRow("desktop-a1b2", 3, "desktop-a1b2", 2, "p1", BASE_TS + 400),
    ];

    await replayAndRebuild(db, uid, entries);
    const rows = readPlans(db, uid);
    const byId = new Map(rows.map((row) => [row.planId, row]));

    expect(byId.get("p0")!.title).toBe("既有计划");
    expect(byId.get("p2")!.title).toBe("夜读");
    expect(byId.get("p1")!.title).toBe("初版");
  });

  it("void 目标不在归并序：计入 orphanVoids，目标 seq 记 -1，不误伤任何计划", async () => {
    const db = testDb();
    const uid = "u1";
    const entries = [
      append("desktop-a1b2", 1, "p1", { title: "晨跑", scope: "day" }, BASE_TS + 100),
      voidRow("phone", 1, "ghost", 99, "p1", BASE_TS + 200),
    ];

    const outcome = await replayToLedger(db, uid, entries);
    expect(outcome.orphanVoids).toHaveLength(1);
    expect(outcome.orphanVoids[0]!).toMatchObject({ targetDev: "ghost", targetSeq: 99 });

    const voidEntry = db.prepare("SELECT target_seq FROM ledger_entries WHERE kind = 'void' AND uid = ?").get(uid) as {
      target_seq: number;
    };
    expect(voidEntry.target_seq).toBe(-1);

    const rows = readPlans(db, uid);
    expect(rows.map((row) => row.planId)).toEqual(["p1"]);
  });
});

describe("跨批次增量闭环", () => {
  it("第一批落账、第二批作废命中第一批目标：非 orphan、非 -1、不误伤 p2；重复回放不重复落账", async () => {
    const db = testDb();
    const uid = "u1";

    const round1 = [
      append("desktop-a1b2", 1, "p1", { title: "晨跑", scope: "day" }, BASE_TS + 100),
      append("phone", 1, "p2", { title: "夜读", scope: "week" }, BASE_TS + 200),
    ];
    await replayAndRebuild(db, uid, round1);

    // 第一批落账行持久化了来源设备 + 来源序号
    const p1Persisted = db
      .prepare("SELECT source_dev, source_seq FROM ledger_entries WHERE kind = 'plan' AND plan_id = 'p1' AND uid = ?")
      .get(uid) as { source_dev: string; source_seq: number };
    expect(p1Persisted.source_dev).toBe("desktop-a1b2");
    expect(p1Persisted.source_seq).toBe(1);

    const round2 = [voidRow("phone", 2, "desktop-a1b2", 1, "p1", BASE_TS + 300)];
    const outcome = await replayAndRebuild(db, uid, round2);

    expect(outcome.orphanVoids).toEqual([]);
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

    const rows = readPlans(db, uid);
    expect(rows.map((row) => row.planId)).toEqual(["p2"]);

    // 重复回放同一批日志：出处已落账的行跳过，账本不重复追加
    await replayAndRebuild(db, uid, [...round1, ...round2]);
    const total = (db.prepare("SELECT COUNT(*) AS n FROM ledger_entries WHERE uid = ?").get(uid) as { n: number }).n;
    expect(total).toBe(3);
  });

  it("多轮增量：第二轮补计划与修订，第三轮再作废，投影逐轮收敛且无重复行", async () => {
    const db = testDb();
    const uid = "u1";

    await replayAndRebuild(db, uid, [append("desktop-a1b2", 1, "p1", { title: "初版", scope: "day" }, BASE_TS + 100)]);
    await replayAndRebuild(db, uid, [
      append("phone", 1, "p2", { title: "周报", scope: "month" }, BASE_TS + 200),
      patchRow("desktop-a1b2", 2, "p1", { title: "修订版" }, BASE_TS + 300),
    ]);
    const third = [voidRow("phone", 2, "desktop-a1b2", 2, "p1", BASE_TS + 400)];
    const outcome = await replayAndRebuild(db, uid, third);

    expect(outcome.orphanVoids).toEqual([]);
    const rows = readPlans(db, uid);
    const byId = new Map(rows.map((row) => [row.planId, row]));
    expect(byId.get("p1")!.title).toBe("初版");
    expect(byId.get("p2")!.title).toBe("周报");

    const total = (db.prepare("SELECT COUNT(*) AS n FROM ledger_entries WHERE uid = ?").get(uid) as { n: number }).n;
    expect(total).toBe(4); // 2 条 plan 版本 + 1 条 p2 + 1 条 void
  });
});
