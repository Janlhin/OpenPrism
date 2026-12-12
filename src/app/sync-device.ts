// 设备日志同步服务（2026-12-12）：接收远端设备带来的事件落进本机设备日志目录，
// 再把全部设备日志归并重放进账本、重建投影。日志目录沿用既有数据目录约定：
// <dataRoot>/sync/ledger/<dev>.jsonl，不新增根目录顶层条目。

import { readdirSync } from "node:fs";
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
  constructor(private deps: { db: DatabaseSync; dataRoot: string }) {}

  private ledgerDir(): string {
    return join(this.deps.dataRoot, "sync", "ledger");
  }

  /** 接收一台设备的新事件：追加到它自己的日志，再全量归并重放账本与投影 */
  async ingest(uid: string, dev: string, entries: SyncEntry[]): Promise<DeviceSyncOutcome> {
    const ledger = SyncLedger.open(this.ledgerDir(), dev);
    for (const entry of entries) await ledger.appendRaw(entry);

    const groups: SyncEntry[][] = [];
    let skipped = 0;
    let names: string[] = [];
    try {
      names = readdirSync(this.ledgerDir()).filter((name) => name.endsWith(".jsonl"));
    } catch {
      // 目录尚未创建：按无设备日志处理
    }
    for (const name of names) {
      const result = readLedgerEntriesWithResult(join(this.ledgerDir(), name));
      groups.push(result.entries);
      skipped += result.skipped;
    }

    const rebuilt = await replayAndRebuild(this.deps.db, uid, mergeEntries(groups));
    return { upserted: rebuilt.upserted, orphanVoids: rebuilt.orphanVoids, skipped };
  }
}
