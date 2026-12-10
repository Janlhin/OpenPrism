// 优先级与分数索引排序（任务模型 v2 第 4 片，docs/design/task-model.md §7）。
// 纪律：纯函数——不读库、不读时钟、不引第三方库；同一对输入永远同一输出（幂等）。

export const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

const BASE = BASE62.length;

/** 排序键长度上限：足够宽，覆盖连插很多层后产生的键；只拦异常超长脏数据 */
export const SORT_KEY_MAX_LENGTH = 256;

/** 键字符白名单：base62 内字符；用预编译正则避免逐字符 indexOf 的开销 */
const SORT_KEY_RE = new RegExp(`^[${BASE62}]+$`);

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
 * 约定：prev 耗尽视作下限 -1（哨兵，不查表），next 耗尽视作上限 BASE（哨兵，不查表）。
 * 返回 null 表示该位置在扁平 base62 字典序下不可表示（已贴到下界），由调用方决定是否重排。
 */
function midpoint(prev: string, next: string): string | null {
  let i = 0;
  while (i < prev.length && i < next.length && prev[i] === next[i]) i++;
  const prefix = prev.slice(0, i);
  const a = i < prev.length ? digitOf(prev[i]!) : -1; // 左侧耗尽：下限哨兵
  const b = i < next.length ? digitOf(next[i]!) : BASE; // 右侧耗尽：上限哨兵

  if (b - a > 1) {
    return prefix + BASE62[Math.floor((a + b) / 2)]!;
  }

  if (b - a === 1) {
    const tail = i + 1;
    // 左侧本位之后还有后缀：保留左侧本位，在左侧后缀与上限之间继续取中
    if (tail < prev.length) {
      const inner = midpoint(prev.slice(tail), "");
      return inner === null ? null : prefix + BASE62[a]! + inner;
    }
    // 右侧本位之后还有后缀：保留右侧本位，在下限与右侧后缀之间继续取中
    if (tail < next.length) {
      const inner = midpoint("", next.slice(tail));
      return inner === null ? null : prefix + BASE62[b]! + inner;
    }
    // 两侧本位都耗尽：
    // - 右边界（左侧本位存在）：补最小位后缀，结果略大于左侧本位；
    // - 左边界（左侧耗尽、右侧本位已是最小位且无后缀可借）：`0` 已是 base62 字典序下界，
    //   往前不可表示；返回 null 信号，绝不产出落在错误一侧的键。
    if (a >= 0) {
      return prefix + BASE62[a]! + "0";
    }
    return null;
  }

  // 同位相同（剥公共前缀后理论上不该出现）：回退到中位字符
  return prefix + BASE62[Math.floor(BASE / 2)]!;
}

/**
 * 在两个分数索引之间生成新键。null 表示端点：
 * - `sortKeyBetween(null, null)`：列表首位，给中间键；
 * - `sortKeyBetween(prev, null)`：落在 prev 之后；
 * - `sortKeyBetween(null, next)`：落在 next 之前。
 * 返回 null 表示目标位置已贴到字典序下界、不可表示，调用方应整体重排键，不要把 null 当键落库。
 * 纯函数，不依赖任何外部状态。
 */
export function sortKeyBetween(prev: string | null, next: string | null): string | null {
  if (prev === null && next === null) return BASE62[Math.floor(BASE / 2)];
  if (prev === null) return midpoint("", next ?? "");
  if (next === null) return midpoint(prev, "");
  return midpoint(prev, next);
}

/**
 * 读回校验：判断一个值是否可作为排序键重新落库/参与比较。
 * 口径（实测生成器输出后定，避免自产键读不回）：
 * - 必须是字符串、非空、长度不超上限；
 * - 每个字符都在 base62 白名单内；
 * - 单字符键合法：`sortKeyBetween(null, null)` 直接产出单字符中位键；
 * - 尾随 `0` 的键也合法：相邻数字取中、右边界后缀回退会补 `0`，自产键可能以此结尾；
 *   因此这里不按「长度前缀 / 尾随零」做非规范形态拒绝，只拦字符与长度两类脏数据。
 */
export function isValidSortKey(key: unknown): key is string {
  if (typeof key !== "string") return false;
  if (key.length === 0 || key.length > SORT_KEY_MAX_LENGTH) return false;
  return SORT_KEY_RE.test(key);
}

/** 读回解析：合法原样返回，非法返回 null（调用方按空键兜底排序处理） */
export function parseSortKey(key: unknown): string | null {
  return isValidSortKey(key) ? key : null;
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
