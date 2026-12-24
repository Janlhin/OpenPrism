// plans 投影表的 IO 层（任务模型 v2 第 1 片，docs/design/task-model.md §1/§9）。
// 纯折叠在 plan-project.ts；本文件只负责落库、全量重建与存量迁移。
// 纪律：账本 ledger_entries 只追加，本层一行不删账本；投影行只能由账本派生。
// 事务边界：upsertPlanFromRecord 内部不开事务——由调用方负责
// （Ledger.append 把账本插入与投影 upsert 包在同一事务；重建函数自己包裹事务）。

import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import type { LedgerRecord, PlanAttachmentRef, PlanRecord, StatusRecord } from "./ledger";
import { rowToLedgerRecord } from "./ledger";
import { projectPlans, type PlanRow } from "./plan-project";
import { resolvePlanTimes, type PlanTimeContext, type PlanTimeInput } from "./plan-time";

/** 习惯周期（与 plan-project.ts / fold.ts isHabitPlan 同口径） */
const HABIT_SCOPES = new Set(["day", "week", "month", "year"]);

const DAY_MS = 86400000;

/** 新三时间形态的可选字段（旧 scope 账本记录不带这些；校验开启时才参与 resolvePlanTimes） */
export interface PlanTimeFields {
  startDate?: string;
  startTime?: string;
  scheduledDate?: string;
  scheduledTime?: string;
  waitDate?: string;
  waitTime?: string;
  dueDate?: string;
  dueTime?: string;
  tz?: string;
}

export interface PlanStoreDeps {
  db: DatabaseSync;
  /** 注入时钟（预留口子：本片周期映射一律以账本 ts 为锚，不读当前时钟） */
  now(): number;
  uid: string;
  /** 调用方显式给的档案时区；缺省时从 users 行读 */
  userTimezone?: string | null;
  userOffsetMinutes?: number | null;
}

const INSERT_SQL = `
  INSERT INTO plans (
    plan_id, uid, title, details, status, dropped, drop_reason,
    start_date, start_time, scheduled_date, scheduled_time,
    wait_date, wait_time, due_date, due_time, tz,
    priority, sort_key, habit_times, parent_id, container_id, attachments_json,
    recur_every, recur_unit, recur_mode, recur_base, recur_days, recur_monthdays,
    recur_lunar, recur_legal, recur_until,
    ledger_seq, created_ts, updated_ts
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
`;

// 冲突时只更新投影列：created_ts 保留最早版本（不被修订覆盖）；
// priority/sort_key 本片不写逻辑（第 4 片），冲突时不覆盖既有值。
const UPSERT_SQL = `${INSERT_SQL}
  ON CONFLICT(plan_id) DO UPDATE SET
    uid = excluded.uid,
    title = excluded.title,
    details = excluded.details,
    status = excluded.status,
    dropped = excluded.dropped,
    drop_reason = excluded.drop_reason,
    start_date = excluded.start_date,
    start_time = excluded.start_time,
    scheduled_date = excluded.scheduled_date,
    scheduled_time = excluded.scheduled_time,
    wait_date = excluded.wait_date,
    wait_time = excluded.wait_time,
    due_date = excluded.due_date,
    due_time = excluded.due_time,
    tz = excluded.tz,
    habit_times = excluded.habit_times,
    parent_id = excluded.parent_id,
    container_id = excluded.container_id,
    attachments_json = excluded.attachments_json,
    recur_every = excluded.recur_every,
    recur_unit = excluded.recur_unit,
    recur_mode = excluded.recur_mode,
    recur_base = excluded.recur_base,
    recur_days = excluded.recur_days,
    recur_monthdays = excluded.recur_monthdays,
    recur_lunar = excluded.recur_lunar,
    recur_legal = excluded.recur_legal,
    recur_until = excluded.recur_until,
    ledger_seq = excluded.ledger_seq,
    updated_ts = excluded.updated_ts
`;

