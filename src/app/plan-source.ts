// 任务模型 v2 第 6 片 · 读口子灰度开关（docs/design/task-model.md §13 第 6 片）。
// meta 键 plans_source ∈ projection | ledger：
// - projection（缺省）：任务流/今天页计划列表读 plans 投影（四态 + 三时间 + priority + sort_key）；
// - ledger：回退旧的账本 scope 折叠路径（fold.ts todayView），旧代码本片保留不删。
// 缺行 / 坏值一律回落 projection（新口径优先；与 rtc/mode.ts 的保守回落风格一致）。

import type { DatabaseSync } from "node:sqlite";

export type PlanSource = "projection" | "ledger";

const VALID_SOURCES: readonly PlanSource[] = ["projection", "ledger"];

/** 读当前计划列表数据源；缺行或值非法时返回 "projection" */
export function plansSource(db: DatabaseSync): PlanSource {
  const row = db.prepare("SELECT value FROM meta WHERE key = 'plans_source'").get() as { value: string } | undefined;
  const value = row?.value;
  return (VALID_SOURCES as readonly string[]).includes(value ?? "") ? (value as PlanSource) : "projection";
}

/** 写当前数据源（测试装配与后续设置入口用；本片 HTTP 面不暴露切换口子） */
export function setPlansSource(db: DatabaseSync, source: PlanSource): void {
  db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('plans_source', ?)").run(source);
}
