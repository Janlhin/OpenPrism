// 任务模型 v2 第 6 片 · 计划状态/三时间写服务（docs/design/task-model.md §2/§3）。
// 纪律（与 plan-complete.ts 同口径）：账本只追加，一行不 UPDATE/DELETE；投影由 append 路径同事务派生。
// 事件形态选择：状态切换走独立 kind='status' 事件（只记 from/to 与放弃原因，不追加快照、不作废旧版）；
// 时间编辑仍走 kind='plan' 修订路径（追加新快照版本，同 planId seq 最大者胜）。
// 校验：四态状态机守卫、放弃必须带原因；三时间先过 resolvePlanTimes（tz 取用户档案默认），失败整笔回滚。

import type { DatabaseSync } from "node:sqlite";
import type { Ledger, PlanAttachmentRef, PlanRecord } from "./ledger";
import type { PlanStatus } from "./plan-deps";
import { resolvePlanTimes, type PlanTimeContext, type PlanTimeInput, type PlanTimePair } from "./plan-time";
import type { PlanTimeFields } from "./plan-store";
import { getContainer } from "./plan-containers-store";

export interface PlanWriteDeps {
  db: DatabaseSync;
  now(): number;
  randomUUID(): string;
  ledgerFor(uid: string): Promise<Ledger>;
}

/** plans 表行（读取基线用；列名与 DDL 对齐） */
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

const STATUSES: readonly PlanStatus[] = ["todo", "in_progress", "testing", "done"];

/** 读档案时区上下文（与 plan-store.readContext 同口径：显式缺省 → users 行 IANA/旧偏移） */
export function readContext(db: DatabaseSync, uid: string): PlanTimeContext {
  const row = db.prepare("SELECT timezone, tz_offset_minutes FROM users WHERE uid = ?").get(uid) as
    { timezone: string | null; tz_offset_minutes: number | null } | undefined;
  return { userTimezone: row?.timezone ?? null, userOffsetMinutes: row?.tz_offset_minutes ?? null };
}

function readPlan(db: DatabaseSync, uid: string, planId: string): PlanDbRow | undefined {
  return db.prepare("SELECT * FROM plans WHERE uid = ? AND plan_id = ?").get(uid, planId) as PlanDbRow | undefined;
}

/** 投影基线行 → 账本快照（legacy scope/recur 随账本胜出版本保留，新字段随投影前行向前带，不被修订抹掉） */
function snapshotFromRow(
  row: PlanDbRow,
  winner: PlanRecord | undefined,
  patch: Partial<PlanRecord & PlanTimeFields>,
): Omit<PlanRecord, "seq" | "ts"> & PlanTimeFields {
  return {
    kind: "plan",
    source: "ui",
    planId: row.plan_id,
    title: row.title,
    scope: winner?.scope ?? "deadline",
    ...(winner?.due !== undefined ? { due: winner.due } : {}),
    ...(winner?.ndays !== undefined ? { ndays: winner.ndays } : {}),
    ...(winner?.timesPerPeriod !== undefined ? { timesPerPeriod: winner.timesPerPeriod } : {}),
    ...(row.details !== null ? { details: row.details } : {}),
    ...(row.parent_id !== null ? { parentId: row.parent_id } : {}),
    ...(row.container_id !== null ? { containerId: row.container_id } : {}),
    ...(row.attachments_json !== null ? { attachments: JSON.parse(row.attachments_json) as PlanAttachmentRef[] } : {}),
    ...(row.recur_every !== null ? { recurEvery: row.recur_every } : {}),
    ...(row.recur_unit !== null ? { recurUnit: row.recur_unit as PlanRecord["recurUnit"] } : {}),
    ...(row.recur_mode !== null ? { recurMode: row.recur_mode as PlanRecord["recurMode"] } : {}),
    ...(row.recur_base !== null ? { recurBase: row.recur_base as PlanRecord["recurBase"] } : {}),
    ...(row.recur_days !== null ? { recurDays: row.recur_days } : {}),
    ...(row.recur_monthdays !== null ? { recurMonthdays: row.recur_monthdays } : {}),
    ...(row.recur_lunar === 1 ? { recurLunar: true } : {}),
    ...(row.recur_legal === 1 ? { recurLegal: true } : {}),
    ...(row.recur_until !== null ? { recurUntil: row.recur_until } : {}),
    ...(row.start_date !== null ? { startDate: row.start_date } : {}),
    ...(row.start_time !== null ? { startTime: row.start_time } : {}),
    ...(row.scheduled_date !== null ? { scheduledDate: row.scheduled_date } : {}),
    ...(row.scheduled_time !== null ? { scheduledTime: row.scheduled_time } : {}),
    ...(row.wait_date !== null ? { waitDate: row.wait_date } : {}),
    ...(row.wait_time !== null ? { waitTime: row.wait_time } : {}),
    ...(row.due_date !== null ? { dueDate: row.due_date } : {}),
    ...(row.due_time !== null ? { dueTime: row.due_time } : {}),
    tz: row.tz,
    ...(row.priority !== null ? { priority: row.priority as PlanRecord["priority"] } : {}),
    ...(row.sort_key !== null ? { sortKey: row.sort_key } : {}),
    ...patch,
  };
}

