// 清单（issue #11）IO 层：任务的分组层，只存名字 + 排序，不承载状态。
// 纪律：删除清单不级联删任务——归属该清单的计划 container_id 置空回到未分组（写库时由本文件处理）。
// 分组只影响显示，不是第二个状态维度；四态状态机在 plan-write.ts，本文件不碰。

import type { DatabaseSync } from "node:sqlite";

export interface ContainersStoreDeps {
  db: DatabaseSync;
  /** 注入时钟（写入 created_ts / updated_ts 用） */
  now(): number;
  randomUUID(): string;
}

export interface PlanContainer {
  containerId: string;
  name: string;
  sortKey: string;
  /** 归属该清单的存活计划数（读路径汇总，不落库） */
  planCount: number;
}

/** 清单名长度上限：名字只是分组标签，不承载正文 */
const NAME_MAX_CHARS = 100;

/** 校验清单名：trim 后非空、不超上限；返回干净名字，失败抛中文错误 */
export function validateContainerName(name: unknown): string {
  const trimmed = typeof name === "string" ? name.trim() : "";
  if (trimmed === "") throw new Error("清单名不能为空");
  if (trimmed.length > NAME_MAX_CHARS) throw new Error(`清单名过长（≤${NAME_MAX_CHARS} 字）`);
  return trimmed;
}

/** 读某用户某清单（不存在返回 undefined；归属用户隔离） */
export function getContainer(db: DatabaseSync, uid: string, containerId: string): PlanContainer | undefined {
  const row = db.prepare("SELECT * FROM plan_containers WHERE uid = ? AND container_id = ?").get(uid, containerId) as
    PlanContainerRow | undefined;
  if (row === undefined) return undefined;
  return rowToContainer(db, uid, row);
}

/** 列出某用户全部清单，按 sort_key 字典序，附计划数 */
export function listContainers(db: DatabaseSync, uid: string): PlanContainer[] {
  const rows = db
    .prepare("SELECT * FROM plan_containers WHERE uid = ? ORDER BY sort_key, container_id")
    .all(uid) as unknown as PlanContainerRow[];
  return rows.map((row) => rowToContainer(db, uid, row));
}

/** 新建清单，返回容器 ID；重名不拦截（清单是标签，允许同名分组并存） */
export function createContainer(deps: ContainersStoreDeps, uid: string, name: string): { containerId: string } {
  const clean = validateContainerName(name);
  const containerId = deps.randomUUID();
  const now = deps.now();
  deps.db
    .prepare(
      `INSERT INTO plan_containers (container_id, uid, name, sort_key, created_ts, updated_ts)
         VALUES (?, ?, ?, '', ?, ?)`,
    )
    .run(containerId, uid, clean, now, now);
  return { containerId };
}

/** 重命名清单：名字更新，归属计划不动 */
export function renameContainer(deps: ContainersStoreDeps, uid: string, containerId: string, name: string): void {
  const clean = validateContainerName(name);
  const result = deps.db
    .prepare("UPDATE plan_containers SET name = ?, updated_ts = ? WHERE uid = ? AND container_id = ?")
    .run(clean, deps.now(), uid, containerId);
  if (result.changes === 0) throw new Error(`清单「${containerId}」不存在或不属于当前用户`);
}

/**
 * 删除清单：只删清单行；归属它的计划保留，container_id 置空回到未分组。
 * 不级联删除任何计划（issue #11 边界：分组不是状态，删清单不动任务）。
 */
export function deleteContainer(deps: ContainersStoreDeps, uid: string, containerId: string): void {
  const existed = deps.db
    .prepare("SELECT 1 FROM plan_containers WHERE uid = ? AND container_id = ?")
    .get(uid, containerId);
  if (existed === undefined) throw new Error(`清单「${containerId}」不存在或不属于当前用户`);
  deps.db.prepare("UPDATE plans SET container_id = NULL WHERE uid = ? AND container_id = ?").run(uid, containerId);
  deps.db.prepare("DELETE FROM plan_containers WHERE uid = ? AND container_id = ?").run(uid, containerId);
}

interface PlanContainerRow {
  container_id: string;
  name: string;
  sort_key: string;
}

function rowToContainer(db: DatabaseSync, uid: string, row: PlanContainerRow): PlanContainer {
  const count = db
    .prepare("SELECT COUNT(*) AS n FROM plans WHERE uid = ? AND container_id = ?")
    .get(uid, row.container_id) as { n: number };
  return {
    containerId: row.container_id,
    name: row.name,
    sortKey: row.sort_key,
    planCount: count.n,
  };
}
