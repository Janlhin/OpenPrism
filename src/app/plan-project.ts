// 账本 → plans 投影的纯折叠层（任务模型 v2 第 1 片，docs/design/task-model.md §1/§2）。
// 纪律：本文件纯函数——不读库、不读时钟、不改入参；IO 层在 plan-store.ts。
// 口径：账本是真相，本表只是它的当前态快照；同一 planId 取 seq 最大的存活版本，被 void 指向的版本整条剔除。

import type { LedgerRecord, PlanAttachmentRef, PlanRecord, StatusRecord } from "./ledger";

/** 习惯周期（可续期）：配额只在这几个 scope 下有意义（与 fold.ts isHabitPlan 同口径） */
const HABIT_SCOPES = new Set(["day", "week", "month", "year"]);

/** plans 投影行（camelCase；落库列名在 plan-store.ts 里翻译） */
export interface PlanRow {
  planId: string;
  /** 归属用户；纯函数拿不到 uid，由 IO 层按账本归属补上 */
  uid: string;
  title: string;
  details?: string;
  /** 过渡口径：旧账本没有状态字段，默认 todo；存在存活 done 打卡即 done。
   *  真正的四态状态机（todo/in_progress/testing/done）留到第 6 片 UI 适配再落，本片不写状态流转。 */
  status: "todo" | "in_progress" | "testing" | "done";
  dropped: number;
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
  /** 清单归属（issue #11）：缺省 = 未分组；分组只影响显示，不进状态四态 */
  containerId?: string;
  /** 附件引用位（issue #10）：缺省/空 = 无附件；只存 id/name 引用，不存二进制 */
  attachments?: PlanAttachmentRef[];
  // ── 第 3 片：重复三字段组（随账本折叠上来，重建前后逐行相等） ──
  recurEvery?: number;
  recurUnit?: "day" | "week" | "month";
  recurMode?: "fixed" | "catchup" | "after_done";
  recurBase?: "due" | "start" | "done";
  recurDays?: number;
  recurMonthdays?: number;
  recurLunar?: boolean;
  recurLegal?: boolean;
  recurUntil?: string;
  /** 已折叠到哪条账本 seq（重建水位与对账用） */
  ledgerSeq: number;
  createdTs: number;
  updatedTs: number;
}

/**
 * 账本记录（含 void）→ 当前态投影，每个存活 planId 一行。
 * - 胜出：同 planId 的 plan 版本按 seq 大者胜；被 void.targetSeq 命中的版本剔除。
 * - 全部版本被作废的计划不出行。
 * - createdTs = 该 planId 最早存活版本的 ts；updatedTs = 胜出版本 ts；ledgerSeq = 胜出版本 seq。
 * - details 直搬；habitTimes = timesPerPeriod，只在 scope ∈ day/week/month/year 时有值。
 */