/**
 * 切换状态 / 放弃计划。
 * - 四态：todo → in_progress → testing → done；done 与 dropped 是终态，不可回退；
 * - dropped=true 必须带非空原因；dropped=false 不受理（放弃后要做只能新建一条）。
 * 落账：追加一条独立 kind='status' 事件（只记 from/to 与放弃原因，不追加计划快照、不作废旧版本）；
 * 投影由 append 事务同事务回放刷新。
 */
export async function setPlanStatus(
  deps: PlanWriteDeps,
  args: { uid: string; planId: string; status?: PlanStatus; dropped?: boolean; dropReason?: string },
): Promise<{ planId: string }> {
  const row = readPlan(deps.db, args.uid, args.planId);
  if (row === undefined) throw new Error(`计划「${args.planId}」不存在或不属于当前用户`);

  const terminal = row.status === "done" || row.dropped === 1;
  if (terminal) throw new Error("已是终态（完成/放弃），不能再回退；要重开请新建一条计划");

  const wantDrop = args.dropped === true;
  const wantStatus = args.status;
  if (wantStatus === undefined && !wantDrop) throw new Error("状态或放弃标记至少要给一项");
  if (wantStatus !== undefined && !STATUSES.includes(wantStatus)) {
    throw new Error(`状态只能是 ${STATUSES.join(" | ")}`);
  }

  let dropped = false;
  let dropReason: string | undefined;
  const toStatus: PlanStatus = wantStatus ?? row.status;

  if (wantDrop) {
    const reason = typeof args.dropReason === "string" ? args.dropReason.trim() : "";
    if (reason === "") throw new Error("放弃计划要写明原因");
    dropped = true;
    dropReason = reason;
  }

  const ledger = await deps.ledgerFor(args.uid);
  await ledger.append(
    {
      kind: "status",
      source: "ui",
      planId: args.planId,
      fromStatus: row.status,
      toStatus,
      ...(dropped ? { dropped: true } : {}),
      ...(dropReason !== undefined ? { reason: dropReason } : {}),
      at: deps.now(),
    },
    deps.now(),
  );
  return { planId: args.planId };
}

export interface PlanTimePatch {
  start?: PlanTimePair;
  scheduled?: PlanTimePair;
  wait?: PlanTimePair;
  due?: PlanTimePair;
}

/**
 * 编辑三时间（计划/等待/截止；开始时间随基线保留）。
 * - 日期必填、时分可选；时分没有日期会被 resolvePlanTimes 拒收（前端置灰只是体验层，后端兜底）；
 * - 时区不在入参暴露，缺省取用户档案 IANA（第 2 片 resolvePlanTimes 口径）；
 * - 某一对整体不传 = 保留；日期传空串 = 清空这一对。
 */
