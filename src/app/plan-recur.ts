// 重复三字段组：校验与下一期日期推进（任务模型 v2 第 3 片，docs/design/task-model.md §4）。
// 纪律：纯函数——不读库、不读时钟（today 由入参给）、不改入参；多条错误一次返回，不抛栈。
// 日历算术只用 YYYY-MM-DD 字符串 + Date.UTC，不引第三方库。
// 农历走内置历表推进（plan-lunar.ts）；法定节假日仍拒收（年度公告未逐年维护）。

import { nextLunarOccurrence } from "./plan-lunar";

export type RecurUnit = "day" | "week" | "month";
export type RecurMode = "fixed" | "catchup" | "after_done";
export type RecurBase = "due" | "start" | "done";

export interface RecurSpec {
  every: number;
  unit: RecurUnit;
  mode: RecurMode;
  base: RecurBase;
  /** 位掩码：周一=1 … 周日=64，仅 unit=week */
  days?: number;
  /** 位掩码：1 号=1 … 31 号=2^30，仅 unit=month */
  monthdays?: number;
  lunar?: boolean;
  legal?: boolean;
  /** YYYY-MM-DD，可空 = 一直重复 */
  until?: string;
}

export interface RecurContext {
  status: "todo" | "in_progress" | "testing" | "done";
  hasStartDate: boolean;
  hasDueDate: boolean;
  /** 锚点日期（校验 until ≥ 锚点用）；缺省则只查 until 格式 */
  anchorDate?: string;
}

const UNITS: readonly RecurUnit[] = ["day", "week", "month"];
const MODES: readonly RecurMode[] = ["fixed", "catchup", "after_done"];
const BASES: readonly RecurBase[] = ["due", "start", "done"];

const DATE_RE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;

