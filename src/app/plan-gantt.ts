// 甘特图读口（2026-12-27）：把 plans 投影摊到一条日历日轴上。
// 口径：日期算术全留在服务端（RTC #184 S4/S5：客户端只渲染、不做时间换算）——
// 输入 = listProjectionPlans 的投影行，输出 = 窗口内的日偏移（left/width）与列头，前端只按百分比画。

import type { PlanStatus } from "./plan-deps";
import type { ProjectionPlanView } from "./plan-read";

const DAY_MS = 86_400_000;
export const GANTT_DEFAULT_WEEKS = 4;
export const GANTT_MAX_WEEKS = 8;
export const GANTT_UNGROUPED_ID = "__ungrouped";
const MAX_OFFSET_DAYS = 3650;
const WEEKDAY_NAMES = ["一", "二", "三", "四", "五", "六", "日"] as const;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** YYYY-MM-DD → 日序号（UTC 仅作公历日算术锚点，不承载时区语义） */
function dayNumber(date: string): number {
  const [y, m, d] = date.split("-").map(Number) as [number, number, number];
  return Math.floor(Date.UTC(y, m - 1, d) / DAY_MS);
}

function dateOfDay(day: number): string {
  const d = new Date(day * DAY_MS);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
}

function isDateString(value: string | undefined): value is string {
  if (value === undefined || !DATE_RE.test(value)) return false;
  const [y, m, d] = value.split("-").map(Number) as [number, number, number];
  const probe = new Date(Date.UTC(y, m - 1, d));
  return probe.getUTCFullYear() === y && probe.getUTCMonth() === m - 1 && probe.getUTCDate() === d;
}

/** 该日所在周的星期一（周一起头，与日历页一致） */
export function mondayOf(date: string): string {
  const day = dayNumber(date);
  const weekday = new Date(day * DAY_MS).getUTCDay(); // 0=周日
  return dateOfDay(day - ((weekday + 6) % 7));
}

export type GanttRowKind = "bar" | "milestone";

export interface GanttColumn {
  date: string;
  year: number;
  month: number;
  day: number;
  /** 一 二 三 四 五 六 日 */
  weekday: string;
  isWeekend: boolean;
  isToday: boolean;
  isMonthStart: boolean;
}

export interface GanttBar {
  planId: string;
  title: string;
  status: PlanStatus;
  done: boolean;
  overdue: boolean;
  blocked: boolean;
  /** bar = 起止双端；milestone = 只有单日（只有截止/开始/计划日之一） */
  kind: GanttRowKind;
  /** 区间端点（YYYY-MM-DD）；milestone 时 startDate === endDate */
  startDate: string;
  endDate: string;
  /** 窗口内位置：0 基日偏移与宽度（天，含首尾；跨窗口边界的已裁剪） */
  left: number;
  width: number;
  containerId?: string;
  containerName?: string;
}

export interface GanttGroup {
  /** 清单 id；未分组固定为 GANTT_UNGROUPED_ID（排最后） */
  id: string;
  name: string;
  rows: GanttBar[];
}

export interface GanttUnscheduled {
  planId: string;
  title: string;
  status: PlanStatus;
  done: boolean;
  containerName?: string;
}

export interface GanttView {
  today: string;
  from: string;
  to: string;
  days: number;
  weeks: number;
  offsetDays: number;
  columns: GanttColumn[];
  /** 今天在窗口内的 0 基列号；不在窗口为 null */
  todayIndex: number | null;
  groups: GanttGroup[];
  /** 没有任何开始/截止/计划日的计划 */
  unscheduled: GanttUnscheduled[];
  /** 有日期但整段落在窗口外的计划数 */
  outsideCount: number;
}

export interface GanttOptions {
  /** 用户当地今天（YYYY-MM-DD，由调用方按时区算出） */
  today: string;
  /** 相对本周一的偏移天数（整周滑动传 7 的倍数） */
  offsetDays?: number;
  /** 窗口周数，默认 4 周，夹在 1–8 周 */
  weeks?: number;
}