export async function updatePlanTimes(
  deps: PlanWriteDeps,
  args: { uid: string; planId: string; times: PlanTimePatch },
): Promise<{ planId: string }> {
  const row = readPlan(deps.db, args.uid, args.planId);
  if (row === undefined) throw new Error(`计划「${args.planId}」不存在或不属于当前用户`);

  const input: PlanTimeInput = {};
  const patch: PlanTimeFields = {};
  const pairs: Array<{
    key: keyof PlanTimePatch;
    rowDate: string | null;
    rowTime: string | null;
    dateKey: keyof PlanTimeFields;
    timeKey: keyof PlanTimeFields;
  }> = [
    { key: "start", rowDate: row.start_date, rowTime: row.start_time, dateKey: "startDate", timeKey: "startTime" },
    {
      key: "scheduled",
      rowDate: row.scheduled_date,
      rowTime: row.scheduled_time,
      dateKey: "scheduledDate",
      timeKey: "scheduledTime",
    },
    { key: "wait", rowDate: row.wait_date, rowTime: row.wait_time, dateKey: "waitDate", timeKey: "waitTime" },
    { key: "due", rowDate: row.due_date, rowTime: row.due_time, dateKey: "dueDate", timeKey: "dueTime" },
  ];

  for (const p of pairs) {
    const pair = args.times[p.key];
    if (pair === undefined) continue; // 不传 = 保留基线
    const date = typeof pair.date === "string" ? pair.date.trim() : undefined;
    const time = typeof pair.time === "string" ? pair.time.trim() : undefined;
    if (date === undefined || date === "") {
      // 时分没配日期：拒收（前端置灰是体验层，后端兜底再拦一次）；不是清空这一对
      if (time !== undefined && time !== "") throw new Error("时分需要配日期");
      // 日期空 = 清空这一对：投影行对应列落 NULL
      patch[p.dateKey] = undefined;
      patch[p.timeKey] = undefined;
      continue;
    }
    input[p.key] = { date, ...(time !== undefined ? { time } : {}) };
    patch[p.dateKey] = date;
    patch[p.timeKey] = time;
  }

  // 校验（含裸时间/日历合法/start<=due/tz 缺省）；失败抛中文错误，事务随 append 回滚
  const resolved = resolvePlanTimes(input, readContext(deps.db, args.uid));
  if (!resolved.ok) throw new Error(resolved.errors.map((e) => e.message).join("；"));
  if (resolved.times.tz) patch.tz = resolved.times.tz;

  const ledger = await deps.ledgerFor(args.uid);
  const winner = ledger.activeRecords().find((r) => r.kind === "plan" && (r as PlanRecord).planId === args.planId) as
    PlanRecord | undefined;

  const snapshot = snapshotFromRow(row, winner, patch);
  const record = await ledger.append(snapshot, deps.now());
  if (winner !== undefined) {
    await ledger.append({ kind: "void", source: "ui", targetSeq: winner.seq, reason: "更新计划时间" }, deps.now());
  }
  return { planId: (record as PlanRecord).planId };
}

/**
 * 调整计划归属清单（issue #11）：containerId 为 null = 回到未分组。
 * 落账走 plan 修订路径（新快照版本，同 planId seq 最大者胜）；清单是分组层，
 * 不进四态状态机。分组只影响显示，删清单不删任务。
 */
export async function setPlanContainer(
  deps: PlanWriteDeps,
  args: { uid: string; planId: string; containerId: string | null },
): Promise<{ planId: string }> {
  const row = readPlan(deps.db, args.uid, args.planId);
  if (row === undefined) throw new Error(`计划「${args.planId}」不存在或不属于当前用户`);

  if (args.containerId !== null && getContainer(deps.db, args.uid, args.containerId) === undefined) {
    throw new Error(`清单「${args.containerId}」找不到或不属于当前用户`);
  }

  const patch: Partial<PlanRecord> =
    args.containerId === null ? { containerId: undefined } : { containerId: args.containerId };

  const ledger = await deps.ledgerFor(args.uid);
  const winner = ledger.activeRecords().find((r) => r.kind === "plan" && (r as PlanRecord).planId === args.planId) as
    PlanRecord | undefined;

  const snapshot = snapshotFromRow(row, winner, patch);
  const record = await ledger.append(snapshot, deps.now());
  if (winner !== undefined) {
    await ledger.append({ kind: "void", source: "ui", targetSeq: winner.seq, reason: "调整归属清单" }, deps.now());
  }
  return { planId: (record as PlanRecord).planId };
}
