// 任务模型 v2 · 第 5 片：adoc 导出纯函数（设计 §10）。
// 本文件零 IO、不碰 node:sqlite / fs：只负责把内存里的计划对象渲染成 adoc 文本与相对路径，
// 读写盘的薄层在 plan-export.ts。四条硬要求：幂等、不写导出时间、排序稳定、只读快照。

/** 四态 + 放弃标记（设计 §2）；状态是 plans 字段，不是目录。 */
export type PlanStatus = "todo" | "in_progress" | "testing" | "done";

/** 重复规则（设计 §4）：本片接口预留；重复列由第 3 片落库，IO 层当前恒传 null。 */
export interface PlanRecur {
  every: number;
  unit: "day" | "week" | "month";
  mode: "fixed" | "catchup" | "after_done";
  base: "due" | "start" | "done";
  until?: string;
}

/** 导出用的计划投影对象（字段对齐 plans 冻结列，见任务模型分片说明）。 */
export interface AdocPlan {
  planId: string;
  title: string;
  status: PlanStatus;
  dropped?: boolean;
  dropReason?: string;
  waitDate?: string;
  waitTime?: string;
  scheduledDate?: string;
  scheduledTime?: string;
  dueDate?: string;
  dueTime?: string;
  startDate?: string;
  startTime?: string;
  /** IANA 时区名（如 Asia/Shanghai）；时间属性必须带它，绝不写浮动时间。 */
  tz: string;
  priority?: string;
  sortKey?: string;
  parentId?: string;
  /** 清单名（issue #11）：只带出分组标签，不进状态四态；未分组整段省略 */
  containerName?: string;
  /** 附件引用位（issue #10）：只存 id/name；导出只显示名字与数量，绝不带二进制内容 */
  attachments?: { id: string; name: string }[];
  details?: string;
  /**
   * 前置依赖 planId 列表。口径（设计 §6）：只收 hard 依赖——hard 未完成时后续不进「可做」；
   * soft 仅提示不拦截，不写进 `:depends-on:`。
   */
  dependsOn?: string[];
  recur?: PlanRecur | null;
}

/** 四个状态目录名（顺序即 index.adoc 里的展示顺序）。 */
export const STATUS_DIRS: readonly PlanStatus[] = ["todo", "in_progress", "testing", "done"];

const PRIORITY_RANK: Record<string, number> = { critical: 0, high: 1, medium: 2, low: 3 };
const UNIT_SHORT: Record<PlanRecur["unit"], string> = { day: "d", week: "w", month: "m" };

/**
 * 时刻格式化：有日期+时间写 `YYYY-MM-DDTHH:mm[IANA]`，只有日期写 `YYYY-MM-DD[IANA]`。
 * 没有日期就返回 undefined（HH:mm 不允许脱离日期单独出现，设计 §3 硬规矩 2）。
 */
function formatClock(date?: string, time?: string, tz?: string): string | undefined {
  if (!date) return undefined;
  const tzPart = tz ? `[${tz}]` : "";
  return time ? `${date}T${time}${tzPart}` : `${date}${tzPart}`;
}

/** 空值排后的字符串比较；同键再由调用方用 planId 兜底，保证排序稳定（§10 硬要求 3）。 */
function compareNullable(a?: string, b?: string): number {
  if (!a && !b) return 0;
  if (!a) return 1;
  if (!b) return -1;
  return a < b ? -1 : a > b ? 1 : 0;
}

function priorityRank(priority?: string): number {
  return priority !== undefined && PRIORITY_RANK[priority] !== undefined ? PRIORITY_RANK[priority]! : 4;
}

/** 状态内排序：scheduled_date → due_date → priority（critical 在前）→ sort_key → planId。 */
export function comparePlans(a: AdocPlan, b: AdocPlan): number {
  return (
    compareNullable(a.scheduledDate, b.scheduledDate) ||
    compareNullable(a.dueDate, b.dueDate) ||
    priorityRank(a.priority) - priorityRank(b.priority) ||
    compareNullable(a.sortKey, b.sortKey) ||
    a.planId.localeCompare(b.planId)
  );
}

/** 标题 → slug：非 a-z0-9 一律替换为 `-`，折叠连续 `-`，去首尾 `-`，截 40 字符。 */
function slugify(title: string): string {
  return title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
}

