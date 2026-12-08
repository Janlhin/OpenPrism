// 依赖表 IO 层（任务模型 v2 第 4 片，docs/design/task-model.md §6）。
// 纯图算法与判定在 plan-deps.ts；本文件只负责读库、校验后写入与「今天可做」汇总。
// 纪律：校验 + 成环检测全部算完才允许 INSERT，失败一律抛中文错误，不留半行。

import type { DatabaseSync } from "node:sqlite";
import { hasCycle, isRunnable, validateDep, type DepEdge, type PlanStatus } from "./plan-deps";

export interface DepsStoreDeps {
  db: DatabaseSync;
  /** 注入时钟（写入 created_ts 用） */
  now(): number;
  /** 预留：今天日期 YYYY-MM-DD（第 6 片接 wait/scheduled 窗口时用）；本片可不用 */
  today: string;
}

interface PlanStatusRow {
  plan_id: string;
  status: PlanStatus;
  dropped: number;
}

/** 该 uid 下存活计划 ID 集合 */
function uidPlanIds(db: DatabaseSync, uid: string): Set<string> {
  const rows = db.prepare("SELECT plan_id FROM plans WHERE uid = ?").all(uid) as { plan_id: string }[];
  return new Set(rows.map((r) => r.plan_id));
}

/** 该 uid 两端都在 plans 里的既有依赖边 */
function existingEdges(db: DatabaseSync, uid: string): DepEdge[] {
  const rows = db
    .prepare(
      `SELECT d.before_id AS beforeId, d.after_id AS afterId, d.mode AS mode
         FROM plan_deps d
         JOIN plans pa ON pa.plan_id = d.before_id
         JOIN plans pb ON pb.plan_id = d.after_id
        WHERE pa.uid = ? AND pb.uid = ?`,
    )
    .all(uid, uid) as unknown as DepEdge[];
  return rows;
}

/**
 * 加一条依赖边。校验顺序：自指/模式 → 两端存在性 → 成环检测，全过才写库。
 * 重复边幂等：同 (before_id, after_id) 已存在则按新 mode 更新（换 hard/soft），不重复建行。
 */
export function addDep(
  deps: DepsStoreDeps,
  uid: string,
  edge: { beforeId: string; afterId: string; mode: "hard" | "soft" },
): void {
  const { db, now } = deps;

  const errors = validateDep(edge);
  if (errors.length > 0) throw new Error(errors.map((e) => e.message).join("；"));

  const ids = uidPlanIds(db, uid);
  for (const id of [edge.beforeId, edge.afterId]) {
    if (!ids.has(id)) throw new Error(`依赖计划「${id}」不存在或不属于当前用户`);
  }

  if (hasCycle(existingEdges(db, uid), edge)) {
    throw new Error(`依赖成环：${edge.beforeId} → ${edge.afterId} 加入后会走回起点，已拒收`);
  }

  db.prepare(
    `INSERT INTO plan_deps (before_id, after_id, mode, created_ts)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(before_id, after_id)
       DO UPDATE SET mode = excluded.mode, created_ts = excluded.created_ts`,
  ).run(edge.beforeId, edge.afterId, edge.mode, now());
}

/** 只返回该 uid 下两端都在 plans 的边（悬空边不参与判定） */
export function listDeps(db: DatabaseSync, uid: string): DepEdge[] {
  return existingEdges(db, uid);
}

export interface RunnableResult {
  /** 可做计划 ID（无未完成 hard 前置） */
  runnable: string[];
  /** 被拦 / 被提示的计划：blockers 含 hard 未完成前置与 soft 提示前置 */
  blocked: { planId: string; blockers: string[] }[];
}

/** 汇总今天可做：读 plans 投影 + 依赖，逐条调纯函数 isRunnable。 */
export function runnableToday(deps: DepsStoreDeps, uid: string): RunnableResult {
  const { db } = deps;
  const rows = db
    .prepare("SELECT plan_id, status, dropped FROM plans WHERE uid = ?")
    .all(uid) as unknown as PlanStatusRow[];

  const statusById = new Map(rows.map((r) => [r.plan_id, { status: r.status, dropped: r.dropped === 1 }] as const));
  const edges = existingEdges(db, uid);

  const runnable: string[] = [];
  const blocked: { planId: string; blockers: string[] }[] = [];
  for (const row of rows) {
    const verdict = isRunnable(
      { planId: row.plan_id, status: row.status, dropped: row.dropped === 1 },
      edges,
      statusById,
    );
    if (verdict.runnable) runnable.push(row.plan_id);
    else blocked.push({ planId: row.plan_id, blockers: verdict.blockers });
  }

  return { runnable, blocked };
}
