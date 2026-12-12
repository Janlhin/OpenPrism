// 任务模型 v2 第 6 片 · plans 投影读口子（docs/design/task-model.md §3/§6/§7）。
// 纪律：只读投影表 + 依赖表，不写库；排序直接复用 plan-sort.ts 的 comparePlans，前端/本层不另造一套。
// hard 前置未完成：后续仍在列表可见（不剔除），带 blocked/blockers/blockerTitles，由界面标「等前置」；
// 「现在做」区只挑未被 hard 拦截的条目（调用方按 blocked 过滤）。

import type { DatabaseSync } from "node:sqlite";
import type { PlanStatus } from "./plan-deps";
import type { PlanAttachmentRef } from "./ledger";
import { runnableToday } from "./plan-deps-store";
import { listContainers } from "./plan-containers-store";
import { comparePlans, parseSortKey } from "./plan-sort";

/** plans 表行（列名与 DDL 对齐；与 plan-complete.ts / plan-export.ts 同口径） */
interface PlanDbRow {
  plan_id: string;
  uid: string;
  title: string;
  details: string | null;
  status: PlanStatus;
  dropped: number;
  drop_reason: string | null;
  start_date: string | null;
  start_time: string | null;
  scheduled_date: string | null;
  scheduled_time: string | null;
  wait_date: string | null;
  wait_time: string | null;
  due_date: string | null;
  due_time: string | null;
  tz: string;
  priority: string | null;
  sort_key: string | null;
  habit_times: number | null;
  parent_id: string | null;
  container_id: string | null;
  attachments_json: string | null;
  recur_every: number | null;
  recur_unit: string | null;
  recur_mode: string | null;
  recur_base: string | null;
  recur_days: number | null;
  recur_monthdays: number | null;
  recur_lunar: number | null;
  recur_legal: number | null;
  recur_until: string | null;
}

/** 投影计划行（HTTP 面输出形态；camelCase，空字段整段省略） */
export interface ProjectionPlanView {
  planId: string;
  title: string;
  details?: string;
  status: PlanStatus;
  dropped: boolean;
  dropReason?: string;
  startDate?: string;
  startTime?: string;
  scheduledDate?: string;
  scheduledTime?: string;
  waitDate?: string;
  waitTime?: string;
  dueDate?: string;
  dueTime?: string;
  tz: string;
  priority?: string;
  sortKey?: string;
  habitTimes?: number;
  parentId?: string;
  /** 清单归属（issue #11）：缺省 = 未分组；分组只影响显示 */
  containerId?: string;
  /** 清单名（按 containerId 关联 plan_containers 带出；清单被删后此段省略） */
  containerName?: string;
  /** 附件引用位（issue #10）：缺省/空 = 无附件；只存 id/name 引用，不存二进制 */
  attachments?: PlanAttachmentRef[];
  recurEvery?: number;
  recurUnit?: "day" | "week" | "month";
  recurMode?: "fixed" | "catchup" | "after_done";
  recurBase?: "due" | "start" | "done";
  recurDays?: number;
  recurMonthdays?: number;
  recurLunar?: boolean;
  recurLegal?: boolean;
  recurUntil?: string;
  /** 被 hard 前置拦截：不进「现在做」，但留在列表里 */
  blocked: boolean;
  /** 未完成前置的 planId 列表（hard 拦截 + soft 提示，口径同 runnableToday） */
  blockers: string[];
  /** 前置标题列表（与 blockers 一一对应；查不到标题时回退 planId） */
  blockerTitles: string[];
  /** 等前置文案（有 blockers 时给出；面向用户，不出现内部字段名） */
  blockedReason?: string;
  // ── 兼容旧前端契约（账本折叠面的字段名，投影面按值回填，旧分支零感知） ──
  done: boolean;
  due?: string;
}

export interface PlanReadDeps {
  db: DatabaseSync;
  now(): number;
  /** 今天日期 YYYY-MM-DD（runnableToday 预留口径） */
  today: string;
}

