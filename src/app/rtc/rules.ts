// 规则层：routine → 当日窗口草稿。
// 判定顺序：停用 / 未启用 → skipDates 命中 → dateTypes 不含当日类型 → 按当日类型选窗口组展开。

import type { AlarmWindow, RtcDateKind, RtcRoutine } from "./contract";
import { parseHhmm } from "./contract";
import type { ResolvedZone } from "./tz";
import { wallClockToTs } from "./tz";

/** 展开后的当日窗口草稿（尚未落库） */
export interface WindowDraft {
  label: string;
  startTs: number;
  endTs: number;
  everyMinutes: number;
  expectFires: number;
}

/**
 * 判定某日属于工作日 / 周末 / 节假日。
 * 优先命中 holidays（YYYY-MM-DD 列表）；周六周日记周末；其余工作日。
 */
export function dateKindFor(dayKey: string, holidays: string[]): RtcDateKind {
  if (holidays.includes(dayKey)) return "holiday";
  const [y, m, d] = dayKey.split("-").map(Number);
  // 用 UTC 构造取星期，避免服务器本地时区把日期挪偏一天
  const weekday = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  return weekday === 0 || weekday === 6 ? "weekend" : "workday";
}

/** 按当日类型挑选窗口组：节假日 → holidayAlarms ?? alarmWindows；周末 → weekendAlarms ?? alarmWindows；工作日 → alarmWindows */
function pickWindows(r: RtcRoutine, kind: RtcDateKind): AlarmWindow[] {
  if (kind === "holiday") return r.holidayAlarms ?? r.alarmWindows;
  if (kind === "weekend") return r.weekendAlarms ?? r.alarmWindows;
  return r.alarmWindows;
}

/**
 * 把一份时刻表展开成当日窗口草稿。
 * 墙钟字符串解析不合法的窗口直接跳过（按 spec §6.3，非法窗口应由 validateRoutine 在写入前拦住）。
 */
export function expandRoutine(r: RtcRoutine, dayKey: string, zone: ResolvedZone, holidays: string[]): WindowDraft[] {
  if (r.disabled || !r.enabled) return [];
  if (r.skipDates.includes(dayKey)) return [];

  const kind = dateKindFor(dayKey, holidays);
  if (!r.dateTypes.includes(kind)) return [];

  const windows = pickWindows(r, kind);
  const [y, m, d] = dayKey.split("-").map(Number);
  const drafts: WindowDraft[] = [];

  for (const w of windows) {
    const s = parseHhmm(w.start);
    const e = parseHhmm(w.end);
    if (s === null || e === null) continue;
    const startTs = wallClockToTs(zone, { y, m, d, hh: Math.floor(s / 60), mm: s % 60 });
    const endTs = wallClockToTs(zone, { y, m, d, hh: Math.floor(e / 60), mm: e % 60 });
    drafts.push({
      label: w.label,
      startTs,
      endTs,
      everyMinutes: w.everyMinutes,
      expectFires: w.expectFires,
    });
  }

  return drafts;
}