/** 文件名 `{plan_id}-{slug}.adoc`；slug 清洗后为空则省略，落成 `{plan_id}.adoc`。 */
export function adocFileName(plan: AdocPlan): string {
  const slug = slugify(plan.title);
  return slug ? `${plan.planId}-${slug}.adoc` : `${plan.planId}.adoc`;
}

/** 重复规则行：`fixed 1w` / `catchup 3d` / `after_done 1m`。 */
function recurLine(recur: PlanRecur): string {
  return `${recur.mode} ${recur.every}${UNIT_SHORT[recur.unit]}`;
}

/** 单个计划的 .adoc 全文：头部属性按 §10 顺序排列，无值整行不写；正文只放 details。 */
export function renderPlanAdoc(plan: AdocPlan): string {
  const lines: string[] = [`= ${plan.title}`, `:plan-id: ${plan.planId}`, `:status: ${plan.status}`];

  if (plan.dropped) lines.push(`:dropped: ${plan.dropReason ?? "1"}`);

  const due = formatClock(plan.dueDate, plan.dueTime, plan.tz);
  if (due) lines.push(`:due: ${due}`);
  const scheduled = formatClock(plan.scheduledDate, plan.scheduledTime, plan.tz);
  if (scheduled) lines.push(`:scheduled: ${scheduled}`);
  const wait = formatClock(plan.waitDate, plan.waitTime, plan.tz);
  if (wait) lines.push(`:wait: ${wait}`);
  if (plan.priority) lines.push(`:priority: ${plan.priority}`);
  if (plan.dependsOn && plan.dependsOn.length > 0) lines.push(`:depends-on: ${plan.dependsOn.join(", ")}`);
  if (plan.recur) {
    lines.push(`:recur: ${recurLine(plan.recur)}`);
    lines.push(`:recur-base: ${plan.recur.base}`);
    // §10 属性序列未列 until；补在序列末尾，`:recur-until:` 仅在有值时出现。
    if (plan.recur.until) lines.push(`:recur-until: ${plan.recur.until}`);
  }
  if (plan.parentId) lines.push(`:parent: ${plan.parentId}`);
  if (plan.containerName) lines.push(`:container: ${plan.containerName}`);
  if (plan.attachments && plan.attachments.length > 0) {
    lines.push(`:attachments: ${plan.attachments.length}`);
    lines.push(`:attachment-names: ${plan.attachments.map((a) => a.name).join(", ")}`);
  }

  const details = plan.details?.trim();
  if (details) {
    // 属性块结束后空两行再写正文；details 原样输出，机器不解析。
    lines.push("", "", details);
  }
  return `${lines.join("\n")}\n`;
}

/** index.adoc 里链接标签：标题里的方括号会被 adoc 解析成链接边界，换成全角括号兜底。 */
function escapeLinkLabel(title: string): string {
  return title.replace(/\[/g, "〔").replace(/\]/g, "〕");
}

/**
 * 整棵导出树：相对路径 → 文件内容。含 `index.adoc` 与四个状态目录；空目录也保留对应小节。
 * 纯函数：相同输入恒相同输出（A7-1 幂等的基础），不写任何导出时间戳（§10 硬要求 2）。
 */
export function renderAdocTree(plans: AdocPlan[]): Map<string, string> {
  const groups = new Map<PlanStatus, AdocPlan[]>(STATUS_DIRS.map((dir) => [dir, []]));
  for (const plan of plans) groups.get(plan.status)!.push(plan);
  for (const list of groups.values()) list.sort(comparePlans);

  const tree = new Map<string, string>();
  const indexLines: string[] = ["= 任务快照", ""];

  for (const status of STATUS_DIRS) {
    const list = groups.get(status)!;
    indexLines.push(`== ${status}（${list.length}）`, "");
    for (const plan of list) {
      const rel = `${status}/${adocFileName(plan)}`;
      tree.set(rel, renderPlanAdoc(plan));
      indexLines.push(`- link:${rel}[${escapeLinkLabel(plan.title)}]`);
    }
    indexLines.push("");
  }

  tree.set("index.adoc", `${indexLines.join("\n").trimEnd()}\n`);
  return tree;
}