/** 投影行 → 落库参数（null 与 undefined 统一落 NULL） */
function rowParams(uid: string, row: PlanRow): SQLInputValue[] {
  return [
    row.planId,
    uid,
    row.title,
    row.details ?? null,
    row.status,
    row.dropped,
    row.dropReason ?? null,
    row.startDate ?? null,
    row.startTime ?? null,
    row.scheduledDate ?? null,
    row.scheduledTime ?? null,
    row.waitDate ?? null,
    row.waitTime ?? null,
    row.dueDate ?? null,
    row.dueTime ?? null,
    row.tz,
    row.priority ?? null,
    row.sortKey ?? null,
    row.habitTimes ?? null,
    row.parentId ?? null,
    row.containerId ?? null,
    row.attachments !== undefined && row.attachments.length > 0 ? JSON.stringify(row.attachments) : null,
    row.recurEvery ?? null,
    row.recurUnit ?? null,
    row.recurMode ?? null,
    row.recurBase ?? null,
    row.recurDays ?? null,
    row.recurMonthdays ?? null,
    row.recurLunar ? 1 : 0,
    row.recurLegal ? 1 : 0,
    row.recurUntil ?? null,
    row.ledgerSeq,
    row.createdTs,
    row.updatedTs,
  ];
}

/** 该 planId 是否存在存活 done 打卡（void 指向的打卡剔除）——过渡状态口径，与 projectPlans 一致 */
function hasLiveDoneCheckin(db: DatabaseSync, uid: string, planId: string): boolean {
  const row = db
    .prepare(
      `SELECT 1 FROM ledger_entries r
       WHERE r.uid = ? AND r.kind = 'checkin' AND r.checkin_plan_id = ? AND r.done = 1
         AND NOT EXISTS (SELECT 1 FROM ledger_entries v WHERE v.uid = r.uid AND v.kind = 'void' AND v.target_seq = r.seq)
       LIMIT 1`,
    )
    .get(uid, planId);
  return row !== undefined;
}

/** 单条 plan 事件 → 投影行（不负责事务；调用方包事务） */
function rowFromRecord(uid: string, record: PlanRecord & PlanTimeFields, status: PlanRow["status"]): PlanRow {
  const habit = HABIT_SCOPES.has(record.scope);
  return {
    planId: record.planId,
    uid,
    title: record.title,
    ...(record.details !== undefined ? { details: record.details } : {}),
    // 显式状态优先（第 6 片修订版本携带）；未携带时用调用方给的打卡回退口径
    status: record.status ?? status,
    dropped: record.dropped ? 1 : 0,
    ...(record.dropReason !== undefined ? { dropReason: record.dropReason } : {}),
    ...(record.startDate !== undefined ? { startDate: record.startDate } : {}),
    ...(record.startTime !== undefined ? { startTime: record.startTime } : {}),
    ...(record.scheduledDate !== undefined ? { scheduledDate: record.scheduledDate } : {}),
    ...(record.scheduledTime !== undefined ? { scheduledTime: record.scheduledTime } : {}),
    ...(record.waitDate !== undefined ? { waitDate: record.waitDate } : {}),
    ...(record.waitTime !== undefined ? { waitTime: record.waitTime } : {}),
    ...(record.due !== undefined ? { dueDate: record.due } : {}),
    ...(record.dueDate !== undefined ? { dueDate: record.dueDate } : {}),
    ...(record.dueTime !== undefined ? { dueTime: record.dueTime } : {}),
    ...(record.parentId !== undefined ? { parentId: record.parentId } : {}),
    ...(record.containerId !== undefined ? { containerId: record.containerId } : {}),
    ...(record.attachments !== undefined ? { attachments: record.attachments } : {}),
    ...(record.recurEvery !== undefined ? { recurEvery: record.recurEvery } : {}),
    ...(record.recurUnit !== undefined ? { recurUnit: record.recurUnit } : {}),
    ...(record.recurMode !== undefined ? { recurMode: record.recurMode } : {}),
    ...(record.recurBase !== undefined ? { recurBase: record.recurBase } : {}),
    ...(record.recurDays !== undefined ? { recurDays: record.recurDays } : {}),
    ...(record.recurMonthdays !== undefined ? { recurMonthdays: record.recurMonthdays } : {}),
    ...(record.recurLunar !== undefined ? { recurLunar: record.recurLunar } : {}),
    ...(record.recurLegal !== undefined ? { recurLegal: record.recurLegal } : {}),
    ...(record.recurUntil !== undefined ? { recurUntil: record.recurUntil } : {}),
    ...(record.priority !== undefined ? { priority: record.priority } : {}),
    ...(record.sortKey !== undefined ? { sortKey: record.sortKey } : {}),
    ...(habit && record.timesPerPeriod !== undefined ? { habitTimes: record.timesPerPeriod } : {}),
    tz: record.tz ?? "Asia/Shanghai",
    ledgerSeq: record.seq,
    createdTs: record.ts,
    updatedTs: record.ts,
  };
}

