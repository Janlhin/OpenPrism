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
    expect(first).not.toBeNull();
    expect(first!.length).toBe(1);
    expect(isValidSortKey(first)).toBe(true);
  });

  it("相邻字符取中可能产出尾随 0 的键，判合法（不按尾随零拒绝）", () => {
    for (let i = 0; i < BASE62.length - 1; i += 1) {
      const key = sortKeyBetween(BASE62[i]!, BASE62[i + 1]!);
      if (key !== null) expect(isValidSortKey(key)).toBe(true);
    }
  });

  it("连续 100 次往尾部同一位置插键：全部通过校验、互不重复、严格递增", () => {
    const keys: string[] = [];
    let prev: string | null = null;
    for (let i = 0; i < 100; i += 1) {
      const key = sortKeyBetween(prev, null);
      expect(key).not.toBeNull();
      keys.push(key!);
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

describe("midpoint 边界越界修复", () => {
  it("左边界：null / 空串 到最小字符 0 → 返回 null 信号，不产错误侧键", () => {
    expect(sortKeyBetween(null, "0")).toBeNull();
    expect(sortKeyBetween("", "0")).toBeNull();
  });

  it("从最小字符 0 继续往前插：拿到 null 信号，不产出键，也不出现 undefined 串", () => {
    let next: string | null = "0";
    for (let i = 0; i < 100; i += 1) {
      const k = sortKeyBetween(null, next);
      expect(k).toBeNull();
      if (k === null) break;
      next = k;
    }
  });

  it("左插产出的非空键都严格小于右侧锚点，不落在错误一侧", () => {
    for (const anchor of BASE62) {
      const k = sortKeyBetween(null, anchor);
      if (k !== null) expect(k < anchor).toBe(true);
    }
  });

  it("右侧从最大字符 z 连插 100：全部合法、严格递增、无 undefined", () => {
    const keys: string[] = [];
    let prev: string | null = "z";
    for (let i = 0; i < 100; i += 1) {
      const k = sortKeyBetween(prev, null);
      expect(k).not.toBeNull();
      keys.push(k!);
      prev = k;
    }
    for (const k of keys) {
      expect(isValidSortKey(k)).toBe(true);
      expect(k.includes("undefined")).toBe(false);
    }
    for (let i = 1; i < keys.length; i += 1) {
      expect(keys[i]! > keys[i - 1]!).toBe(true);
    }
  });

  it("左侧从首个中位键连插：有房间前缀内严格递减，贴到下界后回 null 信号", () => {
    const first = sortKeyBetween(null, null)!;
    const keys: string[] = [];
    let next: string | null = first;
    for (let i = 0; i < 100; i += 1) {
      const k = sortKeyBetween(null, next);
      if (k === null) break;
      keys.push(k);
      next = k;
    }
    for (const k of keys) {
      expect(isValidSortKey(k)).toBe(true);
      expect(k.includes("undefined")).toBe(false);
    }
    expect(keys.length).toBeGreaterThan(0);
    expect(keys[0]! < first).toBe(true);
    for (let i = 1; i < keys.length; i += 1) {
      expect(keys[i]! < keys[i - 1]!).toBe(true);
    }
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
