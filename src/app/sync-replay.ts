// 日志 → 当前态投影的重放：先归并多份日志，再把行折叠成既有账本记录形态，
// 复用账本折叠函数得到投影行。纯重放不碰库、不读时钟。
// 可选落库入口只走既有账本追加通道与全量重建通道，不绕过账本直接改投影表。

import type { DatabaseSync } from "node:sqlite";
import { Ledger, type LedgerAppend, type LedgerRecord, type PlanRecord } from "./ledger";
import { projectPlans, type PlanRow } from "./plan-project";
import { rebuildPlans } from "./plan-store";
import { mergeEntries } from "./sync-merge";
import { isVoidPatch, type SyncEntry, type SyncPlanPatch } from "./sync-log";

/** 找不到目标的 void 记录：目标行不在账本出处映射里，落账时 targetSeq 记 -1，单列出来便于观测 */
export interface OrphanVoid {
  dev: string;
  seq: number;
  targetDev: string;
  targetSeq: number;
}

interface PendingPlan {
  kind: "plan";
  origin: string;
  originDev: string;
  originSeq: number;
  ts: number;
  plan: PlanRecord;
}

interface PendingVoid {
  kind: "void";
  origin: string;
  originDev: string;
  originSeq: number;
  ts: number;
  targetOrigin: string;
  targetDev: string;
  targetSeq: number;
  reason?: string;
}

type PendingItem = PendingPlan | PendingVoid;

function originKey(dev: string, seq: number): string {
  return `${dev}::${seq}`;
}

/**
 * 归并序里的待落账条目：plan 按顺序折叠成版本快照；void 记录目标出处。
 * 纯重放口径下目标出处不在本批 entries 里即记孤儿；落库口径再用既有账本行补全映射。
 * seedVersions 为既有账本行里的计划版本（按 planId 分组、按 seq 先后），跨批次修订在此续上快照。
 */
function buildPending(entries: SyncEntry[], seedVersions?: Map<string, PlanRecord[]>): { pending: PendingItem[] } {
  const merged = mergeEntries([entries]);
  const versions = new Map<string, PlanRecord[]>(seedVersions ?? []);
  const pending: PendingItem[] = [];

  for (const entry of merged) {
    const origin = originKey(entry.dev, entry.seq);
    if (isVoidPatch(entry.patch)) {
      const targetOrigin = originKey(entry.patch.target_dev, entry.patch.target_seq);
      pending.push({
        kind: "void",
        origin,
        originDev: entry.dev,
        originSeq: entry.seq,
        ts: entry.ts,
        targetOrigin,
        targetDev: entry.patch.target_dev,
        targetSeq: entry.patch.target_seq,
        ...(entry.patch.reason !== undefined ? { reason: entry.patch.reason } : {}),
      });
      continue;
    }
    const patch = entry.patch as SyncPlanPatch;
    const prevVersions = versions.get(entry.plan_id) ?? [];
    const prevSnapshot = prevVersions[prevVersions.length - 1];
    const snapshot = {
      ...prevSnapshot,
      ...patch,
      kind: "plan",
      planId: entry.plan_id,
      seq: -1,
      ts: entry.ts,
      source: "ui",
    } as PlanRecord;
    prevVersions.push(snapshot);
    versions.set(entry.plan_id, prevVersions);
    pending.push({ kind: "plan", origin, originDev: entry.dev, originSeq: entry.seq, ts: entry.ts, plan: snapshot });
  }

  return { pending };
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
 * 编号对齐：先按归并序追加计划版本，记录「出处 → 账本真实 seq」映射，
 * 再追加 void 行并按映射回填真实目标 seq；既有账本行先补全映射——跨批次 void 指向上一批
 * 落账的行，出处不在本批 entries 里，只靠本批映射会判成孤儿、target_seq=-1。
 * 出处已落账的行跳过不重复追加；投影由后续重建通道派生，不直接改投影表。
 */
export async function replayToLedger(
  db: DatabaseSync,
  uid: string,
  entries: SyncEntry[],
  active?: Ledger,
): Promise<ReplayOutcome> {
  const ledger = active ?? (await Ledger.open(db, uid));
  const realSeq = new Map<string, number>();
  const seedVersions = new Map<string, PlanRecord[]>();

  // 既有账本行：出处映射（来源设备 + 来源序号 → 账本真实 seq）与计划版本快照一并补全
  for (const row of ledger.readAll()) {
    if (row.sourceDev !== undefined && row.sourceSeq !== undefined) {
      realSeq.set(originKey(row.sourceDev, row.sourceSeq), row.seq);
    }
    if (row.kind === "plan") {
      const plan = row as LedgerRecord & PlanRecord;
      const versions = seedVersions.get(plan.planId) ?? [];
      versions.push(plan);
      seedVersions.set(plan.planId, versions);
    }
  }

  const { pending } = buildPending(entries, seedVersions);

  const records: LedgerRecord[] = [];
  for (const item of pending) {
    if (item.kind !== "plan" || realSeq.has(item.origin)) continue;
    const appended = await ledger.append(
      { ...item.plan, sourceDev: item.originDev, sourceSeq: item.originSeq } as LedgerAppend,
      item.ts,
    );
    realSeq.set(item.origin, appended.seq);
    records.push(appended);
  }

  const orphanVoids: OrphanVoid[] = [];
  for (const item of pending) {
    if (item.kind !== "void" || realSeq.has(item.origin)) continue;
    const targetReal = realSeq.get(item.targetOrigin) ?? -1;
    const appended = await ledger.append(
      {
        kind: "void",
        source: "ui",
        sourceDev: item.originDev,
        sourceSeq: item.originSeq,
        targetSeq: targetReal,
        ...(item.reason !== undefined ? { reason: item.reason } : {}),
      },
      item.ts,
    );
    realSeq.set(item.origin, appended.seq);
    records.push(appended);
    if (targetReal === -1) {
      orphanVoids.push({
        dev: item.originDev,
        seq: item.originSeq,
        targetDev: item.targetDev,
        targetSeq: item.targetSeq,
      });
    }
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
  active?: Ledger,
): Promise<{ deleted: number; upserted: number; orphanVoids: OrphanVoid[] }> {
  const { orphanVoids } = await replayToLedger(db, uid, entries, active);
  const rebuilt = rebuildPlans(db, uid);
  return { ...rebuilt, orphanVoids };
}
