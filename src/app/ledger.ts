// 账本（D2 数据原语 + ADR 0008）：ledger_entries 表只追加（(uid, seq) 主键）；
// 单进程串行写队列（并行对话、串行账本追加）；按 uid 懒加载进内存缓存；面板 = 确定性折叠。
// 结构定死、内容自由：kind/time/value/plan-ref/checkin 状态是骨架，category/note/attrs 随意。
// 更正回路 = void 事件引用 targetSeq，不原地改写（历史永远可审计）。

import type { DatabaseSync } from "node:sqlite";
import { upsertPlanFromRecord } from "./plan-store";

export type LedgerSource = "agent" | "ui";

export interface LedgerActor {
  conversationId?: string;
  agentName?: string;
}

interface LedgerEventBase {
  seq: number;
  ts: number;
  source: LedgerSource;
  actor?: LedgerActor;
}

/** 流水：记"发生了什么"（花钱、运动、心情……分类自由） */
export interface FlowRecord extends LedgerEventBase {
  kind: "event";
  time: number;
  category: string;
  note?: string;
  value?: number;
  unit?: string;
  attrs?: Record<string, string | number>;
}

/** 计划：今日/本周/本月/今年/最近 N 天/带截止日；timesPerPeriod 存在 = 习惯计划（跨周期续期 + 每期配额，2026-09-30 习惯化） */
export interface PlanRecord extends LedgerEventBase {
  kind: "plan";
  planId: string;
  title: string;
  scope: "day" | "week" | "month" | "year" | "ndays" | "deadline";
  due?: string; // YYYY-MM-DD（scope=deadline 必填）
  ndays?: number; // scope=ndays 必填
  timesPerPeriod?: number; // ≥1；day=每日打卡次数，week/month/year=每期不同本地日数
  goalId?: string;
  /** 执行内容（2026-10-17 计划执行内容存储与AI读取）：自由文本（组数×次数/步骤/要点，≤8000 字）。
   * 修订=追加新版本行，details 随快照走；AI 经 query_ledger what=plan 单查全文，列表只带 hasDetails 标记 */
  details?: string;
  // ── 任务模型 v2 第 3 片：重复三字段组 + 谱系（docs §4/§5）。随账本落库，投影可全量重建 ──
  /** 衍生期指回母任务（本期 planId；链上祖先沿用旧 parentId） */
  parentId?: string;
  recurEvery?: number;
  recurUnit?: "day" | "week" | "month";
  recurMode?: "fixed" | "catchup" | "after_done";
  recurBase?: "due" | "start" | "done";
  recurDays?: number;
  recurMonthdays?: number;
  recurLunar?: boolean;
  recurLegal?: boolean;
  recurUntil?: string;
}

/** 打卡：认证"计划做了没"（引用 planId，不与流水混同） */
export interface CheckinRecord extends LedgerEventBase {
  kind: "checkin";
  planId: string;
  at: number;
  done: boolean;
}

/** 作废：更正回路——引用目标 seq，折叠层剔除、审计层保留 */
export interface VoidRecord extends LedgerEventBase {
  kind: "void";
  targetSeq: number;
  reason?: string;
}

/** 目标：方向/阶段/项目层级一等公民（2026-09-28 B1，SDD 个人工作台业务借鉴）——
 * 修订 = 追加新快照（同 goalId 最新胜出，历史全保留）；void 仅真删，不承载目标演化。
 * 里程碑不设新原语：挂阶段的 deadline 型 plan + checkin 即里程碑打卡。 */
export interface GoalRecord extends LedgerEventBase {
  kind: "goal";
  goalId: string;
  level: "direction" | "phase" | "project";
  parentId?: string; // phase→direction；project→phase 或 direction
  title: string;
  why?: string; // 方向：为什么重要
  outcome?: string; // 方向/阶段：预期结果（可验收）
  metric?: string; // 方向：衡量指标
  due?: string; // YYYY-MM-DD（阶段截止日常用）
  nextStep?: string; // 阶段：唯一下一步
  status: "active" | "paused" | "done" | "archived";
}

