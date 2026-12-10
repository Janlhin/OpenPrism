// 农历重复日历验收：春节对拍、闰月区分、跨年推进、超窗口返回空、月末钳制、catchup 交互。

import { describe, expect, it } from "vitest";
import { lunarDate, nextLunarOccurrence } from "../src/app/plan-lunar";

describe("农历历表对拍", () => {
  it("① 已知春节：2024-02-10 / 2025-01-29 / 2026-02-17 都是正月初一", () => {
    for (const d of ["2024-02-10", "2025-01-29", "2026-02-17"]) {
      expect(lunarDate(d)).toEqual({ month: 1, leap: false, day: 1 });
    }
  });

  it("② 2025 闰六月：平六月初一与闰六月初一分得清", () => {
    expect(lunarDate("2025-06-25")).toEqual({ month: 6, leap: false, day: 1 });
    expect(lunarDate("2025-07-25")).toEqual({ month: 6, leap: true, day: 1 });
  });

  it("③ 跨年按同名农历月推进：2025 正月初一 → 2026 正月初一", () => {
    const spec = { every: 12, monthdays: 1, mode: "fixed" as const };
    expect(nextLunarOccurrence(spec, "2025-01-29", "2025-01-29")).toBe("2026-02-17");
  });

  it("④ 超出 1900–2100 窗口显式返回 null，不就近近似", () => {
    const spec = { every: 1, monthdays: 1, mode: "fixed" as const };
    expect(nextLunarOccurrence(spec, "2101-01-01", "2101-01-01")).toBeNull();
    expect(nextLunarOccurrence(spec, "1899-12-31", "1899-12-31")).toBeNull();
  });

  it("⑤ 农历三十落在 29 天月份时钳到月末（闰六月廿九）", () => {
    const spec = { every: 1, monthdays: 1 << 29, mode: "fixed" as const };
    expect(nextLunarOccurrence(spec, "2025-06-25", "2025-06-25")).toBe("2025-08-22");
  });

  it("⑥ catchup：落后多期一次推进到今天及以后", () => {
    const spec = { every: 1, monthdays: 1, mode: "catchup" as const };
    const next = nextLunarOccurrence(spec, "2025-01-29", "2026-12-09");
    expect(next).not.toBeNull();
    expect(next! >= "2026-12-09").toBe(true);
    expect(lunarDate(next!)).toEqual({ month: 11, leap: false, day: 1 });
  });
});