/** 合法日历日期校验（防 2026-02-31） */
export function isValidDate(value: string): boolean {
  if (!DATE_RE.test(value)) return false;
  const [y, m, d] = value.split("-").map(Number);
  const t = new Date(Date.UTC(y, m - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d;
}

function parseISO(value: string): { y: number; m: number; d: number } | null {
  if (!isValidDate(value)) return null;
  const [y, m, d] = value.split("-").map(Number);
  return { y, m, d };
}

function toISO(y: number, m: number, d: number): string {
  const mm = String(m).padStart(2, "0");
  const dd = String(d).padStart(2, "0");
  return `${y}-${mm}-${dd}`;
}

function daysInMonth(y: number, m: number): number {
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

/** 周一=1 … 周日=64（与 docs §4 位掩码同口径） */
function weekdayBit(jsWeekday: number): number {
  // JS：0=周日 1=周一 … 6=周六
  return jsWeekday === 0 ? 64 : 1 << (jsWeekday - 1);
}

/**
 * 校验一组重复配置。spec 为空（非重复任务）→ 无错误。
 * 所有规则一次聚合进返回数组；错误码见各 push 处。
 */
export function validateRecur(
  spec: RecurSpec | null | undefined,
  ctx: RecurContext,
): { code: string; message: string }[] {
  const errors: { code: string; message: string }[] = [];
  if (spec === null || spec === undefined) return errors;

  if (ctx.status === "done") {
    errors.push({ code: "recur_on_done", message: "已完成任务不能带重复字段" });
  }

  // base：不写就报错，绝不给默认值（docs §4）
  if (spec.base === undefined || spec.base === null) {
    errors.push({
      code: "recur_base_required",
      message: "重复任务必须指定 recur_base（due / start / done），不写默认值",
    });
  } else if (!BASES.includes(spec.base)) {
    errors.push({ code: "recur_base_invalid", message: `recur_base「${spec.base}」只能是 due / start / done` });
  }

  // base=done ⇔ mode=after_done（单边出现即错）
  const modeAfterDone = spec.mode === "after_done";
  if (spec.base === "done" && !modeAfterDone) {
    errors.push({ code: "recur_base_mode_mismatch", message: "base=done 必须配 mode=after_done" });
  }
  if (modeAfterDone && spec.base !== "done") {
    errors.push({ code: "recur_base_mode_mismatch", message: "mode=after_done 必须配 base=done" });
  }

  // base 锚点日期存在性
  if (spec.base === "start" && !ctx.hasStartDate) {
    errors.push({ code: "recur_base_needs_start", message: "base=start 需要有 start_date" });
  }
  if (spec.base === "due" && !ctx.hasDueDate) {
    errors.push({ code: "recur_base_needs_due", message: "base=due 需要有 due_date" });
  }

  // every：1..365 整数
  if (!Number.isInteger(spec.every) || spec.every < 1 || spec.every > 365) {
    errors.push({ code: "recur_every_range", message: "recur_every 需为 1..365 的整数" });
  }

  if (!UNITS.includes(spec.unit)) {
    errors.push({ code: "recur_unit_invalid", message: `recur_unit「${String(spec.unit)}」只能是 day / week / month` });
  }
  if (!MODES.includes(spec.mode)) {
    errors.push({
      code: "recur_mode_invalid",
      message: `recur_mode「${String(spec.mode)}」只能是 fixed / catchup / after_done`,
    });
  }

  // days 仅 week；掩码 7 位内非零
  if (spec.days !== undefined) {
    if (spec.unit !== "week") {
      errors.push({ code: "recur_days_unit", message: "recur_days 仅 unit=week 可用" });
    }
    if (!Number.isInteger(spec.days) || spec.days < 1 || spec.days > 127) {
      errors.push({ code: "recur_days_range", message: "recur_days 需为 1..127 的星期掩码（周一=1 … 周日=64）" });
    }
  }

  // monthdays 仅 month；掩码 1..31 位非零
  if (spec.monthdays !== undefined) {
    if (spec.unit !== "month") {
      errors.push({ code: "recur_monthdays_unit", message: "recur_monthdays 仅 unit=month 可用" });
    }
    if (!Number.isInteger(spec.monthdays) || spec.monthdays < 1 || spec.monthdays > 2 ** 30) {
      errors.push({
        code: "recur_monthdays_range",
        message: "recur_monthdays 需为 1..2^30 的日期掩码（1 号=1 … 31 号=2^30）",
      });
    }
  }

  // until：ISO 日期且 ≥ 锚点
  if (spec.until !== undefined) {
    if (!isValidDate(spec.until)) {
      errors.push({ code: "recur_until_invalid", message: `recur_until「${spec.until}」不是合法的 YYYY-MM-DD` });
    } else if (ctx.anchorDate !== undefined && isValidDate(ctx.anchorDate) && spec.until < ctx.anchorDate) {
      errors.push({ code: "recur_until_past", message: "recur_until 不能早于锚点日期" });
    }
  }

  // 农历：unit=month 且 monthdays 非空，农历日掩码只占初一到三十（1..30 位）；
  // 法定工作日：unit=week 且 days 是周一~周五掩码。
  if (spec.lunar === true) {
    if (spec.unit !== "month") {
      errors.push({ code: "recur_lunar_unit", message: "农历重复只支持 recur_unit=month" });
    }
    if (spec.monthdays === undefined) {
      errors.push({
        code: "recur_lunar_monthdays",
        message: "农历重复需要 recur_monthdays（农历日掩码，1=初一 … 30=三十）",
      });
    } else if (spec.monthdays & ~((1 << 30) - 1)) {
      errors.push({ code: "recur_lunar_day", message: "农历日只能是初一到三十（1..30 位掩码）" });
    }
  }
  if (spec.legal === true) {
    if (spec.unit !== "week") {
      errors.push({ code: "recur_legal_unit", message: "法定工作日重复只支持 recur_unit=week" });
    }
    const weekdayMask = spec.days ?? 0;
    if (spec.unit !== "week" || !(weekdayMask & 31) || weekdayMask & 96) {
      errors.push({ code: "recur_legal_days", message: "法定工作日重复的 recur_days 只能是周一~周五掩码（1..31）" });
    }
    // 法定节假日：年度公告未逐年维护，当前仍拒收；农历组合已放开
    errors.push({
      code: "recur_legal_unsupported",
      message: "法定节假日重复暂未支持：历日未按年度公告逐年维护，当前拒收；农历重复可用",
    });
  }

  return errors;
}

function addDays(iso: string, n: number): string {
  const p = parseISO(iso);
  if (p === null) throw new Error(`非法日期：${iso}`);
  const t = Date.UTC(p.y, p.m - 1, p.d) + n * 86400000;
  const d = new Date(t);
  return toISO(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate());
}

/** 加 n 个月；目标月没有该日（如 31 → 2 月）则取该月最后一天（docs §4 月末钳制） */
function addMonthsClamped(iso: string, n: number): string {
  const p = parseISO(iso);
  if (p === null) throw new Error(`非法日期：${iso}`);
  const targetMonth = p.m - 1 + n;
  const y = p.y + Math.floor(targetMonth / 12);
  const m = (((targetMonth % 12) + 12) % 12) + 1;
  const len = daysInMonth(y, m);
  return toISO(y, m, Math.min(p.d, len));
}

function addMonthsRaw(iso: string, n: number): { y: number; m: number; d: number } {
  const p = parseISO(iso);
  if (p === null) throw new Error(`非法日期：${iso}`);
  const targetMonth = p.m - 1 + n;
  const y = p.y + Math.floor(targetMonth / 12);
  const m = (((targetMonth % 12) + 12) % 12) + 1;
  return { y, m, d: p.d };
}

/** 在目标月里挑第一个命中的月日；命中日都超出本月长度 → 取月末 */
function pickMonthday(monthdays: number, y: number, m: number): number {
  const len = daysInMonth(y, m);
  for (let d = 1; d <= len; d += 1) {
    if (monthdays & (1 << (d - 1))) return d;
  }
  return len;
}

/** 从起始日期起 7 天内挑第一个命中的星期几；无掩码不调用 */
function pickWeekday(days: number, startISO: string): string {
  for (let i = 0; i < 7; i += 1) {
    const candidate = addDays(startISO, i);
    const p = parseISO(candidate);
    if (p === null) continue;
    const jsWeekday = new Date(Date.UTC(p.y, p.m - 1, p.d)).getUTCDay();
    if (days & weekdayBit(jsWeekday)) return candidate;
  }
  return startISO;
}

/**
 * 算下一期日期 YYYY-MM-DD。
 * - fixed：锚点 + 一个间隔（week 有 days 掩码取下一个命中星期；month 有 monthdays 取下一个命中日）；
 * - catchup：加间隔直到 ≥ today（欠几期都不连开多次，只跳一次到当前周期）；
 * - after_done：从完成日（anchorDate）起算，不看 today。
 * 农历组合走内置历表；超出 1900–2100 窗口返回 null（没有下一次，不就近近似）；legal 抛未实现。
 */
export function nextOccurrence(spec: RecurSpec, anchorDate: string, today: string): string | null {
  if (!isValidDate(anchorDate)) throw new Error(`非法锚点日期：${anchorDate}`);
  if (!isValidDate(today)) throw new Error(`非法 today：${today}`);

  if (spec.lunar === true) {
    if (spec.monthdays === undefined) throw new Error("农历重复需要 recur_monthdays");
    return nextLunarOccurrence({ every: spec.every, monthdays: spec.monthdays, mode: spec.mode }, anchorDate, today);
  }
  if (spec.legal === true) throw new Error("未实现：法定工作日重复暂不支持");

  const { every, unit, mode } = spec;

  if (unit === "day") {
    if (mode === "catchup") {
      let d = anchorDate;
      let guard = 0;
      while (d < today && guard < 366) {
        d = addDays(d, every);
        guard += 1;
      }
      return d;
    }
    return addDays(anchorDate, every);
  }

  if (unit === "week") {
    if (spec.days !== undefined) {
      if (mode === "catchup") {
        let d = anchorDate;
        let guard = 0;
        while (d < today && guard < 53) {
          d = addDays(d, 7 * every);
          guard += 1;
        }
        return pickWeekday(spec.days, d);
      }
      return pickWeekday(spec.days, addDays(anchorDate, 7 * every));
    }
    if (mode === "catchup") {
      let d = anchorDate;
      let guard = 0;
      while (d < today && guard < 53) {
        d = addDays(d, 7 * every);
        guard += 1;
      }
      return d;
    }
    return addDays(anchorDate, 7 * every);
  }

  // unit === "month"
  if (spec.monthdays !== undefined) {
    if (mode === "catchup") {
      let raw = addMonthsRaw(anchorDate, 0);
      let guard = 0;
      let d = toISO(raw.y, raw.m, Math.min(raw.d, daysInMonth(raw.y, raw.m)));
      while (d < today && guard < 120) {
        raw = addMonthsRaw(anchorDate, every * (guard + 1));
        d = toISO(raw.y, raw.m, Math.min(raw.d, daysInMonth(raw.y, raw.m)));
        guard += 1;
      }
      return toISO(raw.y, raw.m, pickMonthday(spec.monthdays, raw.y, raw.m));
    }
    const raw = addMonthsRaw(anchorDate, every);
    return toISO(raw.y, raw.m, pickMonthday(spec.monthdays, raw.y, raw.m));
  }
  if (mode === "catchup") {
    let d = anchorDate;
    let guard = 0;
    while (d < today && guard < 120) {
      d = addMonthsClamped(anchorDate, every * (guard + 1));
      guard += 1;
    }
    return d;
  }
  return addMonthsClamped(anchorDate, every);
}
