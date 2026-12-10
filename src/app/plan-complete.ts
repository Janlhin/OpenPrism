// 完成流程（任务模型 v2 第 3 片，docs/design/task-model.md §5）。
// 纪律：账本只追加（plan / checkin 事件），一行不 UPDATE/DELETE 账本；投影由 append 路径同事务刷新。
// 判定一律调 plan-recur 纯函数；IO 只在本文件。重复任务绝不原地推日期——保留当期 + 落完成记录 + 开下一期。

import type { DatabaseSync } from "node:sqlite";
import type { Ledger, PlanRecord } from "./ledger";
import type { PlanRow } from "./plan-project";
import { upsertPlanRow } from "./plan-store";
import { dateKey, resolveZone } from "./rtc/tz";
import {
  nextOccurrence,
  validateRecur,
  type RecurBase,
  type RecurMode,
  type RecurSpec,
  type RecurUnit,
} from "./plan-recur";

export interface CompleteDeps {
  db: DatabaseSync;
  now(): number;
  randomUUID(): string;
  ledgerFor(uid: string): Promise<Ledger> | Ledger;
}

export interface CompleteArgs {
  uid: string;
  planId: string;
  /** 完成那天本地日期 YYYY-MM-DD；缺省按计划时区取今天 */
  doneOn?: string;
  /** 显式指定 again（一般不用，默认同 (plan_id, due_date) 最大值 +1） */
  again?: number;
}

export interface CompletionRecord {
  planId: string;
  dueDate: string;
  again: number;
  doneOn: string;
}

export interface CompleteResult {
  completion: CompletionRecord;
  /** 下一期 planId；无下一期（已到 until / 非重复）为 null */
  nextPlanId: string | null;
}

/** plans 表行（读取用；列名与 DDL 对齐） */
interface PlanDbRow {
  plan_id: string;
  uid: string;
  title: string;
  details: string | null;
  status: PlanRow["status"];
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
  recur_every: number | null;
  recur_unit: string | null;
  recur_mode: string | null;
  recur_base: string | null;
  recur_days: number | null;
  recur_monthdays: number | null;
  recur_lunar: number | null;
  recur_legal: number | null;
  recur_until: string | null;
  ledger_seq: number;
  created_ts: number;
  updated_ts: number;
}

/** 库行 → 投影行（完成流程关闭当期时刷新投影用） */
function rowToPlanRow(r: PlanDbRow): PlanRow {
  return {
    planId: r.plan_id,
    uid: r.uid,
    title: r.title,
    ...(r.details !== null ? { details: r.details } : {}),
    status: r.status,
    dropped: r.dropped,
    ...(r.drop_reason !== null ? { dropReason: r.drop_reason } : {}),
    ...(r.start_date !== null ? { startDate: r.start_date } : {}),
    ...(r.start_time !== null ? { startTime: r.start_time } : {}),
    ...(r.scheduled_date !== null ? { scheduledDate: r.scheduled_date } : {}),
    ...(r.scheduled_time !== null ? { scheduledTime: r.scheduled_time } : {}),
    ...(r.wait_date !== null ? { waitDate: r.wait_date } : {}),
    ...(r.wait_time !== null ? { waitTime: r.wait_time } : {}),
    ...(r.due_date !== null ? { dueDate: r.due_date } : {}),
    ...(r.due_time !== null ? { dueTime: r.due_time } : {}),
    tz: r.tz,
    ...(r.priority !== null ? { priority: r.priority } : {}),
    ...(r.sort_key !== null ? { sortKey: r.sort_key } : {}),
    ...(r.habit_times !== null ? { habitTimes: r.habit_times } : {}),
    ...(r.parent_id !== null ? { parentId: r.parent_id } : {}),
    ...(r.recur_every !== null ? { recurEvery: r.recur_every } : {}),
    ...(r.recur_unit !== null ? { recurUnit: r.recur_unit as RecurUnit } : {}),
    ...(r.recur_mode !== null ? { recurMode: r.recur_mode as RecurMode } : {}),
    ...(r.recur_base !== null ? { recurBase: r.recur_base as RecurBase } : {}),
    ...(r.recur_days !== null ? { recurDays: r.recur_days } : {}),
    ...(r.recur_monthdays !== null ? { recurMonthdays: r.recur_monthdays } : {}),
    ...(r.recur_lunar === 1 ? { recurLunar: true } : {}),
    ...(r.recur_legal === 1 ? { recurLegal: true } : {}),
    ...(r.recur_until !== null ? { recurUntil: r.recur_until } : {}),
    ledgerSeq: r.ledger_seq,
    createdTs: r.created_ts,
    updatedTs: r.updated_ts,
  };
}

/** 库行 → 重复配置（无重复字段返回 null） */
function toRecurSpec(r: PlanDbRow): RecurSpec | null {
  if (r.recur_every === null) return null;
  return {
    every: r.recur_every,
    unit: r.recur_unit as RecurUnit,
    mode: r.recur_mode as RecurMode,
    base: r.recur_base as RecurBase,
    ...(r.recur_days !== null ? { days: r.recur_days } : {}),
    ...(r.recur_monthdays !== null ? { monthdays: r.recur_monthdays } : {}),
    ...(r.recur_lunar === 1 ? { lunar: true } : {}),
    ...(r.recur_legal === 1 ? { legal: true } : {}),
    ...(r.recur_until !== null ? { until: r.recur_until } : {}),
  };
}

/**
 * 完成一个计划。
 * - 非重复：落完成记录 + 当期置终态（账本追加 checkin，不 UPDATE 账本）；
 * - 重复：保留当期（终态 + 完成记录），按 nextOccurrence 开下一期（新 planId，parent_id 指回本期）；
 * - 同一 (plan_id, due_date, done_on) 已完成过 → 幂等返回，不重复开新期。
 */
