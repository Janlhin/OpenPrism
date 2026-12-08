// 依赖图：校验、成环检测与可做判定（任务模型 v2 第 4 片，docs/design/task-model.md §6）。
// 纪律：纯函数——不读库、不读时钟、不改入参；多条错误一次返回，不抛栈（调用方决定怎么抛）。

export type DepMode = "hard" | "soft";
export type PlanStatus = "todo" | "in_progress" | "testing" | "done";

/** 前置任务的快照状态（供可做判定用） */
export interface DepPrior {
  planId: string;
  status: PlanStatus;
  dropped?: boolean;
}

export interface DepEdge {
  beforeId: string;
  afterId: string;
  mode: DepMode;
  /** 预留：调用方回填前置快照时可带上（纯函数内部不依赖它） */
  prior?: DepPrior[];
}

/**
 * 校验一条依赖边。返回空数组 = 通过；否则多条错误一次聚合。
 * - 自指 before==after 拒（dependency_self）；
 * - mode 只能 hard/soft；两端 planId 不能为空。
 */
export function validateDep(edge: { beforeId: string; afterId: string; mode: string }): {
  code: string;
  message: string;
}[] {
  const errors: { code: string; message: string }[] = [];

  if (!edge.beforeId || !edge.afterId) {
    errors.push({ code: "dep_id_empty", message: "依赖两端的计划 ID 都不能为空" });
  }
  if (edge.beforeId === edge.afterId) {
    errors.push({ code: "dependency_self", message: `计划「${edge.beforeId}」不能把自己设为前置` });
  }
  if (edge.mode !== "hard" && edge.mode !== "soft") {
    errors.push({ code: "dep_mode_invalid", message: `依赖模式「${String(edge.mode)}」只能是 hard / soft` });
  }

  return errors;
}

/**
 * 成环检测（纯图算法）：把候选边 before→after 加进既有边集后，
 * 能否从 after 沿出边走回 before；能走回 = 成环（A→B→C→A 多跳也能抓到）。
 */
export function hasCycle(
  edges: { beforeId: string; afterId: string }[],
  candidate: { beforeId: string; afterId: string },
): boolean {
  const adjacency = new Map<string, string[]>();
  const push = (from: string, to: string): void => {
    const list = adjacency.get(from) ?? [];
    list.push(to);
    adjacency.set(from, list);
  };
  for (const edge of edges) push(edge.beforeId, edge.afterId);
  push(candidate.beforeId, candidate.afterId);

  // DFS：从候选边的 after 出发，若能走到 candidate.before 即成环
  const stack: string[] = [candidate.afterId];
  const visited = new Set<string>();
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (current === candidate.beforeId) return true;
    if (visited.has(current)) continue;
    visited.add(current);
    for (const next of adjacency.get(current) ?? []) stack.push(next);
  }
  return false;
}

/**
 * 判定一个计划今天能不能做。
 * - hard 前置：未 done 且未 dropped → 拦截，进 blockers；
 * - soft 前置：未 done 也不拦，只回落 blockers 作提示；
 * - 前置被放弃（dropped）：不构成阻塞——放弃的任务不该永远卡住后续（docs §6 口径）；
 * - 前置在状态表里查不到：按未完成保守处理（hard 拦、soft 提示）。
 */
export function isRunnable(
  plan: { planId: string; status: PlanStatus; dropped?: boolean },
  edges: DepEdge[],
  statusById: Map<string, { status: PlanStatus; dropped?: boolean }>,
): { runnable: boolean; blockers: string[] } {
  const blockers: string[] = [];
  let hardBlocked = false;

  for (const edge of edges) {
    if (edge.afterId !== plan.planId) continue;
    const prior = statusById.get(edge.beforeId);

    // 前置已放弃：不阻塞后续
    if (prior?.dropped) continue;
    // 前置已完成：不阻塞
    if (prior?.status === "done") continue;

    blockers.push(edge.beforeId);
    if (edge.mode === "hard") hardBlocked = true;
  }

  return { runnable: !hardBlocked, blockers };
}