export function buildGanttView(plans: ProjectionPlanView[], options: GanttOptions): GanttView {
  const rawWeeks =
    options.weeks === undefined || !Number.isFinite(options.weeks) ? GANTT_DEFAULT_WEEKS : Math.trunc(options.weeks);
  const weeks = Math.min(GANTT_MAX_WEEKS, Math.max(1, rawWeeks));
  const days = weeks * 7;
  const offsetDays =
    options.offsetDays === undefined || !Number.isFinite(options.offsetDays)
      ? 0
      : Math.max(-MAX_OFFSET_DAYS, Math.min(MAX_OFFSET_DAYS, Math.trunc(options.offsetDays)));
  const today = options.today;
  const todayDay = dayNumber(today);
  const fromDay = dayNumber(mondayOf(today)) + offsetDays;
  const toDay = fromDay + days - 1;

  const columns: GanttColumn[] = [];
  for (let i = 0; i < days; i += 1) {
    const n = fromDay + i;
    const d = new Date(n * DAY_MS);
    const weekdayIndex = (d.getUTCDay() + 6) % 7; // 周一=0
    columns.push({
      date: dateOfDay(n),
      year: d.getUTCFullYear(),
      month: d.getUTCMonth() + 1,
      day: d.getUTCDate(),
      weekday: WEEKDAY_NAMES[weekdayIndex]!,
      isWeekend: weekdayIndex >= 5,
      isToday: n === todayDay,
      isMonthStart: d.getUTCDate() === 1,
    });
  }
  const todayIndex = todayDay >= fromDay && todayDay <= toDay ? todayDay - fromDay : null;

  const groups = new Map<string, GanttGroup>();
  const unscheduled: GanttUnscheduled[] = [];
  let outsideCount = 0;

  for (const plan of plans) {
    if (plan.dropped) continue;
    const done = plan.status === "done" || plan.done;
    const rawStart = isDateString(plan.startDate)
      ? plan.startDate
      : isDateString(plan.scheduledDate)
        ? plan.scheduledDate
        : undefined;
    const rawDue = isDateString(plan.dueDate) ? plan.dueDate : isDateString(plan.due) ? plan.due : undefined;

    if (rawStart === undefined && rawDue === undefined) {
      unscheduled.push({
        planId: plan.planId,
        title: plan.title,
        status: plan.status,
        done,
        ...(plan.containerName !== undefined ? { containerName: plan.containerName } : {}),
      });
      continue;
    }

    const startN = rawStart !== undefined ? dayNumber(rawStart) : dayNumber(rawDue!);
    const dueN = rawDue !== undefined ? dayNumber(rawDue) : dayNumber(rawStart!);
    const spanStart = Math.min(startN, dueN);
    const spanEnd = Math.max(startN, dueN);
    const overdue = !done && rawDue !== undefined && dayNumber(rawDue) < todayDay;

    if (spanEnd < fromDay || spanStart > toDay) {
      outsideCount += 1;
      continue;
    }

    const left = Math.max(0, spanStart - fromDay);
    const right = Math.min(days - 1, spanEnd - fromDay);
    const bar: GanttBar = {
      planId: plan.planId,
      title: plan.title,
      status: plan.status,
      done,
      overdue,
      blocked: plan.blocked,
      kind: rawStart !== undefined && rawDue !== undefined ? "bar" : "milestone",
      startDate: dateOfDay(spanStart),
      endDate: dateOfDay(spanEnd),
      left,
      width: right - left + 1,
      ...(plan.containerId !== undefined ? { containerId: plan.containerId } : {}),
      ...(plan.containerName !== undefined ? { containerName: plan.containerName } : {}),
    };
    const groupId = plan.containerId ?? GANTT_UNGROUPED_ID;
    let group = groups.get(groupId);
    if (group === undefined) {
      group = { id: groupId, name: plan.containerName ?? "未分组", rows: [] };
      groups.set(groupId, group);
    }
    group.rows.push(bar);
  }

  const ungrouped = groups.get(GANTT_UNGROUPED_ID);
  const orderedGroups = [...groups.values()].filter((g) => g.id !== GANTT_UNGROUPED_ID);
  if (ungrouped !== undefined) orderedGroups.push(ungrouped);

  return {
    today,
    from: dateOfDay(fromDay),
    to: dateOfDay(toDay),
    days,
    weeks,
    offsetDays,
    columns,
    todayIndex,
    groups: orderedGroups,
    unscheduled,
    outsideCount,
  };
}
