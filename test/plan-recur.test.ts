// 任务模型 v2 第 3 片 · A4 重复三字段组校验与推进（docs/design/task-model.md §4/§11 A4）。
// 纯函数用例：校验错误聚合 + nextOccurrence 三模式日历算术；lunar 走内置历表，legal 抛未实现。

import { describe, expect, it } from "vitest";
import { nextOccurrence, validateRecur, type RecurSpec } from "../src/app/plan-recur";

const base = (over: Partial<RecurSpec>): RecurSpec => ({
  every: 1,
  unit: "day",
  mode: "fixed",
  base: "due",
  ...over,
});

const okCtx = { status: "todo" as const, hasStartDate: true, hasDueDate: true };

function codes(errors: { code: string; message: string }[]): string[] {
  return errors.map((e) => e.code);
}

describe("A4-1 recur_base 与 mode 配对", () => {
  it("base 缺失 → recur_base_required，绝不给默认值", () => {
    const spec = base({ base: undefined as unknown as RecurSpec["base"] });
    expect(codes(validateRecur(spec, okCtx))).toContain("recur_base_required");
  });

  it("base=done 但 mode=fixed → recur_base_mode_mismatch", () => {
    const spec = base({ base: "done", mode: "fixed" });
    expect(codes(validateRecur(spec, okCtx))).toContain("recur_base_mode_mismatch");
  });

  it("mode=after_done 但 base=due → recur_base_mode_mismatch", () => {
    const spec = base({ base: "due", mode: "after_done" });
    expect(codes(validateRecur(spec, okCtx))).toContain("recur_base_mode_mismatch");
  });

  it("base=done 且 mode=after_done 配对通过", () => {
    const spec = base({ base: "done", mode: "after_done" });
    expect(validateRecur(spec, okCtx)).toEqual([]);
  });
});

describe("A4-2 base 锚点日期", () => {
  it("base=start 但没有 start_date → recur_base_needs_start", () => {
    const spec = base({ base: "start" });
    const errors = validateRecur(spec, { status: "todo", hasStartDate: false, hasDueDate: true });
    expect(codes(errors)).toContain("recur_base_needs_start");
  });

  it("base=due 但没有 due_date → recur_base_needs_due", () => {
    const spec = base({ base: "due" });
    const errors = validateRecur(spec, { status: "todo", hasStartDate: true, hasDueDate: false });
    expect(codes(errors)).toContain("recur_base_needs_due");
  });
});

describe("A4-3 取值域与字段亲和", () => {
  it("every=0 / 1.5 / 366 都报 recur_every_range", () => {
    for (const every of [0, 1.5, 366]) {
      expect(codes(validateRecur(base({ every }), okCtx))).toContain("recur_every_range");
    }
  });

  it("unit / mode 非法值报错", () => {
    expect(codes(validateRecur(base({ unit: "hour" as RecurSpec["unit"] }), okCtx))).toContain("recur_unit_invalid");
    expect(codes(validateRecur(base({ mode: "nope" as RecurSpec["mode"] }), okCtx))).toContain("recur_mode_invalid");
  });

  it("days 配 unit=month 报错；monthdays 配 unit=week 报错", () => {
    expect(codes(validateRecur(base({ unit: "month", days: 1 }), okCtx))).toContain("recur_days_unit");
    expect(codes(validateRecur(base({ unit: "week", monthdays: 1 }), okCtx))).toContain("recur_monthdays_unit");
  });
});

describe("A4-4 农历 / 法定工作日", () => {
  it("lunar=1 配 unit=day → recur_lunar_unit", () => {
    const spec = base({ lunar: true, unit: "day" });
    expect(codes(validateRecur(spec, okCtx))).toContain("recur_lunar_unit");
  });

  it("lunar=1 但 monthdays 空 → recur_lunar_monthdays", () => {
    const spec = base({ lunar: true, unit: "month" });
    expect(codes(validateRecur(spec, okCtx))).toContain("recur_lunar_monthdays");
  });

  it("legal=1 配 unit=month → recur_legal_unit", () => {
    const spec = base({ legal: true, unit: "month" });
    expect(codes(validateRecur(spec, okCtx))).toContain("recur_legal_unit");
  });

  it("组合合法的 lunar 通过校验；legal 仍被 recur_legal_unsupported 拒收", () => {
    const lunar = base({ lunar: true, unit: "month", monthdays: 1 });
    expect(codes(validateRecur(lunar, okCtx))).toEqual([]);
    const legal = base({ legal: true, unit: "week", days: 31 });
    expect(codes(validateRecur(legal, okCtx))).toContain("recur_legal_unsupported");
  });

  it("农历日掩码带第 31 位 → recur_lunar_day", () => {
    const spec = base({ lunar: true, unit: "month", monthdays: 1 << 30 });
    expect(codes(validateRecur(spec, okCtx))).toContain("recur_lunar_day");
  });
});

describe("A4-5 已完成任务不能带重复字段", () => {
  it("status=done 带 recur → recur_on_done", () => {
    const errors = validateRecur(base({}), { status: "done", hasStartDate: true, hasDueDate: true });
    expect(codes(errors)).toContain("recur_on_done");
  });

  it("非重复（spec 为空）→ 无错误", () => {
    expect(validateRecur(null, { status: "done", hasStartDate: false, hasDueDate: false })).toEqual([]);
  });
});

describe("A4-6 nextOccurrence 三模式", () => {
  it("fixed 跨月月末：1-31 → 2 月钳制到月末（2026 平年 28 号；2024 闰年 29 号）", () => {
    const spec = base({ unit: "month", every: 1, mode: "fixed" });
    expect(nextOccurrence(spec, "2026-01-31", "2026-01-31")).toBe("2026-02-28");
    expect(nextOccurrence(spec, "2024-01-31", "2024-01-31")).toBe("2024-02-29");
  });

  it("week days 掩码：周三锚点 + 一周，取下一个命中的周五（掩码 16）", () => {
    const spec = base({ unit: "week", every: 1, mode: "fixed", days: 16 });
    expect(nextOccurrence(spec, "2026-12-09", "2026-12-09")).toBe("2026-12-18");
  });

  it("catchup：很早的锚点一次跳到 ≥ today（每两周，11-01 → 12-13，不连开多次）", () => {
    const spec = base({ unit: "week", every: 2, mode: "catchup" });
    expect(nextOccurrence(spec, "2026-11-01", "2026-12-09")).toBe("2026-12-13");
  });

  it("after_done：从完成日起算（day 每 3 天，12-09 → 12-12）", () => {
    const spec = base({ unit: "day", every: 3, mode: "after_done", base: "done" });
    expect(nextOccurrence(spec, "2026-12-09", "2026-12-09")).toBe("2026-12-12");
  });

  it("legal 推进抛未实现；农历走内置历表推进", () => {
    const legal = base({ legal: true, unit: "week", days: 31 });
    expect(() => nextOccurrence(legal, "2026-12-09", "2026-12-09")).toThrow(/未实现/);
    const lunar = base({ lunar: true, unit: "month", monthdays: 1 });
    expect(nextOccurrence(lunar, "2025-01-29", "2025-01-29")).toBe("2025-02-28");
  });
});
