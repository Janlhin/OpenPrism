// plans 投影表的 IO 层（任务模型 v2 第 1 片，docs/design/task-model.md §1/§9）。
// 纯折叠在 plan-project.ts；本文件只负责落库、全量重建与存量迁移。
// 纪律：账本 ledger_entries 只追加，本层一行不删账本；投影行只能由账本派生。
// 事务边界：upsertPlanFromRecord 内部不开事务——由调用方负责
// （Ledger.append 把账本插入与投影 upsert 包在同一事务；重建函数自己包裹事务）。

import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import type { LedgerRecord, PlanRecord } from "./ledger";
import { rowToLedgerRecord } from "./ledger";
import { projectPlans, type PlanRow } from "./plan-project";

/** 习惯周期（与 plan-project.ts / fold.ts isHabitPlan 同口径） */
const HABIT_SCOPES = new Set(["day", "week", "month", "year"]);

const DAY_MS = 86400000;

export interface PlanStoreDeps {
  db: DatabaseSync;
  /** 注入时钟（预留口子：本片周期映射一律以账本 ts 为锚，不读当前时钟） */
  now(): number;
  uid: string;
}

const INSERT_SQL = `
  INSERT INTO plans (
    plan_id, uid, title, details, status, dropped, drop_reason,
    start_date, start_time, scheduled_date, scheduled_time,
    wait_date, wait_time, due_date, due_time, tz,
    priority, sort_key, habit_times, parent_id,
    ledger_seq, created_ts, updated_ts
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
    scheduled_date = excluded.scheduled_date,
    scheduled_time = excluded.scheduled_time,
    wait_date = excluded.wait_date,
    wait_time = excluded.wait_time,
    due_date = excluded.due_date,
    due_time = excluded.due_time,
    tz = excluded.tz,
    habit_times = excluded.habit_times,
    parent_id = excluded.parent_id,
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
         AND NOT EXISTS (SELECT 1 FROM ledger_entries v WHERE v.kind = 'void' AND v.target_seq = r.seq)
       LIMIT 1`,
    )
    .get(uid, planId);
  return row !== undefined;
}

/** 单条 plan 事件 → 投影行（不负责事务；调用方包事务） */
function rowFromRecord(uid: string, record: PlanRecord, status: PlanRow["status"]): PlanRow {
  const habit = HABIT_SCOPES.has(record.scope);
  return {
    planId: record.planId,
    uid,
    title: record.title,
    ...(record.details !== undefined ? { details: record.details } : {}),
    status,
    dropped: 0,
    ...(record.due !== undefined ? { dueDate: record.due } : {}),
    ...(habit && record.timesPerPeriod !== undefined ? { habitTimes: record.timesPerPeriod } : {}),
    tz: "Asia/Shanghai",
    ledgerSeq: record.seq,
    createdTs: record.ts,
    updatedTs: record.ts,
  };
}

/**
 * 单条 plan 事件 → upsert 一行投影（不负责事务，内部不开 BEGIN/COMMIT）。
 * 只写投影列，不碰账本；created_ts 由冲突子句保留最早版本。
 */
export function upsertPlanFromRecord(deps: PlanStoreDeps, record: PlanRecord): void {
  const status = hasLiveDoneCheckin(deps.db, deps.uid, record.planId) ? "done" : "todo";
  const row = rowFromRecord(deps.uid, record, status);
  deps.db.prepare(UPSERT_SQL).run(...rowParams(deps.uid, row));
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

/** 用户档案时区 → IANA 名。第 2 片补完整 IANA 解析；本片只认 +480=上海、0=UTC，其余先落上海（不允许 tz 落空） */
function tzLabel(offset: number | null | undefined): string {
  if (offset === 480) return "Asia/Shanghai";
  if (offset === 0) return "UTC";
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

  const voided = new Set<number>();
  for (const { record } of sealed) {
    if (record.kind === "void") voided.add(record.targetSeq);
  }

  // 用户档案时区：uid → 偏移分钟（缺省 null，边界计算按 0）
  const tzByUid = new Map<string, number | null>();
  for (const row of db.prepare("SELECT uid, tz_offset_minutes FROM users").all() as unknown as {
    uid: string;
    tz_offset_minutes: number | null;
  }[]) {
    tzByUid.set(row.uid, row.tz_offset_minutes);
  }

  const donePlans = new Set<string>();
  const byPlan = new Map<string, { uid: string; versions: PlanRecord[] }>();
  let skipped = 0;
  for (const { uid, record } of sealed) {
    if (record.kind === "checkin") {
      if (record.done && !voided.has(record.seq)) donePlans.add(`${uid}::${record.planId}`);
      continue;
    }
    if (record.kind !== "plan") continue;
    if (voided.has(record.seq)) {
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
    const offset = tzByUid.get(entry.uid) ?? null;
    const scopeMapping = mapScope(winner, offset ?? 0);
    const row: PlanRow = {
      planId: winner.planId,
      uid: entry.uid,
      title: winner.title,
      ...(winner.details !== undefined ? { details: winner.details } : {}),
      status: donePlans.has(key) ? "done" : "todo",
      dropped: 0,
      ...scopeMapping,
      ...(HABIT_SCOPES.has(winner.scope) && winner.timesPerPeriod !== undefined
        ? { habitTimes: winner.timesPerPeriod }
        : {}),
      tz: tzLabel(offset),
      ledgerSeq: winner.seq,
      createdTs,
      updatedTs: winner.ts,
    };
    upsert.run(...rowParams(entry.uid, row));
    upserted += 1;
  }
  return { upserted, skipped };
}