export type LedgerRecord = FlowRecord | PlanRecord | CheckinRecord | VoidRecord | GoalRecord;

/** appender 视角（seq/ts 由账本分配）；联合逐成员 Omit，保留各自判别字段 */
export type LedgerAppend =
  | Omit<FlowRecord, "seq" | "ts">
  | Omit<PlanRecord, "seq" | "ts">
  | Omit<CheckinRecord, "seq" | "ts">
  | Omit<VoidRecord, "seq" | "ts">
  | Omit<GoalRecord, "seq" | "ts">;

/** 单条落库（迁移器复用）：kind 判别列 → 各自专有列 */
export function insertLedgerRecord(db: DatabaseSync, uid: string, record: LedgerRecord): void {
  const actor = record.actor;
  const actorConv = actor?.conversationId ?? null;
  const actorAgent = actor?.agentName ?? null;
  switch (record.kind) {
    case "event":
      db.prepare(
        "INSERT INTO ledger_entries (uid, seq, kind, ts, source, actor_conv, actor_agent, time, category, note, value, unit, attrs_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      ).run(
        uid,
        record.seq,
        record.kind,
        record.ts,
        record.source,
        actorConv,
        actorAgent,
        record.time,
        record.category,
        record.note ?? null,
        record.value ?? null,
        record.unit ?? null,
        record.attrs ? JSON.stringify(record.attrs) : null,
      );
      break;
    case "plan":
      db.prepare(
        "INSERT INTO ledger_entries (uid, seq, kind, ts, source, actor_conv, actor_agent, plan_id, title, scope, due, ndays, times_per_period, plan_goal_id, details, parent_id, recur_every, recur_unit, recur_mode, recur_base, recur_days, recur_monthdays, recur_lunar, recur_legal, recur_until) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      ).run(
        uid,
        record.seq,
        record.kind,
        record.ts,
        record.source,
        actorConv,
        actorAgent,
        record.planId,
        record.title,
        record.scope,
        record.due ?? null,
        record.ndays ?? null,
        record.timesPerPeriod ?? null,
        record.goalId ?? null,
        record.details ?? null,
        record.parentId ?? null,
        record.recurEvery ?? null,
        record.recurUnit ?? null,
        record.recurMode ?? null,
        record.recurBase ?? null,
        record.recurDays ?? null,
        record.recurMonthdays ?? null,
        record.recurLunar ? 1 : 0,
        record.recurLegal ? 1 : 0,
        record.recurUntil ?? null,
      );
      break;
    case "checkin":
      db.prepare(
        "INSERT INTO ledger_entries (uid, seq, kind, ts, source, actor_conv, actor_agent, checkin_plan_id, at, done) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      ).run(
        uid,
        record.seq,
        record.kind,
        record.ts,
        record.source,
        actorConv,
        actorAgent,
        record.planId,
        record.at,
        record.done ? 1 : 0,
      );
      break;
    case "void":
      db.prepare(
        "INSERT INTO ledger_entries (uid, seq, kind, ts, source, actor_conv, actor_agent, target_seq, reason) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      ).run(
        uid,
        record.seq,
        record.kind,
        record.ts,
        record.source,
        actorConv,
        actorAgent,
        record.targetSeq,
        record.reason ?? null,
      );
      break;
    case "goal":
      db.prepare(
        "INSERT INTO ledger_entries (uid, seq, kind, ts, source, actor_conv, actor_agent, goal_id, title, level, parent_id, due, g_why, g_outcome, g_metric, g_next_step, g_status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      ).run(
        uid,
        record.seq,
        record.kind,
        record.ts,
        record.source,
        actorConv,
        actorAgent,
        record.goalId,
        record.title,
        record.level,
        record.parentId ?? null,
        record.due ?? null,
        record.why ?? null,
        record.outcome ?? null,
        record.metric ?? null,
        record.nextStep ?? null,
        record.status,
      );
      break;
  }
}

