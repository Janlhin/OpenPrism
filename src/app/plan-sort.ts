// 优先级与分数索引排序（任务模型 v2 第 4 片，docs/design/task-model.md §7）。
// 纪律：纯函数——不读库、不读时钟、不引第三方库；同一对输入永远同一输出（幂等）。

export const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

const BASE = BASE62.length;

const PRIORITY_RANK: Record<string, number> = { critical: 0, high: 1, medium: 2, low: 3 };

function digitOf(char: string): number {
  return BASE62.indexOf(char);
}

/** 空值排后的字符串比较（与 plan-adoc.ts 导出口径一致）；同键由调用方用 planId 兜底 */
function compareNullable(a?: string, b?: string): number {
  if (!a && !b) return 0;
  if (!a) return 1;
  if (!b) return -1;
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * 两个非空键之间取一个字典序严格落在 (prev, next) 之间的 base62 分数索引。
 * 约定：prev 耗尽视作下限 0，next 耗尽视作上限 62。
 */
function midpoint(prev: string, next: string): string {
  let i = 0;
  while (i < prev.length && i < next.length && prev[i] === next[i]) i++;
  const prefix = prev.slice(0, i);
  const a = i < prev.length ? digitOf(prev[i]) : -1; // 左侧耗尽：下限
  const b = i < next.length ? digitOf(next[i]) : BASE; // 右侧耗尽：上限

  if (b - a > 1) return prefix + BASE62[Math.floor((a + b) / 2)];

  if (b - a === 1) {
    // 相邻数字：先保留左侧这一位，再在左侧后缀与上限之间取中；后缀耗尽就补最小位
    const tail = i + 1;
    if (tail < prev.length) return prefix + BASE62[a] + midpoint(prev.slice(tail), "");
    return prefix + BASE62[a] + "0";
  }

  // 同位相同（剥公共前缀后理论上不该出现）：回退到中位字符
  return prefix + BASE62[Math.floor(BASE / 2)];
}

/**
 * 在两个分数索引之间生成新键。null 表示端点：
 * - `sortKeyBetween(null, null)`：列表首位，给中间键；
 * - `sortKeyBetween(prev, null)`：落在 prev 之后；
 * - `sortKeyBetween(null, next)`：落在 next 之前。
 * 纯函数，不依赖任何外部状态。
 */
export function sortKeyBetween(prev: string | null, next: string | null): string {
  if (prev === null && next === null) return BASE62[Math.floor(BASE / 2)];
  if (prev === null) return midpoint("", next ?? "");
  if (next === null) return midpoint(prev, "");
  return midpoint(prev, next);
}

/** 优先级比较：critical > high > medium > low > 空；返回负数 a 在前 */
export function comparePriority(a?: string | null, b?: string | null): number {
  const rank = (p?: string | null): number =>
    p !== undefined && p !== null && PRIORITY_RANK[p] !== undefined ? PRIORITY_RANK[p] : 4;
  return rank(a) - rank(b);
}

/** 排序行（只带排序需要的字段） */
export interface PlanSortRow {
  planId: string;
  scheduledDate?: string;
  dueDate?: string;
  priority?: string;
  sortKey?: string;
}

/**
 * 状态内排序口径（与 adoc 导出一致）：
 * scheduled_date → due_date → priority（critical 在前）→ sort_key → planId（兜底稳定）。
 */
export function comparePlans(a: PlanSortRow, b: PlanSortRow): number {
  return (
    compareNullable(a.scheduledDate, b.scheduledDate) ||
    compareNullable(a.dueDate, b.dueDate) ||
    comparePriority(a.priority, b.priority) ||
    compareNullable(a.sortKey, b.sortKey) ||
    a.planId.localeCompare(b.planId)
  );
}
