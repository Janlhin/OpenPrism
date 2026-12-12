// 任务模型 v2 · 第 5 片：adoc 导出 IO 薄层（设计 §10）。
// 读 plans 投影表（冻结列）+ plan_deps 硬依赖，组装交给 plan-adoc 纯函数，本文件只做读库与写盘。
// 幂等口径：写盘前只清掉本工具自己产出的 index.adoc 与四个状态目录下的 *.adoc，别的文件不递归碰。

import { existsSync, mkdirSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { PlanAttachmentRef } from "./ledger";
import { renderAdocTree, STATUS_DIRS, type AdocPlan, type PlanStatus } from "./plan-adoc";
import { parseSortKey } from "./plan-sort";

/** plans 冻结列（第 1 片建表；本片按这套字段读，不自己建表）。 */
interface PlanRow {
  plan_id: string;
  uid: string;
  title: string;
  details: string | null;
  status: string;
  dropped: number | null;
  drop_reason: string | null;
  start_date: string | null;
  start_time: string | null;
  scheduled_date: string | null;
  scheduled_time: string | null;
  wait_date: string | null;
  wait_time: string | null;
  due_date: string | null;
  due_time: string | null;
  tz: string | null;
  priority: string | null;
  sort_key: string | null;
  habit_times: number | null;
  parent_id: string | null;
  container_id: string | null;
  attachments_json: string | null;
  ledger_seq: number | null;
  created_ts: number | null;
  updated_ts: number | null;
}

function tableExists(db: DatabaseSync, name: string): boolean {
  const row = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
  return row !== undefined && row !== null;
}

/** 行 → 导出对象；空字段整段省略，不写空属性行；脏排序键按无分数索引处理，不带上脏值。 */
function toAdocPlan(row: PlanRow, dependsOn: string[], containerName?: string): AdocPlan {
  const sortKey = parseSortKey(row.sort_key);
  return {
    planId: row.plan_id,
    title: row.title,
    status: row.status as PlanStatus,
    ...(row.dropped === 1 ? { dropped: true, ...(row.drop_reason ? { dropReason: row.drop_reason } : {}) } : {}),
    ...(row.wait_date ? { waitDate: row.wait_date, ...(row.wait_time ? { waitTime: row.wait_time } : {}) } : {}),
    ...(row.scheduled_date
      ? { scheduledDate: row.scheduled_date, ...(row.scheduled_time ? { scheduledTime: row.scheduled_time } : {}) }
      : {}),
    ...(row.due_date ? { dueDate: row.due_date, ...(row.due_time ? { dueTime: row.due_time } : {}) } : {}),
    ...(row.start_date ? { startDate: row.start_date, ...(row.start_time ? { startTime: row.start_time } : {}) } : {}),
    tz: row.tz ?? "",
    ...(row.priority ? { priority: row.priority } : {}),
    ...(sortKey !== null ? { sortKey } : {}),
    ...(row.parent_id ? { parentId: row.parent_id } : {}),
    ...(containerName !== undefined ? { containerName } : {}),
    ...(row.attachments_json !== null ? { attachments: JSON.parse(row.attachments_json) as PlanAttachmentRef[] } : {}),
    ...(row.details ? { details: row.details } : {}),
    dependsOn,
    // 重复列由第 3 片落库；本片接口预留，投影读出前恒为 null。
    recur: null,
  };
}

function readPlans(db: DatabaseSync): AdocPlan[] {
  if (!tableExists(db, "plans")) return [];

  const depStmt = tableExists(db, "plan_deps")
    ? db.prepare("SELECT before_id FROM plan_deps WHERE after_id = ? AND mode = 'hard' ORDER BY before_id")
    : null;

  const rows = db
    .prepare(
      `SELECT p.plan_id, p.uid, p.title, p.details, p.status, p.dropped, p.drop_reason,
              p.start_date, p.start_time, p.scheduled_date, p.scheduled_time, p.wait_date, p.wait_time,
              p.due_date, p.due_time, p.tz, p.priority, p.sort_key, p.habit_times, p.parent_id,
              p.container_id,
              p.attachments_json,
              c.name AS container_name,
              p.ledger_seq, p.created_ts, p.updated_ts
         FROM plans p
         LEFT JOIN plan_containers c ON c.uid = p.uid AND c.container_id = p.container_id
        ORDER BY p.plan_id`,
    )
    .all() as unknown as (PlanRow & { container_name: string | null })[];

  return rows.map((row) => {
    const dependsOn = depStmt
      ? (depStmt.all(row.plan_id) as unknown as { before_id: string }[]).map((d) => d.before_id)
      : [];
    return toAdocPlan(row, dependsOn, row.container_name ?? undefined);
  });
}

/** 清旧产物：只删根 index.adoc 与四个状态目录顶层的 *.adoc，不递归、不动别的文件。 */
function cleanStaleArtifacts(outDir: string): void {
  const indexPath = join(outDir, "index.adoc");
  if (existsSync(indexPath)) unlinkSync(indexPath);
  for (const dir of STATUS_DIRS) {
    const dirPath = join(outDir, dir);
    if (!existsSync(dirPath)) continue;
    for (const entry of readdirSync(dirPath)) {
      if (entry.endsWith(".adoc")) unlinkSync(join(dirPath, entry));
    }
  }
}

export interface ExportAdocResult {
  /** 写出的文件数（含 index.adoc）。 */
  files: number;
  /** 四个状态目录（相对名），即便为空也会建出来。 */
  dirs: string[];
}

/**
 * 导出整库计划到 adoc 快照目录。
 * @param deps.db      已打开的库连接
 * @param deps.rebuild 可选：先从账本重建投影（第 1 片提供），再读 plans
 * @param outDir       导出目录（由调用方保证已存在；本函数会补齐四个状态子目录）
 */
export function exportAdoc(
  deps: { db: DatabaseSync; rebuild?: (db: DatabaseSync) => void },
  outDir: string,
): ExportAdocResult {
  deps.rebuild?.(deps.db);

  const tree = renderAdocTree(readPlans(deps.db));

  mkdirSync(outDir, { recursive: true });
  cleanStaleArtifacts(outDir);
  for (const dir of STATUS_DIRS) mkdirSync(join(outDir, dir), { recursive: true });

  for (const [rel, content] of tree) {
    writeFileSync(join(outDir, rel), content, "utf8");
  }

  return { files: tree.size, dirs: [...STATUS_DIRS] };
}
