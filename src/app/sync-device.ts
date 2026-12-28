// 设备日志同步服务（2026-12-12）：接收远端设备带来的事件落进本机设备日志目录，
// 再把全部设备日志归并重放进账本、重建投影。日志目录沿用既有数据目录约定：
// <dataRoot>/sync/ledger/<uid>/<dev>.jsonl。旧目录下的日志没有用户标识，不能猜测归属。

import { existsSync, readdirSync } from "node:fs";
import type { Ledger } from "./ledger";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { mergeEntries } from "./sync-merge";
import { readLedgerEntriesWithResult, SyncLedger, type SyncEntry } from "./sync-log";
import { replayAndRebuild, type OrphanVoid } from "./sync-replay";

export interface DeviceSyncOutcome {
  /** 重建后投影 upserted 条目数（rebuildPlans 口径） */
  upserted: number;
  orphanVoids: OrphanVoid[];
  /** 各设备日志里被隔离跳过的坏行总数 */
  skipped: number;
}

export class DeviceSync {
  private queue: Promise<void> = Promise.resolve();
  constructor(private deps: { db: DatabaseSync; dataRoot: string; ledgerFor: (uid: string) => Promise<Ledger> }) {}

  /** 接收一台设备的新事件：追加到它自己的日志，再全量归并重放账本与投影 */
  async ingest(uid: string, dev: string, entries: SyncEntry[]): Promise<DeviceSyncOutcome> {
    // plans 的主键跨用户唯一，归属检查、文件追加和重放必须串行完成。
    const result = this.queue.then(() => this.apply(uid, dev, entries));
    this.queue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private async apply(uid: string, dev: string, entries: SyncEntry[]): Promise<DeviceSyncOutcome> {
    const { db, dataRoot, ledgerFor } = this.deps;
    const dir = join(dataRoot, "sync", "ledger", uid);
    const ledger = SyncLedger.open(dir, dev);
    const groups: SyncEntry[][] = [];
    let skipped = 0;
    const names = existsSync(dir) ? readdirSync(dir).filter((name) => name.endsWith(".jsonl")) : [];
    for (const name of names) {
      const result = readLedgerEntriesWithResult(join(dir, name));
      groups.push(result.entries);
      skipped += result.skipped;
    }

    // 重启时磁盘可能有尚未落账的记录；重放前也要核对这些计划的归属。
    const merged = mergeEntries([...groups, entries]);
    const owner = db.prepare("SELECT uid FROM plans WHERE plan_id = ?");
    for (const id of new Set(merged.map((entry) => entry.plan_id))) {
      const row = owner.get(id);
      if (row && row.uid !== uid) throw new Error("计划标识冲突");
    }
    // 旧版入库的出处可能还没有分用户日志。不能把另一计划误当成重试而静默丢弃。
    const active = await ledgerFor(uid);
    const incoming = new Map(merged.map((entry) => [`${entry.dev}::${entry.seq}`, entry]));
    for (const row of active.readAll()) {
      if (row.sourceDev === undefined || row.sourceSeq === undefined) continue;
      const entry = incoming.get(`${row.sourceDev}::${row.sourceSeq}`);
      if (!entry) continue;
      if (
        row.ts !== entry.ts ||
        (entry.op === "void" ? row.kind !== "void" : row.kind !== "plan" || row.planId !== entry.plan_id)
      ) {
        throw new Error("设备序号与旧账本冲突，需核对原始记录");
      }
    }
    await ledger.appendRawBatch(entries);
    const rebuilt = await replayAndRebuild(db, uid, merged, active);
    return { upserted: rebuilt.upserted, orphanVoids: rebuilt.orphanVoids, skipped };
  }
}
