// 日志重放：同一组日志重放两次输出逐字节一致；void 后被撤销条目消失或正确回退；
// 落库走既有账本追加与全量重建通道，投影丢失后可从日志重建回来。

import { describe, expect, it } from "vitest";
import type { DatabaseSync } from "node:sqlite";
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

    await replayToLedger(db, uid, entries);
    const firstPass = readPlans(db, uid);
    expect(firstPass.map((row) => row.planId)).toEqual(["p1", "p2"]);

    // 模拟投影丢失：整表清空后由账本全量重建投影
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
});
