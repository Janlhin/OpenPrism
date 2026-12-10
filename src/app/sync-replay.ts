// 日志 → 当前态投影的重放：先归并多份日志，再把行折叠成既有账本记录形态，
// 复用账本折叠函数得到投影行。纯重放不碰库、不读时钟。
// 可选落库入口只走既有账本追加通道与全量重建通道，不绕过账本直接改投影表。

import type { DatabaseSync } from "node:sqlite";
import { Ledger, type LedgerAppend, type LedgerRecord, type PlanRecord } from "./ledger";
import { projectPlans, type PlanRow } from "./plan-project";
import { rebuildPlans } from "./plan-store";
import { mergeEntries } from "./sync-merge";
import { isVoidPatch, type SyncEntry, type SyncPlanPatch } from "./sync-log";

/** 日志行 → 账本记录：append/patch 按归并顺序折叠成计划版本；void 落成作废记录指向原行 */
function toRecords(entries: SyncEntry[]): LedgerRecord[] {
  // 每条原行在归并序里的内部序号：void 用它定位被指向的原行
  const replaySeq = new Map<string, number>();
  entries.forEach((entry, index) => replaySeq.set(`${entry.dev}::${entry.seq}`, index));

  const versions = new Map<string, PlanRecord[]>();
  const voids: LedgerRecord[] = [];

  for (const entry of entries) {
    const seq = replaySeq.get(`${entry.dev}::${entry.seq}`) ?? -1;
    if (isVoidPatch(entry.patch)) {
      const targetSeq = replaySeq.get(`${entry.patch.target_dev}::${entry.patch.target_seq}`) ?? -1;
      voids.push({
        kind: "void",
        source: "ui",
        seq,
        ts: entry.ts,
        targetSeq,
        ...(entry.patch.reason !== undefined ? { reason: entry.patch.reason } : {}),
      });
      continue;
    }
    const patch = entry.patch as SyncPlanPatch;
    const prevVersions = versions.get(entry.plan_id) ?? [];
    const prevSnapshot = prevVersions[prevVersions.length - 1];
    const snapshot: PlanRecord = {
      ...prevSnapshot,
      ...patch,
      kind: "plan",
      planId: entry.plan_id,
      seq,
      ts: entry.ts,
      source: "ui",
    };
    prevVersions.push(snapshot);
    versions.set(entry.plan_id, prevVersions);
  }

  return [...[...versions.values()].flat(), ...voids];
}

/**
 * 纯重放：归并多份日志后折叠出当前态投影行。
 * 同一组日志重放多少次结果逐字节一致；不依赖文件读取顺序、当前时钟或本机已有状态。
 */
export function replayPlans(entries: SyncEntry[]): PlanRow[] {
  const merged = mergeEntries([entries]);
  return projectPlans(toRecords(merged));
}

/**
 * 可选落库入口：日志逐条走既有账本追加通道写入账本。
 * 只追加账本行，投影由后续重建通道派生；不直接改投影表。
 */
export async function replayToLedger(db: DatabaseSync, uid: string, entries: SyncEntry[]): Promise<LedgerRecord[]> {
  const ledger = await Ledger.open(db, uid);
  const records: LedgerRecord[] = [];
  for (const record of toRecords(mergeEntries([entries]))) {
    records.push(await ledger.append(record as LedgerAppend, record.ts));
  }
  return records;
}

/**
 * 落库并全量重建：先把日志写入账本，再按账本折叠结果整表对齐投影。
 * 库整个删掉后可从日志重建回来；重建前后投影逐行相等。
 */
export async function replayAndRebuild(
  db: DatabaseSync,
  uid: string,
  entries: SyncEntry[],
): Promise<{ deleted: number; upserted: number }> {
  await replayToLedger(db, uid, entries);
  return rebuildPlans(db, uid);
}