export function projectPlans(records: LedgerRecord[]): PlanRow[] {
  // 被作废的 seq 集合（void 记录本身不进投影）
  const voided = new Set<number>();
  for (const record of records) {
    if (record.kind === "void") voided.add(record.targetSeq);
  }

  // 存活 done 打卡：planId 集合（有任一条存活 done 打卡即记完成；过渡状态口径，见 PlanRow.status 注释）
  const donePlans = new Set<string>();
  for (const record of records) {
    if (record.kind !== "checkin" || !record.done || voided.has(record.seq)) continue;
    donePlans.add(record.planId);
  }

  const winners = new Map<string, PlanRecord>();
  const createdTs = new Map<string, number>();
  // status 状态迁移事件：按 seq 顺序归集（records 已按 seq 排好），回放得到最终状态
  const statusEvents = new Map<string, StatusRecord[]>();
  for (const record of records) {
    if (record.kind !== "status" || voided.has(record.seq)) continue;
    const list = statusEvents.get(record.planId) ?? [];
    list.push(record);
    statusEvents.set(record.planId, list);
  }

  for (const record of records) {
    if (record.kind !== "plan" || voided.has(record.seq)) continue;
    const current = winners.get(record.planId);
    if (current === undefined || record.seq > current.seq) winners.set(record.planId, record);
    createdTs.set(record.planId, Math.min(createdTs.get(record.planId) ?? record.ts, record.ts));
  }

  const rows: PlanRow[] = [];
  for (const [planId, winner] of winners) {
    const habit = HABIT_SCOPES.has(winner.scope);
    // 状态口径：显式 status 事件优先（按 seq 回放）；其次 plan 修订版本自带 status；
    // 旧账本无状态字段时回退「存活 done 打卡即 done，否则 todo」。
    let status: PlanRow["status"] = winner.status ?? (donePlans.has(planId) ? "done" : "todo");
    let dropped = winner.dropped ? 1 : 0;
    let dropReason = winner.dropReason;
    let lastStatusSeq: number | undefined;
    let lastStatusTs: number | undefined;
    const events = statusEvents.get(planId);
    if (events !== undefined) {
      for (const ev of events) {
        status = ev.toStatus;
        dropped = ev.dropped ? 1 : 0;
        dropReason = ev.reason ?? dropReason;
        lastStatusSeq = ev.seq;
        lastStatusTs = ev.ts;
      }
    }
    rows.push({
      planId,
      uid: "",
      title: winner.title,
      ...(winner.details !== undefined ? { details: winner.details } : {}),
      status,
      dropped,
      ...(dropReason !== undefined ? { dropReason } : {}),
      ...(winner.startDate !== undefined ? { startDate: winner.startDate } : {}),
      ...(winner.startTime !== undefined ? { startTime: winner.startTime } : {}),
      ...(winner.scheduledDate !== undefined ? { scheduledDate: winner.scheduledDate } : {}),
      ...(winner.scheduledTime !== undefined ? { scheduledTime: winner.scheduledTime } : {}),
      ...(winner.waitDate !== undefined ? { waitDate: winner.waitDate } : {}),
      ...(winner.waitTime !== undefined ? { waitTime: winner.waitTime } : {}),
      ...(winner.due !== undefined ? { dueDate: winner.due } : {}),
      ...(winner.dueDate !== undefined ? { dueDate: winner.dueDate } : {}),
      ...(winner.dueTime !== undefined ? { dueTime: winner.dueTime } : {}),
      ...(winner.tz !== undefined ? { tz: winner.tz } : { tz: "Asia/Shanghai" }),
      ...(winner.priority !== undefined ? { priority: winner.priority } : {}),
      ...(winner.sortKey !== undefined ? { sortKey: winner.sortKey } : {}),
      ...(habit && winner.timesPerPeriod !== undefined ? { habitTimes: winner.timesPerPeriod } : {}),
      ...(winner.parentId !== undefined ? { parentId: winner.parentId } : {}),
      ...(winner.containerId !== undefined ? { containerId: winner.containerId } : {}),
      ...(winner.attachments !== undefined ? { attachments: winner.attachments } : {}),
      ...(winner.recurEvery !== undefined ? { recurEvery: winner.recurEvery } : {}),
      ...(winner.recurUnit !== undefined ? { recurUnit: winner.recurUnit } : {}),
      ...(winner.recurMode !== undefined ? { recurMode: winner.recurMode } : {}),
      ...(winner.recurBase !== undefined ? { recurBase: winner.recurBase } : {}),
      ...(winner.recurDays !== undefined ? { recurDays: winner.recurDays } : {}),
      ...(winner.recurMonthdays !== undefined ? { recurMonthdays: winner.recurMonthdays } : {}),
      ...(winner.recurLunar !== undefined ? { recurLunar: winner.recurLunar } : {}),
      ...(winner.recurLegal !== undefined ? { recurLegal: winner.recurLegal } : {}),
      ...(winner.recurUntil !== undefined ? { recurUntil: winner.recurUntil } : {}),
      tz: "Asia/Shanghai",
      // 水位取胜出版本与最后一条 status 事件的较大者（增量与重建逐行一致）
      ledgerSeq: Math.max(winner.seq, lastStatusSeq ?? 0),
      createdTs: createdTs.get(planId) ?? winner.ts,
      updatedTs: Math.max(winner.ts, lastStatusTs ?? 0),
    });
  }
  // 稳定排序：重建与增量逐行比对时顺序确定
  rows.sort((a, b) => a.planId.localeCompare(b.planId));
  return rows;
}