/** 记录上的新时间字段 → resolvePlanTimes 入参（旧 scope 字段不参与校验） */
function toTimeInput(record: PlanTimeFields): PlanTimeInput {
  const input: PlanTimeInput = {};
  if (record.startDate !== undefined || record.startTime !== undefined) {
    input.start = { date: record.startDate, time: record.startTime };
  }
  if (record.scheduledDate !== undefined || record.scheduledTime !== undefined) {
    input.scheduled = { date: record.scheduledDate, time: record.scheduledTime };
  }
  if (record.waitDate !== undefined || record.waitTime !== undefined) {
    input.wait = { date: record.waitDate, time: record.waitTime };
  }
  if (record.dueDate !== undefined || record.dueTime !== undefined) {
    input.due = { date: record.dueDate, time: record.dueTime };
  }
  if (record.tz !== undefined) input.tz = record.tz;
  return input;
}

/** 档案时区上下文：deps 显式给优先；否则从 users 行读（行不存在按未知处理） */
function readContext(db: DatabaseSync, deps: PlanStoreDeps): PlanTimeContext {
  if (deps.userTimezone !== undefined || deps.userOffsetMinutes !== undefined) {
    return { userTimezone: deps.userTimezone ?? null, userOffsetMinutes: deps.userOffsetMinutes ?? null };
  }
  const row = db.prepare("SELECT timezone, tz_offset_minutes FROM users WHERE uid = ?").get(deps.uid) as
    { timezone: string | null; tz_offset_minutes: number | null } | undefined;
  return { userTimezone: row?.timezone ?? null, userOffsetMinutes: row?.tz_offset_minutes ?? null };
}

/** plans 表行（读取用；列名与 DDL 对齐，与 plan-complete.ts 同口径） */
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
  ledger_seq: number;
  created_ts: number;
  updated_ts: number;
}

/** 库行 → 投影行（完成流程关闭当期 / status 事件回放刷新投影用） */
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
    ...(r.container_id !== null ? { containerId: r.container_id } : {}),
    ...(r.attachments_json !== null ? { attachments: JSON.parse(r.attachments_json) as PlanAttachmentRef[] } : {}),
    ...(r.recur_every !== null ? { recurEvery: r.recur_every } : {}),
    ...(r.recur_unit !== null ? { recurUnit: r.recur_unit as PlanRow["recurUnit"] } : {}),
    ...(r.recur_mode !== null ? { recurMode: r.recur_mode as PlanRow["recurMode"] } : {}),
    ...(r.recur_base !== null ? { recurBase: r.recur_base as PlanRow["recurBase"] } : {}),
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

/** 裸投影行 → upsert（不做账本映射、不做校验；完成流程关闭当期等场景直接刷新投影用） */
export function upsertPlanRow(deps: { db: DatabaseSync; uid: string }, row: PlanRow): void {
  deps.db.prepare(UPSERT_SQL).run(...rowParams(deps.uid, row));
}

/**
 * status 事件回放刷新投影：读当期投影行，按事件覆盖状态/放弃标记，其余列原样保留。
 * 计划不存在时不落投影（写服务已守存在性）；内部不开事务（调用方负责）。
 */
export function upsertPlanStatus(deps: PlanStoreDeps, record: StatusRecord): void {
  const existing = deps.db.prepare("SELECT * FROM plans WHERE uid = ? AND plan_id = ?").get(deps.uid, record.planId) as
    PlanDbRow | undefined;
  if (existing === undefined) return;
  const row = rowToPlanRow(existing);
  row.status = record.toStatus;
  row.dropped = record.dropped ? 1 : 0;
  row.dropReason = record.reason ?? row.dropReason;
  // 水位推到本条 status 事件：增量与全量重建逐行一致
  row.ledgerSeq = record.seq;
  row.updatedTs = deps.now();
  upsertPlanRow({ db: deps.db, uid: deps.uid }, row);
}

/**
 * 单条 plan 事件 → upsert 一行投影（不负责事务，内部不开 BEGIN/COMMIT）。
 * 只写投影列，不碰账本；created_ts 由冲突子句保留最早版本。
 *
 * options.validate：缺省/true = 先 resolvePlanTimes，校验失败把中文错误抛出（调用方事务回滚）；
 * 显式 false = 跳过校验，供全量重建/存量迁移/旧 scope 账本回放走（否则存量脏数据会把重建卡死，A3-6 守住）。
 */
