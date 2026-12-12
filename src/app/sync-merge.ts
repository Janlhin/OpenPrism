// 多份设备日志的归并纯函数：扁平化 → 按 (dev, seq) 去重 → 按 (ts, dev, seq) 稳定排序。
// 确定性纪律：不读时钟、不读环境变量、不碰文件；同一份输入多次调用结果逐字节一致，
// 与各组日志的喂入顺序无关。

import type { SyncEntry } from "./sync-log";

/** 归并键比较：先比时间（数值），相同再比设备标识（字典序），最后比序号（数值） */
function compareEntries(a: SyncEntry, b: SyncEntry): number {
  if (a.ts !== b.ts) return a.ts < b.ts ? -1 : 1;
  if (a.dev !== b.dev) return a.dev < b.dev ? -1 : 1;
  return a.seq - b.seq;
}

/** 去重键：同设备同序号只保留一条 */
function dedupeKey(entry: SyncEntry): string {
  return `${entry.dev}::${entry.seq}`;
}

/**
 * 归并多份日志。
 * - 同一设备同一序号重复出现只保留一条（重复推送同一份日志不产生重复状态）；
 * - 输出顺序完全由 (ts, dev, seq) 决定，不依赖输入顺序；
 * - 过程不改写、不删除任何已存在的行。
 */
export function mergeEntries(groups: readonly (readonly SyncEntry[])[]): SyncEntry[] {
  const seen = new Set<string>();
  const merged: SyncEntry[] = [];
  for (const group of groups) {
    for (const entry of group) {
      const key = dedupeKey(entry);
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push(entry);
    }
  }
  return merged.sort(compareEntries);
}
