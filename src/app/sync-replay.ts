// 日志 → 当前态投影的重放：先归并多份日志，再把行折叠成既有账本记录形态，
// 复用账本折叠函数得到投影行。纯重放不碰库、不读时钟。
// 可选落库入口只走既有账本追加通道与全量重建通道，不绕过账本直接改投影表。

import type { DatabaseSync } from "node:sqlite";
import { Ledger, type LedgerAppend, type LedgerRecord, type PlanRecord } from "./ledger";
import { projectPlans, type PlanRow } from "./plan-project";
import { rebuildPlans } from "./plan-store";
import { mergeEntries } from "./sync-merge";
import { isVoidPatch, type SyncEntry, type SyncPlanPatch } from "./sync-log";

/** 找不到目标的 void 记录：目标行不在归并序里，落账时 targetSeq 记 -1，单列出来便于观测 */
export interface OrphanVoid {
  dev: string;
  seq: number;
  targetDev: string;
  targetSeq: number;
}

interface PendingPlan {
  kind: "plan";
  origin: string;
  ts: number;
  plan: PlanRecord;
}

interface PendingVoid {
  kind: "void";
  origin: string;
  ts: number;
  targetOrigin: string;
  reason?: string;
}

type PendingItem = PendingPlan | PendingVoid;

function originOf(entry: SyncEntry): string {
  return `${entry.dev}::${entry.seq}`;
}

/**
 * 归并序里的待落账条目：plan 按顺序折叠成版本快照；void 记录目标出处。
 * 找不到目标出处的 void 收入 orphanVoids，不静默吞掉。
 */
function buildPending(entries: SyncEntry[]): { pending: PendingItem[]; orphanVoids: OrphanVoid[] } {
  const merged = mergeEntries([entries]);
  const originIndex = new Map<string, number>();
  merged.forEach((entry, index) => originIndex.set(originOf(entry), index));

  const versions = new Map<string, PlanRecord[]>();
  const pending: PendingItem[] = [];
  const orphanVoids: OrphanVoid[] = [];

  for (const entry of merged) {
    const origin = originOf(entry);
    if (isVoidPatch(entry.patch)) {
      const targetOrigin = `${entry.patch.target_dev}::${entry.patch.target_seq}`;
      if (!originIndex.has(targetOrigin)) {
        orphanVoids.push({
          dev: entry.dev,
          seq: entry.seq,
          targetDev: entry.patch.target_dev,
          targetSeq: entry.patch.target_seq,
        });
      }
      pending.push({
        kind: "void",
        origin,
        ts: entry.ts,
        targetOrigin,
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
      seq: -1,
      ts: entry.ts,
      source: "ui",
    };
    prevVersions.push(snapshot);
    versions.set(entry.plan_id, prevVersions);
    pending.push({ kind: "plan", origin, ts: entry.ts, plan: snapshot });
  }

  return { pending, orphanVoids };
}

/** 纯重放用：待落账条目 → 账本记录（内部序号按归并序编号，仅供本地折叠，不落账） */
function toRecords(entries: SyncEntry[]): LedgerRecord[] {
  const { pending } = buildPending(entries);
  const seqByOrigin = new Map<string, number>();
  pending.forEach((item, index) => seqByOrigin.set(item.origin, index));

  return pending.map((item) => {
    if (item.kind === "void") {
      const targetSeq = seqByOrigin.get(item.targetOrigin) ?? -1;
      return {
        kind: "void",
        source: "ui",
        seq: seqByOrigin.get(item.origin) ?? -1,
        ts: item.ts,
        targetSeq,
        ...(item.reason !== undefined ? { reason: item.reason } : {}),
      } as LedgerRecord;
    }
    return { ...item.plan, seq: seqByOrigin.get(item.origin) ?? -1 } as LedgerRecord;
  });
}

/** 纯重放：归并多份日志后折叠出当前态投影行。 */
export function replayPlans(entries: SyncEntry[]): PlanRow[] {
  return projectPlans(toRecords(entries));
}

export interface ReplayOutcome {
  records: LedgerRecord[];
  orphanVoids: OrphanVoid[];
}

/**
 * 可选落库入口：日志逐条走既有账本追加通道写入账本。
 * 编号对齐：先按归并序追加全部计划版本，记录「出处 → 账本真实 seq」映射，
 * 再追加 void 行并按映射回填真实目标 seq；不依赖追加顺序碰巧对上。
 * 投影由后续重建通道派生，不直接改投影表。
 */
export async function replayToLedger(db: DatabaseSync, uid: string, entries: SyncEntry[]): Promise<ReplayOutcome> {
  const { pending, orphanVoids } = buildPending(entries);
  const ledger = await Ledger.open(db, uid);
  const realSeq = new Map<string, number>();
  const records: LedgerRecord[] = [];

  // 第一遍：计划版本先落账，占住账本真实 seq
  for (const item of pending) {
    if (item.kind !== "plan") continue;
    const appended = await ledger.append(item.plan as LedgerAppend, item.ts);
    realSeq.set(item.origin, appended.seq);
    records.push(appended);
  }

  // 第二遍：void 按映射回填真实目标 seq；目标出处缺失记 -1（已计入 orphanVoids）
  for (const item of pending) {
    if (item.kind !== "void") continue;
    const targetReal = realSeq.get(item.targetOrigin) ?? -1;
    const appended = await ledger.append(
      {
        kind: "void",
        source: "ui",
        targetSeq: targetReal,
        ...(item.reason !== undefined ? { reason: item.reason } : {}),
      },
      item.ts,
    );
    realSeq.set(item.origin, appended.seq);
    records.push(appended);
  }

  return { records, orphanVoids };
}

/**
 * 落库并全量重建：先把日志写入账本，再按账本折叠结果整表对齐投影。
 * 库整个删掉后可从日志重建回来；重建前后投影逐行相等。
 */
export async function replayAndRebuild(
  db: DatabaseSync,
  uid: string,
  entries: SyncEntry[],
): Promise<{ deleted: number; upserted: number; orphanVoids: OrphanVoid[] }> {
  const { orphanVoids } = await replayToLedger(db, uid, entries);
  const rebuilt = rebuildPlans(db, uid);
  return { ...rebuilt, orphanVoids };
}
