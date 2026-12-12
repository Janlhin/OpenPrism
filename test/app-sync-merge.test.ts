// 归并纯函数：结果与各组喂入顺序无关（交换律）；同设备同序号去重；
// 输出顺序由 (ts, dev, seq) 完全确定。纯函数零 IO。

import { describe, expect, it } from "vitest";
import { mergeEntries } from "../src/app/sync-merge";
import type { SyncEntry } from "../src/app/sync-log";

const BASE_TS = 1_700_000_000_000;

function entry(dev: string, seq: number, ts: number, planId: string, patch: SyncEntry["patch"]): SyncEntry {
  return { dev, seq, ts, op: patch && "target_dev" in patch ? "void" : "append", plan_id: planId, patch };
}

describe("mergeEntries 归并", () => {
  it("交换两组日志的喂入顺序，归并结果完全相同（交换律）", () => {
    const deviceA = [
      entry("desktop-a1b2", 1, BASE_TS + 100, "p1", { title: "晨跑", scope: "day" }),
      entry("desktop-a1b2", 2, BASE_TS + 300, "p1", { status: "done" }),
    ];
    const deviceB = [
      entry("phone", 1, BASE_TS + 200, "p2", { title: "夜读", scope: "week" }),
      entry("phone", 2, BASE_TS + 400, "p2", { priority: "high" }),
    ];

    const left = mergeEntries([deviceA, deviceB]);
    const right = mergeEntries([deviceB, deviceA]);

    expect(right).toEqual(left);
    expect(left.map((row) => `${row.dev}#${row.seq}`)).toEqual([
      "desktop-a1b2#1",
      "phone#1",
      "desktop-a1b2#2",
      "phone#2",
    ]);
  });

  it("同一设备同一序号重复出现只保留一条", () => {
    const first = entry("desktop-a1b2", 1, BASE_TS + 100, "p1", { title: "晨跑", scope: "day" });
    const duplicate: SyncEntry = { ...first };
    const merged = mergeEntries([[first, duplicate]]);
    expect(merged).toHaveLength(1);
    expect(merged[0]).toEqual(first);
  });

  it("顺序按 ts → dev 字典序 → seq 确定，与输入顺序无关", () => {
    const a = entry("b-dev", 1, BASE_TS + 200, "p1", { title: "二" });
    const b = entry("a-dev", 1, BASE_TS + 200, "p2", { title: "一同时间" });
    const c = entry("a-dev", 2, BASE_TS + 100, "p3", { title: "最早" });
    const merged = mergeEntries([[a, b, c]]);
    expect(merged.map((row) => `${row.dev}#${row.seq}`)).toEqual(["a-dev#2", "a-dev#1", "b-dev#1"]);
  });
});