export async function completePlan(deps: CompleteDeps, args: CompleteArgs): Promise<CompleteResult> {
  const { db, now } = deps;
  const row = db.prepare("SELECT * FROM plans WHERE uid = ? AND plan_id = ?").get(args.uid, args.planId) as
    PlanDbRow | undefined;
  if (row === undefined) throw new Error(`计划「${args.planId}」不存在`);

  const zone = resolveZone({ timezone: row.tz }, now());
  const doneOn = args.doneOn ?? dateKey(zone, now());

  const spec = toRecurSpec(row);
  const anchorDate = row.due_date ?? row.start_date ?? doneOn;
  const errors = validateRecur(spec, {
    status: row.status,
    hasStartDate: row.start_date !== null,
    hasDueDate: row.due_date !== null,
    anchorDate,
  }).filter((e) => {
    // 当期已是 done 后的重复完成（again+1）：recur_on_done 是「编辑已完成任务」的写入守卫，
    // 完成流程本身就是把当期置终态，二次补打卡不重复拦这条。其余错误照常抛。
    return !(e.code === "recur_on_done" && row.status === "done");
  });
  if (errors.length > 0) throw new Error(errors.map((e) => e.message).join("；"));

  // 完成的是哪一期：优先 due_date，再 scheduled_date，再没有就用完成当天
  const dueDate = row.due_date ?? row.scheduled_date ?? doneOn;

  // 幂等守卫：同一期同一天已完成过 → 不重复落记录、不重复开新期
  const existing = db
    .prepare("SELECT again, done_on FROM plan_completions WHERE plan_id = ? AND due_date = ? ORDER BY again DESC")
    .all(args.planId, dueDate) as { again: number; done_on: string }[];
  const sameDay = existing.find((e) => e.done_on === doneOn);
  if (sameDay !== undefined) {
    const child = db
      .prepare("SELECT plan_id FROM plans WHERE uid = ? AND parent_id = ? LIMIT 1")
      .get(args.uid, args.planId) as { plan_id: string } | undefined;
    return {
      completion: { planId: args.planId, dueDate, again: sameDay.again, doneOn },
      nextPlanId: child?.plan_id ?? null,
    };
  }

  const again = args.again ?? (existing.length > 0 ? Math.max(...existing.map((e) => e.again)) + 1 : 0);

  // ① 账本追加打卡（投影状态由本流程收尾时一并刷新）；账本一行不 UPDATE/DELETE
  const ledger = await deps.ledgerFor(args.uid);
  await ledger.append({ kind: "checkin", source: "ui", planId: args.planId, at: now(), done: true }, now());

  // ② 落完成记录
  db.prepare("INSERT INTO plan_completions (plan_id, due_date, again, done_on) VALUES (?, ?, ?, ?)").run(
    args.planId,
    dueDate,
    again,
    doneOn,
  );

  // ③ 当期置终态（投影层刷新；账本里当期 plan 事件原样保留）
  const closed: PlanRow = { ...rowToPlanRow(row), status: "done", updatedTs: now() };
  upsertPlanRow({ db, uid: args.uid }, closed);

  // ④ 重复任务：开下一期（非重复到此为止）
  let nextPlanId: string | null = null;
  if (spec !== null) {
    // 本期已有衍生期（上一次完成开过）→ 复用，不再重复开新期（A5-3/A5-4 幂等）
    const existingChild = db
      .prepare("SELECT plan_id FROM plans WHERE uid = ? AND parent_id = ? LIMIT 1")
      .get(args.uid, args.planId) as { plan_id: string } | undefined;
    if (existingChild !== undefined) {
      nextPlanId = existingChild.plan_id;
    } else {
      const anchor = spec.base === "start" ? row.start_date : spec.base === "done" ? doneOn : row.due_date;
      const anchorForNext = anchor ?? dueDate;
      const nextDate = nextOccurrence(spec, anchorForNext, doneOn);

      // nextDate 为 null：超出历表窗口，没有下一次——不开新期，按现有路径留旧期；
      // until 已到：同样不再开新期。
      if (nextDate !== null && (spec.until === undefined || nextDate <= spec.until)) {
        const newPlanId = `plan-${deps.randomUUID().slice(0, 8)}`;
        // 谱系口径：本期已有母任务就沿用祖先，否则指回本期本身（链 child → parent）
        const parentId = row.parent_id ?? args.planId;
        const child: Omit<PlanRecord, "seq" | "ts"> = {
          kind: "plan",
          source: "ui",
          planId: newPlanId,
          title: row.title,
          scope: "deadline",
          ...(row.details !== null ? { details: row.details } : {}),
          parentId,
          recurEvery: spec.every,
          recurUnit: spec.unit,
          recurMode: spec.mode,
          recurBase: spec.base,
          ...(spec.days !== undefined ? { recurDays: spec.days } : {}),
          ...(spec.monthdays !== undefined ? { recurMonthdays: spec.monthdays } : {}),
          ...(spec.lunar === true ? { recurLunar: true } : {}),
          ...(spec.legal === true ? { recurLegal: true } : {}),
          ...(spec.until !== undefined ? { recurUntil: spec.until } : {}),
          // 下一期日期落 legacy due 列（随账本持久化，重建不丢）
          due: nextDate,
        };
        await ledger.append(child, now());
        nextPlanId = newPlanId;
      }
    }
  }

  return { completion: { planId: args.planId, dueDate, again, doneOn }, nextPlanId };
}