/** 库行 → 视图行；脏排序键读回时按「无分数索引」处理，回落到 planId 兜底，不把脏值带上视图 */
function toView(row: PlanDbRow, containerName?: string): ProjectionPlanView {
  const sortKey = parseSortKey(row.sort_key);
  return {
    planId: row.plan_id,
    title: row.title,
    ...(row.details !== null ? { details: row.details } : {}),
    status: row.status,
    dropped: row.dropped === 1,
    ...(row.drop_reason !== null ? { dropReason: row.drop_reason } : {}),
    ...(row.start_date !== null ? { startDate: row.start_date } : {}),
    ...(row.start_time !== null ? { startTime: row.start_time } : {}),
    ...(row.scheduled_date !== null ? { scheduledDate: row.scheduled_date } : {}),
    ...(row.scheduled_time !== null ? { scheduledTime: row.scheduled_time } : {}),
    ...(row.wait_date !== null ? { waitDate: row.wait_date } : {}),
    ...(row.wait_time !== null ? { waitTime: row.wait_time } : {}),
    ...(row.due_date !== null ? { dueDate: row.due_date } : {}),
    ...(row.due_time !== null ? { dueTime: row.due_time } : {}),
    tz: row.tz,
    ...(row.priority !== null ? { priority: row.priority } : {}),
    ...(sortKey !== null ? { sortKey } : {}),
    ...(row.habit_times !== null ? { habitTimes: row.habit_times } : {}),
    ...(row.parent_id !== null ? { parentId: row.parent_id } : {}),
    ...(row.container_id !== null
      ? { containerId: row.container_id, ...(containerName !== undefined ? { containerName } : {}) }
      : {}),
    ...(row.attachments_json !== null ? { attachments: JSON.parse(row.attachments_json) as PlanAttachmentRef[] } : {}),
    ...(row.recur_every !== null ? { recurEvery: row.recur_every } : {}),
    ...(row.recur_unit !== null ? { recurUnit: row.recur_unit as ProjectionPlanView["recurUnit"] } : {}),
    ...(row.recur_mode !== null ? { recurMode: row.recur_mode as ProjectionPlanView["recurMode"] } : {}),
    ...(row.recur_base !== null ? { recurBase: row.recur_base as ProjectionPlanView["recurBase"] } : {}),
    ...(row.recur_days !== null ? { recurDays: row.recur_days } : {}),
    ...(row.recur_monthdays !== null ? { recurMonthdays: row.recur_monthdays } : {}),
    ...(row.recur_lunar === 1 ? { recurLunar: true } : {}),
    ...(row.recur_legal === 1 ? { recurLegal: true } : {}),
    ...(row.recur_until !== null ? { recurUntil: row.recur_until } : {}),
    blocked: false,
    blockers: [],
    blockerTitles: [],
    done: row.status === "done",
    ...(row.due_date !== null ? { due: row.due_date } : {}),
  };
}

/**
 * 读该用户全部存活计划的投影视图：
 * 1. plans 投影表全量取出；
 * 2. runnableToday 汇总 hard 拦截 / blockers；
 * 3. 按 comparePlans（scheduled → due → priority → sort_key → planId）稳定排序。
 */
export function listProjectionPlans(deps: PlanReadDeps, uid: string): ProjectionPlanView[] {
  const rows = deps.db.prepare("SELECT * FROM plans WHERE uid = ?").all(uid) as unknown as PlanDbRow[];

  const containerNames = new Map(listContainers(deps.db, uid).map((c) => [c.containerId, c.name] as const));
  const byId = new Map(rows.map((r) => [r.plan_id, r] as const));
  const runnable = runnableToday({ db: deps.db, now: deps.now, today: deps.today }, uid);
  const blockedBy = new Map(runnable.blocked.map((b) => [b.planId, b.blockers] as const));

  const views = rows.map((row) => {
    const view = toView(row, row.container_id !== null ? containerNames.get(row.container_id) : undefined);
    const blockers = blockedBy.get(view.planId) ?? [];
    if (blockers.length > 0) {
      view.blocked = true;
      view.blockers = blockers;
      view.blockerTitles = blockers.map((id) => byId.get(id)?.title ?? id);
      view.blockedReason = `等前置：${view.blockerTitles.join("、")}`;
    }
    return view;
  });

  return views.sort((a, b) => comparePlans(a, b));
}