export function upsertPlanFromRecord(
  deps: PlanStoreDeps,
  record: PlanRecord & PlanTimeFields,
  options?: { validate?: boolean },
): void {
  const status = hasLiveDoneCheckin(deps.db, deps.uid, record.planId) ? "done" : "todo";
  let row = rowFromRecord(deps.uid, record, status);
  if (options?.validate !== false) {
    const result = resolvePlanTimes(toTimeInput(record), readContext(deps.db, deps));
    if (!result.ok) throw new Error(result.errors.map((e) => e.message).join("；"));
    const t = result.times;
    row = {
      ...row,
      ...(t.startDate !== undefined ? { startDate: t.startDate } : {}),
      ...(t.startTime !== undefined ? { startTime: t.startTime } : {}),
      ...(t.scheduledDate !== undefined ? { scheduledDate: t.scheduledDate } : {}),
      ...(t.scheduledTime !== undefined ? { scheduledTime: t.scheduledTime } : {}),
      ...(t.waitDate !== undefined ? { waitDate: t.waitDate } : {}),
      ...(t.waitTime !== undefined ? { waitTime: t.waitTime } : {}),
      ...(t.dueDate !== undefined ? { dueDate: t.dueDate } : {}),
      ...(t.dueTime !== undefined ? { dueTime: t.dueTime } : {}),
      tz: t.tz,
    };
  }
  upsertPlanRow({ db: deps.db, uid: deps.uid }, row);
}

/** 读某用户（或全库）账本行并映射为记录；未知 kind 容错跳过（与 Ledger.open 同口径） */
function readRecords(db: DatabaseSync, uid?: string): LedgerRecord[] {
  const sql =
    uid === undefined
      ? "SELECT * FROM ledger_entries ORDER BY uid, seq"
      : "SELECT * FROM ledger_entries WHERE uid = ? ORDER BY seq";
  const rows = (uid === undefined ? db.prepare(sql).all() : db.prepare(sql).all(uid)) as unknown as Parameters<
    typeof rowToLedgerRecord
  >[0][];
  const out: LedgerRecord[] = [];
  for (const row of rows) {
    const record = rowToLedgerRecord(row);
    if (record !== null) out.push(record);
  }
  return out;
}

/**
 * 全量对齐投影：同一事务内 DELETE 该 uid 旧投影 → 按账本折叠结果逐行 INSERT。
 * 事务异常 ROLLBACK，账本与投影都不留半成品。
 */
