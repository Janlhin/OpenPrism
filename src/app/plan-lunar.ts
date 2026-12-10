// 农历重复日历（纯函数，不碰 IO；历表由同目录 plan-lunar-table.json 内置，1900–2100 固定窗口）。
// 口径：窗口外显式返回空（没有下一次），不就近近似。
// 位压缩：每年一个整数——低 13 位标记各月 30/29 天（1=30 天），接着 4 位是闰月跟在第几月后（0=无闰），
// 高位是正月初一在 1 月 21 日之后第几天。历日为公开事实性数据，随本仓库以项目许可证发布。

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const DAY_MS = 86_400_000;

interface LunarMonthEntry {
  /** 距 1970-01-01 的天数 */
  start: number;
  /** 该月天数 29/30 */
  len: number;
  year: number;
  /** 1–12 */
  number: number;
  leap: boolean;
}

const TABLE: number[] = JSON.parse(
  readFileSync(fileURLToPath(new URL("./plan-lunar-table.json", import.meta.url)), "utf8"),
);

/** 位压缩年表 → 逐月「月起点 + 天数」条目（闰月按其落位计入一个月） */
function expand(years: number[]): LunarMonthEntry[] {
  const months: LunarMonthEntry[] = [];
  years.forEach((bits, i) => {
    const year = 1900 + i;
    const leap = (bits >> 13) & 0xf;
    let start = Math.floor(Date.UTC(year, 0, 21) / DAY_MS) + (bits >> 17);
    const count = leap ? 13 : 12;
    for (let m = 0; m < count; m += 1) {
      const len = bits & (1 << m) ? 30 : 29;
      let number: number;
      let isLeap: boolean;
      if (leap === 0 || m < leap) {
        number = m + 1;
        isLeap = false;
      } else {
        number = m;
        isLeap = m === leap;
      }
      months.push({ start, len, year, number, leap: isLeap });
      start += len;
    }
  });
  return months;
}

const MONTHS = expand(TABLE);

function parseISO(value: string): { y: number; m: number; d: number } | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return null;
  const y = Number(match[1]);
  const m = Number(match[2]);
  const d = Number(match[3]);
  const t = new Date(Date.UTC(y, m - 1, d));
  if (t.getUTCFullYear() !== y || t.getUTCMonth() !== m - 1 || t.getUTCDate() !== d) return null;
  return { y, m, d };
}

function dayNumber(iso: string): number {
  const p = parseISO(iso);
  if (p === null) throw new Error(`非法日期：${iso}`);
  return Math.floor(Date.UTC(p.y, p.m - 1, p.d) / DAY_MS);
}

function toISO(n: number): string {
  const t = new Date(n * DAY_MS);
  const y = t.getUTCFullYear();
  const m = t.getUTCMonth() + 1;
  const d = t.getUTCDate();
  return `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

/** n（距纪元天数）落在哪一个农历月；窗口外返回 undefined */
function monthIndexOf(n: number): number | undefined {
  let lo = 0;
  let hi = MONTHS.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (MONTHS[mid].start <= n) lo = mid + 1;
    else hi = mid;
  }
  const i = lo - 1;
  return i >= 0 && n < MONTHS[i].start + MONTHS[i].len ? i : undefined;
}

/** 农历日期：月、是否闰月、日 */
export interface LunarDate {
  month: number;
  leap: boolean;
  day: number;
}

/** 公历日期 → 农历日期；窗口外或非法日期返回 undefined */
export function lunarDate(date: string): LunarDate | undefined {
  if (parseISO(date) === null) return undefined;
  const n = dayNumber(date);
  const i = monthIndexOf(n);
  if (i === undefined) return undefined;
  return { month: MONTHS[i].number, leap: MONTHS[i].leap, day: n - MONTHS[i].start + 1 };
}

/** monthdays 掩码（1=初一 … 30=三十）里最早命中的农历日；该日超出本月长度则钳到月末 */
function pickMaskedDay(monthdays: number, len: number): number {
  for (let day = 1; day <= 30; day += 1) {
    if (monthdays & (1 << (day - 1))) return Math.min(day, len);
  }
  return len;
}

/**
 * 算 anchor 之后下一个农历月日对应的公历日期。
 * - every：间隔农历月数；monthdays：农历日掩码（1=初一 … 30=三十）；mode：fixed / catchup / after_done；
 * - every 为 12 的倍数时按「同名农历月、跳过闰月」逐年推进，否则逐月推进（闰月计一个月）；
 * - catchup 跳到 today 及以后；fixed 取下一期（不按 today 兜底）；after_done 的 anchor 即完成日；
 * - 超出 1900–2100 窗口返回 null（没有下一次，不就近近似）。
 */
export function nextLunarOccurrence(
  spec: { every: number; monthdays: number; mode: "fixed" | "catchup" | "after_done" },
  anchorDate: string,
  today: string,
): string | null {
  if (parseISO(anchorDate) === null || parseISO(today) === null) return null;
  const anchorN = dayNumber(anchorDate);
  const todayN = dayNumber(today);
  const i = monthIndexOf(anchorN);
  if (i === undefined) return null;

  const byYear = spec.every % 12 === 0;
  for (let k = 1; k <= 240; k += 1) {
    let j: number;
    if (!byYear) {
      j = i + k * spec.every;
      if (j >= MONTHS.length) return null;
    } else {
      const targetYear = MONTHS[i].year + Math.floor((k * spec.every) / 12);
      const found = MONTHS.findIndex((m) => m.year === targetYear && m.number === MONTHS[i].number && !m.leap);
      if (found < 0) return null;
      j = found;
    }
    const len = MONTHS[j].len;
    const day = pickMaskedDay(spec.monthdays, len);
    const n = MONTHS[j].start + day - 1;
    if (n <= anchorN) continue;
    if (spec.mode === "catchup" && n < todayN) continue;
    return toISO(n);
  }
  return null;
}