export type LedgerRow = {
  kind: string;
  seq: number;
  ts: number;
  source: string;
  actor_conv: string | null;
  actor_agent: string | null;
  time: number | null;
  category: string | null;
  note: string | null;
  value: number | null;
  unit: string | null;
  attrs_json: string | null;
  plan_id: string | null;
  title: string | null;
  scope: string | null;
  due: string | null;
  ndays: number | null;
  times_per_period: number | null;
  details: string | null;
  checkin_plan_id: string | null;
  at: number | null;
  done: number | null;
  target_seq: number | null;
  reason: string | null;
  goal_id: string | null;
  level: string | null;
  parent_id: string | null;
  g_why: string | null;
  g_outcome: string | null;
  g_metric: string | null;
  g_next_step: string | null;
  g_status: string | null;
  plan_goal_id: string | null;
  recur_every: number | null;
  recur_unit: string | null;
  recur_mode: string | null;
  recur_base: string | null;
  recur_days: number | null;
  recur_monthdays: number | null;
  recur_lunar: number | null;
  recur_legal: number | null;
  recur_until: string | null;
};

/** 行 → 记录：与旧 JSON 透传同构（缺省键不出现，fold 层零感知） */
function rowToRecord(row: LedgerRow): LedgerRecord | null {
  const base = {
    seq: row.seq,
    ts: row.ts,
    source: row.source as LedgerSource,
    ...(row.actor_conv !== null || row.actor_agent !== null
      ? {
          actor: {
            ...(row.actor_conv !== null ? { conversationId: row.actor_conv } : {}),
            ...(row.actor_agent !== null ? { agentName: row.actor_agent } : {}),
          },
        }
      : {}),
  };
  switch (row.kind) {
    case "event":
      return {
        ...base,
        kind: "event",
        time: row.time ?? row.ts,
        category: row.category ?? "",
        ...(row.note !== null ? { note: row.note } : {}),
        ...(row.value !== null ? { value: row.value } : {}),
        ...(row.unit !== null ? { unit: row.unit } : {}),
        ...(row.attrs_json !== null ? { attrs: JSON.parse(row.attrs_json) as Record<string, string | number> } : {}),
      };
    case "plan":
      return {
        ...base,
        kind: "plan",
        planId: row.plan_id ?? "",
        title: row.title ?? "",
        scope: (row.scope ?? "day") as PlanRecord["scope"],
        ...(row.due !== null ? { due: row.due } : {}),
        ...(row.ndays !== null ? { ndays: row.ndays } : {}),
        ...(row.times_per_period !== null ? { timesPerPeriod: row.times_per_period } : {}),
        ...(row.plan_goal_id !== null ? { goalId: row.plan_goal_id } : {}),
        ...(row.details !== null ? { details: row.details } : {}),
        ...(row.parent_id !== null ? { parentId: row.parent_id } : {}),
        ...(row.recur_every !== null ? { recurEvery: row.recur_every } : {}),
        ...(row.recur_unit !== null ? { recurUnit: row.recur_unit as PlanRecord["recurUnit"] } : {}),
        ...(row.recur_mode !== null ? { recurMode: row.recur_mode as PlanRecord["recurMode"] } : {}),
        ...(row.recur_base !== null ? { recurBase: row.recur_base as PlanRecord["recurBase"] } : {}),
        ...(row.recur_days !== null ? { recurDays: row.recur_days } : {}),
        ...(row.recur_monthdays !== null ? { recurMonthdays: row.recur_monthdays } : {}),
        ...(row.recur_lunar === 1 ? { recurLunar: true } : {}),
        ...(row.recur_legal === 1 ? { recurLegal: true } : {}),
        ...(row.recur_until !== null ? { recurUntil: row.recur_until } : {}),
      };
    case "goal":
      return {
        ...base,
        kind: "goal",
        goalId: row.goal_id ?? "",
        level: (row.level ?? "direction") as GoalRecord["level"],
        title: row.title ?? "",
        status: (row.g_status ?? "active") as GoalRecord["status"],
        ...(row.parent_id !== null ? { parentId: row.parent_id } : {}),
        ...(row.due !== null ? { due: row.due } : {}),
        ...(row.g_why !== null ? { why: row.g_why } : {}),
        ...(row.g_outcome !== null ? { outcome: row.g_outcome } : {}),
        ...(row.g_metric !== null ? { metric: row.g_metric } : {}),
        ...(row.g_next_step !== null ? { nextStep: row.g_next_step } : {}),
      };
    case "checkin":
      return {
        ...base,
        kind: "checkin",
        planId: row.checkin_plan_id ?? "",
        at: row.at ?? row.ts,
        done: row.done === 1,
      };
    case "void":
      return {
        ...base,
        kind: "void",
        targetSeq: row.target_seq ?? -1,
        ...(row.reason !== null ? { reason: row.reason } : {}),
      };
    default:
      return null; // 未知 kind（向前兼容）：跳过
  }
}