export function projectLedger(db: DatabaseSync, uid: string): { upserted: number } {
  const rows = projectPlans(readRecords(db, uid)).map((row) => ({ ...row, uid }));
  let upserted = 0;
  db.exec("BEGIN IMMEDIATE");
  try {
    db.prepare("DELETE FROM plans WHERE uid = ?").run(uid);
    const insert = db.prepare(INSERT_SQL);
    for (const row of rows) {
      insert.run(...rowParams(uid, row));
      upserted += 1;
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  return { upserted };
}

/**
 * 对外重建入口：uid 省略 = 全库逐用户对齐。
 * 返回删除的旧投影行数与写入的投影行数（重建前后逐行相等由 A1-4 单测守护）。
 */
export function rebuildPlans(db: DatabaseSync, uid?: string): { deleted: number; upserted: number } {
  const uids =
    uid !== undefined
      ? [uid]
      : (db.prepare("SELECT DISTINCT uid FROM plans").all() as unknown as { uid: string }[]).map((r) => r.uid);
  let deleted = 0;
  let upserted = 0;
  for (const u of uids) {
    const before = (db.prepare("SELECT COUNT(*) AS n FROM plans WHERE uid = ?").get(u) as unknown as { n: number }).n;
    const res = projectLedger(db, u);
    deleted += before;
    upserted += res.upserted;
  }
  return { deleted, upserted };
}

// ── 存量迁移（docs §9）：未被 void 的最新 plan 版本 → plans 行；幂等（主键 + ON CONFLICT DO UPDATE） ──

function shift(ts: number, offsetMinutes: number): number {
  return ts + offsetMinutes * 60000;
}

function localParts(ts: number, offset: number): { year: number; month: number; date: number; weekday: number } {
  const d = new Date(shift(ts, offset));
  return { year: d.getUTCFullYear(), month: d.getUTCMonth(), date: d.getUTCDate(), weekday: d.getUTCDay() };
}

function dateString(parts: { year: number; month: number; date: number }): string {
  const mm = String(parts.month + 1).padStart(2, "0");
  const dd = String(parts.date).padStart(2, "0");
  return `${parts.year}-${mm}-${dd}`;
}

function dayKey(ts: number, offset: number): number {
  return Math.floor(shift(ts, offset) / DAY_MS);
}

/** 本周一的 dayKey（当地周一为一周之始；与 fold.ts weekKey 同口径） */
function weekMondayKey(ts: number, offset: number): number {
  const { weekday } = localParts(ts, offset);
  return dayKey(ts, offset) - ((weekday + 6) % 7);
}

/** 用户档案时区 → IANA 名（迁移只搬不校验）：已有 IANA 原样保留；旧偏移只认 +480=上海、0=UTC，其余先落上海 */
function tzLabelFor(row: { timezone: string | null; tz_offset_minutes: number | null }): string {
  if (row.timezone !== null && row.timezone !== "") return row.timezone;
  if (row.tz_offset_minutes === 480) return "Asia/Shanghai";
  if (row.tz_offset_minutes === 0) return "UTC";
  return "Asia/Shanghai";
}

/**
 * 旧 scope → 新三时间映射（周期边界照 fold.ts 既有判定搬，不另造口径；锚点 = 计划创建 ts）：
 * - deadline：due 原样落 due_date；
 * - ndays：due_date = 创建当天 + ndays（fold 窗口 [创建当天, 创建当天+ndays)）；
 * - day：scheduled/due 都是创建当天；
 * - week：scheduled = 本周一，due = 本周日；
 * - month：scheduled = 创建当天，due = 当月最后一天；
 * - year：scheduled = 创建当天，due = 当年 12-31。
 */
function mapScope(winner: PlanRecord, offset: number): { scheduledDate?: string; dueDate?: string } {
  switch (winner.scope) {
    case "deadline":
      return winner.due !== undefined ? { dueDate: winner.due } : {};
    case "ndays": {
      const key = dayKey(winner.ts, offset) + Math.max(1, winner.ndays ?? 1);
      return { dueDate: dateString(localParts(key * DAY_MS, offset)) };
    }
    case "day": {
      const d = dateString(localParts(winner.ts, offset));
      return { scheduledDate: d, dueDate: d };
    }
    case "week": {
      const monday = weekMondayKey(winner.ts, offset);
      return {
        scheduledDate: dateString(localParts(monday * DAY_MS, offset)),
        dueDate: dateString(localParts((monday + 6) * DAY_MS, offset)),
      };
    }
    case "month": {
      const p = localParts(winner.ts, offset);
      // Date.UTC(y, m+1, 0) = 当月最后一天 00:00 UTC（day-0 回退一天，避开 1ms 边界蹭到次月）
      const last = localParts(Date.UTC(p.year, p.month + 1, 0), offset);
      return { scheduledDate: dateString(p), dueDate: dateString(last) };
    }
    case "year": {
      const p = localParts(winner.ts, offset);
      return { scheduledDate: dateString(p), dueDate: `${p.year}-12-31` };
    }
  }
}

/** 版本自带的三时间（与增量写入 rowFromRecord 同口径：显式 dueDate 优先于旧 due）；一个都没有返回 null */
function explicitTimes(winner: PlanRecord): PlanTimeFields | null {
  const { startDate, scheduledDate, waitDate, dueDate } = winner;
  if ([startDate, scheduledDate, waitDate, dueDate].every((date) => date === undefined)) return null;
  const { startTime, scheduledTime, waitTime, dueTime } = winner;
  return {
    startDate,
    startTime,
    scheduledDate,
    scheduledTime,
    waitDate,
    waitTime,
    dueDate: dueDate ?? winner.due,
    dueTime,
  };
}

/**
 * 存量账本 → plans 投影迁移（幂等：plan_id 主键 + ON CONFLICT DO UPDATE，同库连跑两次行数不变）。
 * 只取未被 void 的最新 kind='plan' 版本；账本一行不删。
 * 返回 upserted = 写入/刷新的投影行数；skipped = 被作废的 plan 版本数。
 */
export function migrateLedgerToPlans(db: DatabaseSync): { upserted: number; skipped: number } {
  const rows = db.prepare("SELECT * FROM ledger_entries ORDER BY uid, seq").all() as unknown as Array<
    Parameters<typeof rowToLedgerRecord>[0] & { uid: string }
  >;
  const sealed: { uid: string; record: LedgerRecord }[] = [];
  for (const row of rows) {
    const record = rowToLedgerRecord(row);
    if (record !== null) sealed.push({ uid: row.uid, record });
  }

  // seq 是用户内编号：全库一起读时必须带上 uid，否则甲的作废会命中乙的同号记录
  const voided = new Set<string>();
  for (const { uid, record } of sealed) {
    if (record.kind === "void") voided.add(`${uid}::${record.targetSeq}`);
  }

  // 用户档案时区：uid → { IANA 名, 偏移分钟 }（缺省 null，边界计算按 0）
  const tzByUid = new Map<string, { timezone: string | null; tz_offset_minutes: number | null }>();
  for (const row of db.prepare("SELECT uid, timezone, tz_offset_minutes FROM users").all() as unknown as {
    uid: string;
    timezone: string | null;
    tz_offset_minutes: number | null;
  }[]) {
    tzByUid.set(row.uid, row);
  }

  const donePlans = new Set<string>();
  const byPlan = new Map<string, { uid: string; versions: PlanRecord[] }>();
  // status 状态迁移事件：按 seq 顺序归集（sealed 已按 seq 排好），回放得到最终状态
  const statusEvents = new Map<string, StatusRecord[]>();
  let skipped = 0;
  for (const { uid, record } of sealed) {
    if (record.kind === "checkin") {
      if (record.done && !voided.has(`${uid}::${record.seq}`)) donePlans.add(`${uid}::${record.planId}`);
      continue;
    }
    if (record.kind === "status") {
      if (voided.has(`${uid}::${record.seq}`)) continue;
      const key = `${uid}::${record.planId}`;
      const list = statusEvents.get(key) ?? [];
      list.push(record);
      statusEvents.set(key, list);
      continue;
    }
    if (record.kind !== "plan") continue;
    if (voided.has(`${uid}::${record.seq}`)) {
      skipped += 1;
      continue;
    }
    const key = `${uid}::${record.planId}`;
    const entry = byPlan.get(key) ?? { uid, versions: [] };
    entry.versions.push(record);
    byPlan.set(key, entry);
  }

  let upserted = 0;
  const upsert = db.prepare(UPSERT_SQL);
  for (const [key, entry] of byPlan) {
    const winner = entry.versions.reduce((a, b) => (b.seq > a.seq ? b : a));
    const createdTs = Math.min(...entry.versions.map((v) => v.ts));
    const offset = tzByUid.get(entry.uid)?.tz_offset_minutes ?? null;
    // 版本自带三时间（第 6 片起的新形态）就是用户填的值，照搬；只有旧 scope 版本才需要映射。
    // 每次启动都会走到这里，一律按 scope 映射会把用户填的日期时间清掉。
    const times = explicitTimes(winner) ?? mapScope(winner, offset ?? 0);
    // 状态口径与 projectPlans 一致：显式 status 事件优先回放；其次胜出版本自带状态；
    // 旧账本无状态字段时回退「存活 done 打卡即 done，否则 todo」。
    const events = statusEvents.get(key);
    let status: PlanRow["status"] = winner.status ?? (donePlans.has(key) ? "done" : "todo");
    let dropped = winner.dropped ? 1 : 0;
    let dropReason = winner.dropReason;
    let lastStatusSeq: number | undefined;
    let lastStatusTs: number | undefined;
    if (events !== undefined) {
      for (const ev of events) {
        status = ev.toStatus;
        dropped = ev.dropped ? 1 : 0;
        dropReason = ev.reason ?? dropReason;
        lastStatusSeq = ev.seq;
        lastStatusTs = ev.ts;
      }
    }
    const row: PlanRow = {
      planId: winner.planId,
      uid: entry.uid,
      title: winner.title,
      ...(winner.details !== undefined ? { details: winner.details } : {}),
      status,
      dropped,
      ...(dropReason !== undefined ? { dropReason } : {}),
      ...times,
      ...(HABIT_SCOPES.has(winner.scope) && winner.timesPerPeriod !== undefined
        ? { habitTimes: winner.timesPerPeriod }
        : {}),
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
      tz: winner.tz ?? tzLabelFor(tzByUid.get(entry.uid) ?? { timezone: null, tz_offset_minutes: null }),
      // 水位取胜出版本与最后一条 status 事件的较大者（增量与重建逐行一致）
      ledgerSeq: Math.max(winner.seq, lastStatusSeq ?? 0),
      createdTs,
      updatedTs: Math.max(winner.ts, lastStatusTs ?? 0),
    };
    upsert.run(...rowParams(entry.uid, row));
    upserted += 1;
  }
  return { upserted, skipped };
}
