// 排序键读回校验：拦空串 / 非 base62 字符 / 超长键；自产键必须全部读得回；既有排序行为不变。
// 口径依据实测：生成器会产出单字符键与尾随 0 的键，这两类不能拦（否则自产键落库后读不回）。

import { describe, expect, it } from "vitest";
import {
  BASE62,
  SORT_KEY_MAX_LENGTH,
  comparePlans,
  isValidSortKey,
  parseSortKey,
  sortKeyBetween,
  type PlanSortRow,
} from "../src/app/plan-sort";

describe("排序键读回校验：畸形键被拒", () => {
  it.each([
    ["空串", ""],
    ["纯空白", " "],
    ["非法字符感叹号", "a0!"],
    ["非法字符连字符", "a-1"],
    ["非 base62 重音符", "é"],
    ["非字符串 null", null],
    ["非字符串 undefined", undefined],
    ["非字符串数字", 42],
    ["非字符串对象", { sortKey: "a" }],
  ])("%s：%j 判为非法", (_label, key) => {
    expect(isValidSortKey(key)).toBe(false);
    expect(parseSortKey(key)).toBeNull();
  });

  it("超长键被拒：超过长度上限的单字符串不合法", () => {
    const tooLong = "a".repeat(SORT_KEY_MAX_LENGTH + 1);
    expect(isValidSortKey(tooLong)).toBe(false);
    expect(parseSortKey(tooLong)).toBeNull();
  });

  it("长度上限内的合法 base62 键通过", () => {
    const maxed = "a".repeat(SORT_KEY_MAX_LENGTH);
    expect(isValidSortKey(maxed)).toBe(true);
    expect(parseSortKey(maxed)).toBe(maxed);
  });
});

describe("排序键读回校验：自产键全部读得回", () => {
  it("null/null 的中位键是单字符，判合法", () => {
    const first = sortKeyBetween(null, null);
    expect(first.length).toBe(1);
    expect(isValidSortKey(first)).toBe(true);
  });

  it("相邻字符取中可能产出尾随 0 的键，判合法（不按尾随零拒绝）", () => {
    for (let i = 0; i < BASE62.length - 1; i += 1) {
      const key = sortKeyBetween(BASE62[i]!, BASE62[i + 1]!);
      expect(isValidSortKey(key)).toBe(true);
    }
  });

  it("连续 100 次往尾部同一位置插键：全部通过校验、互不重复、严格递增", () => {
    const keys: string[] = [];
    let prev: string | null = null;
    for (let i = 0; i < 100; i += 1) {
      const key = sortKeyBetween(prev, null);
      keys.push(key);
      prev = key;
    }
    for (const key of keys) {
      expect(isValidSortKey(key)).toBe(true);
      expect(parseSortKey(key)).toBe(key);
    }
    for (let i = 1; i < keys.length; i += 1) {
      expect(keys[i]! > keys[i - 1]!).toBe(true);
    }
    expect(new Set(keys).size).toBe(100);
  });
});

describe("排序行为不变", () => {
  it("同日期仍按 sort_key 字典序排，planId 兜底", () => {
    const rows: PlanSortRow[] = [
      { planId: "p-z", scheduledDate: "2026-12-01", sortKey: "z" },
      { planId: "p-a", scheduledDate: "2026-12-01", sortKey: "a" },
      { planId: "p-no-key", scheduledDate: "2026-12-01" },
    ];
    const sorted = [...rows].sort(comparePlans);
    expect(sorted.map((r) => r.planId)).toEqual(["p-a", "p-z", "p-no-key"]);
  });
});