/** 行 → 记录（导出供 plans 投影层全量重建复用；映射口径与 Ledger.open 完全一致） */
export function rowToLedgerRecord(row: LedgerRow): LedgerRecord | null {
  return rowToRecord(row);
}

export class Ledger {
  private records: LedgerRecord[] = [];
  private nextSeq = 0;
  private queue: Promise<unknown> = Promise.resolve(); // 串行写队列：并发 append 不交错

  private constructor(
    private db: DatabaseSync,
    private uid: string,
  ) {}

  /** 按用户懒加载：SELECT 全部行映射为记录（账本小，折叠层契约不变） */
  static async open(db: DatabaseSync, uid: string): Promise<Ledger> {
    const ledger = new Ledger(db, uid);
    const rows = db
      .prepare("SELECT * FROM ledger_entries WHERE uid = ? ORDER BY seq")
      .all(uid) as unknown as LedgerRow[];
    for (const row of rows) {
      const record = rowToRecord(row);
      if (record === null) continue;
      ledger.records.push(record);
      ledger.nextSeq = Math.max(ledger.nextSeq, record.seq + 1);
    }
    return ledger;
  }

  append(record: LedgerAppend, ts: number = Date.now()): Promise<LedgerRecord> {
    const run = async (): Promise<LedgerRecord> => {
      // plan 事件：账本落行 + plans 投影 upsert 包在同一事务（docs §1「投影与账本必须同事务写入」）；
      // 失败双双回滚，账本与投影都不留行。其它 kind 保持原自动提交路径。
      if (record.kind === "plan") {
        const seq = this.nextSeq; // 事务成功后才推进：失败不占号、不留空号
        const full = { ...record, seq, ts } as LedgerRecord;
        this.db.exec("BEGIN IMMEDIATE");
        try {
          insertLedgerRecord(this.db, this.uid, full);
          // upsertPlanFromRecord 内部不开事务（调用方负责）；投影写入失败 → 整事务回滚。
          // 第 2 片：账本事件仍是旧 scope 形态（时间对时输入面留到第 6 片工具/UI 接入），
          // 这里显式 validate:false 跳过三时间严格校验；新形态写入由 upsert 校验路径兜底（A3-6）。
          upsertPlanFromRecord({ db: this.db, uid: this.uid, now: () => ts }, full as PlanRecord, {
            validate: false,
          });
          this.db.exec("COMMIT");
        } catch (error) {
          this.db.exec("ROLLBACK");
          throw error;
        }
        this.nextSeq = seq + 1;
        this.records.push(full);
        return full;
      }
      const full = { ...record, seq: this.nextSeq++, ts } as LedgerRecord;
      insertLedgerRecord(this.db, this.uid, full); // 先落库后入内存：绑定抛错不留幻影记录（视图与库不分叉）
      this.records.push(full);
      return full;
    };
    const appended = this.queue.then(run, run); // 前序失败也继续（队列不因单条失败卡死）
    this.queue = appended.catch(() => undefined);
    return appended;
  }

  readAll(): LedgerRecord[] {
    return [...this.records];
  }

  /** 折叠入口：剔除被 void 的目标与 void 记录本身 */
  activeRecords(): LedgerRecord[] {
    const voided = new Set<number>();
    for (const record of this.records) {
      if (record.kind === "void") voided.add(record.targetSeq);
    }
    return this.records.filter((record) => record.kind !== "void" && !voided.has(record.seq));
  }
}
