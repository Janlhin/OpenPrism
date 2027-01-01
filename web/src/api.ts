// API 客户端：fetch（cookie 同源自动带）+ EventSource SSE。类型与服务器路由一一对应。

// S4/S5 客户端零换算：tz 只做「上报浏览器时区」这一件事，today/日差由服务端算好返回
import { browserTzOffsetMinutes } from "./days";

export interface ConversationEntry {
  id: string;
  title: string;
  createdTs: number;
}

/** 模型供应商（BYOK 多供应商列表视图；Key 永不回传，只有 hasKey） */
export interface ModelProvider {
  id: string;
  platform: string;
  baseURL: string;
  model: string;
  /** 上下文窗口 tokens；null = harness 默认 64K */
  contextWindow: number | null;
  hasKey: boolean;
  /** 提供方用途：chat=对话/提取，embedding=记忆向量（2026-09-18） */
  kind: string;
  /** 该模型是否支持图片识别（多模态）：对话里发图的前提 */
  multimodal: boolean;
}

/** 用户形象（头像图片 data URL / emoji / 色盘） */
export interface FaceLoose {
  avatar: string;
  emoji: string;
  color: string;
}

export interface ConversationEntry {
  id: string;
  title: string;
  /** 置顶（定时提醒会话） */
  pinned: boolean;
  createdTs: number;
  /** 场景标签（2026-10-12 工作台化一期）：null = 未打标；侧栏按场景过滤 */
  scene?: string | null;
}

export interface TodayPlanView {
  planId: string;
  title: string;
  scope: string;
  due?: string;
  done: boolean;
  checkinTs?: number;
  /** 确定性状态：overdue/dueToday/doing/todo/upcoming/done（旧服务端无此字段 → 用 done 兜底） */
  state?: "overdue" | "dueToday" | "doing" | "todo" | "upcoming" | "done";
  /** 当前可撤销的打卡 seq：deadline 型完成=全部存活 done 打卡；周期型今日 done=今日打卡——撤销=逐条作废（与计划页同规） */
  doneSeqs?: number[];
  /** 最近 10 条存活 done 打卡（倒序，含非今日）——撤历史卡凭据 */
  checkins?: { seq: number; at: number }[];
  /** 账本 seq：逾期「跳过」= 作废该 plan 记录 */
  seq?: number;
  /** 完成时刻（最新存活 done 打卡）——已完成视图按它倒序/过滤近 30 天 */
  doneAt?: number;
  /** 今天完成的确定性标记（评审 #14）：周期型=今日打过卡；deadline 型=最新完成打卡在今天（上周完成的里程碑 state=done 但 doneToday=false） */
  doneToday?: boolean;
  /** 习惯计划（2026-09-30）：配额与当前周期进度，成对出现——day=今日打卡次数；week/month/year=本期不同本地日数 */
  weekdays?: number[];
  timesPerPeriod?: number;
  periodCount?: number;
  /** 执行内容（2026-10-17 计划执行内容存储与AI读取）：有标记可展开；HTTP 面带全文，AI 面只标记 */
  hasDetails?: boolean;
  details?: string;
}

export interface TodayFlowView {
  seq: number;
  time: number;
  category: string;
  note?: string;
  value?: number;
  unit?: string;
}

export interface TodayView {
  date: string;
  /** S4/S5：服务端 today 的显式别名（RTC 权威日期），前端零换算只认这两个字段 */
  today?: string;
  /** 服务端校验并回显的用户时区（分钟，UTC+8 → 480） */
  tzOffsetMinutes?: number;
  flows: TodayFlowView[];
  plans: TodayPlanView[];
  totalByCategory: { category: string; total: number; count: number }[];
  streakDays: number;
  checkinStreakDays?: number;
  /** 今日必做（确定性折叠：逾期 > 今日截止 > 覆盖今天的未完成；目标层级 2026-09-30 下线后无补位终端） */
  top3: TopItemLoose[];
}

/** 今日必做条目（确定性折叠：逾期 > 今日截止 > 覆盖今天） */
export interface TopItemLoose {
  kind: "overdue" | "dueToday" | "today";
  title: string;
  planId?: string;
  due?: string;
  /** 习惯计划当前周期进度（如 "2/3"；2026-09-30 习惯化） */
  progress?: string;
  /** 有执行内容（2026-10-17 计划执行内容存储与AI读取）：AI 见标记单查全文 */
  hasDetails?: boolean;
}

/** 会话日志事件（harness 九事件）的宽松视图 */
/** 内容块宽松视图：文本 / 图片（内联 base64 或 blobRef 引用）/ 文本附件 / 工具调用。
 * 图片双形态（2026-10-17 媒体膨胀治理）：老事件内联 data；新事件只留 blobRef，
 * 前端经 GET /api/conversations/:cid/blobs/:ref 按需取图（img src 直连，同源带 cookie）。 */
export interface BlockLoose {
  type: string;
  text?: string;
  mediaType?: string;
  data?: string;
  blobRef?: string;
  name?: string;
}

/** 图片块的显示源：内联 data → data URL；引用 → blob 接口 URL（cid 归属服务端校验） */
export function imageSrcOf(cid: string, image: BlockLoose): string {
  if (image.data !== undefined) return `data:${image.mediaType ?? "image/webp"};base64,${image.data}`;
  if (image.blobRef !== undefined) return `/api/conversations/${encodeURIComponent(cid)}/blobs/${image.blobRef}`;
  return "";
}

export interface SessionEventLoose {
  type: string;
  seq?: number;
  ts?: number;
  channel?: string;
  message?: { role: string; content: BlockLoose[]; reasoning?: string; interrupted?: boolean };
  id?: string;
  name?: string;
  args?: unknown;
  isError?: boolean;
  code?: string;
  uiSummary?: string;
  content?: BlockLoose[];
  reason?: string;
  /** request/header 事件：本回合实际请求的模型 id（2026-10-19 模型身份可见性） */
  model?: string;
}

/** AgentLiveEvent 的宽松视图（SSE 载荷） */
export interface LiveEventLoose {
  type: string;
  status?: string;
  text?: string;
  message?: SessionEventLoose["message"];
  id?: string;
  name?: string;
  isError?: boolean;
  content?: BlockLoose[];
  uiSummary?: string;
  code?: string;
  reason?: string;
  error?: string;
  /** compaction 事件：压缩结果（2026-10-19 手动压缩入口，含自动压缩完成提示） */
  ok?: boolean;
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    ...init,
    headers: { "Content-Type": "application/json", ...(init?.headers ?? {}) },
  });
  if (!res.ok) {
    let error = `HTTP ${res.status}`;
    let code: string | undefined;
    try {
      const body = (await res.json()) as { error?: string; code?: string };
      error = body.error ?? error;
      code = body.code;
    } catch {
      /* 保持状态码文案 */
    }
    throw Object.assign(new Error(error), { status: res.status, code });
  }
  return (await res.json()) as T;
}

export interface MeLoose {
  username: string;
  face: FaceLoose;
  /** 用户档案时区（分钟；缺省 = 未上报，前端静默补报） */
  tzOffsetMinutes?: number;
  /** 用户档案 IANA 时区名（S6 引导确认后落库；缺省 = 未确认过） */
  timezone?: string;
  /** 用户是否确认过时区（S6 首启引导的判据之一） */
  tzConfirmed?: boolean;
}

/** GET /api/tzinfo（S6/S7/S8）：时区权威事实来自缝 B `now`；calibrated=null = 缝 B 未带校准标志（预留） */
export interface TzInfo {
  timezone: string | null;
  tzdbVersion: string | null;
  calibrated: boolean | null;
  tzConfirmed: boolean;
  utcOffset?: string | null;
}

/** GET /api/rtc/ics-reconcile（S10）：ICS 导出对账事实来自缝 B；缝 B 未提供对账命令前 available=false */
export interface RtcIcsReconcile {
  /** 对账事实可读；缝 B 尚未提供对账命令时恒为 false */
  available: boolean;
  /** available=false 的原因：rtc_unreachable=缝 B 不可达；seam_b_no_reconcile_command=缝 B 未提供对账命令 */
  reason: "rtc_unreachable" | "seam_b_no_reconcile_command" | null;
  /** 最近一次对账时间（ISO 8601）；未知 = null */
  lastReconciledAt: string | null;
  /** 漂移清单（影子账本 vs .ics 真相层逐条说明）；空数组 = 一致；未知 = null */
  drift: string[] | null;
  /** 日历快照状态（快照 CAS 自愈用）；未知 = null */
  snapshotOk: boolean | null;
  /** 缝 B 是否已提供「重新对账」触发命令（rebuild-ics）；未提供 = false */
  canReconcile: boolean;
}

/** 一条待发附件（浏览器加工后的形态） */
export interface AttachmentInput {
  kind: "image" | "file";
  name: string;
  mediaType: string;
  /** kind=image：base64 裸数据 */
  dataBase64?: string;
  /** kind=file：正文 */
  text?: string;
}

export type PlanStatusLoose = "todo" | "in_progress" | "testing" | "done";

export interface PlanViewV2 {
  planId: string;
  title: string;
  scope: string;
  due?: string;
  done: boolean;
  checkinTs?: number;
  /** 确定性状态：overdue/dueToday/doing/todo/upcoming/done（旧服务端无此字段 → 用 done 兜底） */
  state?: "overdue" | "dueToday" | "doing" | "todo" | "upcoming" | "done";
  /** 当前可撤销的打卡 seq：deadline 型完成=全部存活 done 打卡；周期型今日 done=今日打卡——撤销=逐条作废（与计划页同规） */
  doneSeqs?: number[];
  /** 最近 10 条存活 done 打卡（倒序，含非今日）——撤历史卡凭据 */
  checkins?: { seq: number; at: number }[];
  /** 账本 seq：逾期「跳过」= 作废该 plan 记录 */
  seq?: number;
  /** 完成时刻（最新存活 done 打卡）——已完成视图按它倒序/过滤近 30 天 */
  doneAt?: number;
  /** 今天完成的确定性标记（评审 #14）：周期型=今日打过卡；deadline 型=最新完成打卡在今天（上周完成的里程碑 state=done 但 doneToday=false） */
  doneToday?: boolean;
  /** 习惯计划（2026-09-30）：配额与当前周期进度，成对出现——day=今日打卡次数；week/month/year=本期不同本地日数 */
  timesPerPeriod?: number;
  periodCount?: number;
  /** 执行内容（2026-10-17 计划执行内容存储与AI读取）：有标记可展开；HTTP 面带全文，AI 面只标记 */
  hasDetails?: boolean;
  details?: string;
  // ── 投影面补充字段（任务模型 v2 第 6 片；ledger 分支恒缺省，前端按 plansSource 分支消费） ──
  /** 四态：todo/in_progress/testing/done */
  status?: PlanStatusLoose;
  dropped?: boolean;
  dropReason?: string;
  startDate?: string;
  startTime?: string;
  scheduledDate?: string;
  scheduledTime?: string;
  waitDate?: string;
  waitTime?: string;
  dueDate?: string;
  dueTime?: string;
  tz?: string;
  priority?: string;
  sortKey?: string;
  /** 清单归属（issue #11）：缺省 = 未分组；分组只影响显示，不进状态四态 */
  containerId?: string;
  /** 清单名（按 containerId 关联带出；未分组省略） */
  containerName?: string;
  /** 附件引用（issue #10）：只存 id/name，不存二进制、不做上传；文件本体将来放数据目录外 */
  attachments?: { id: string; name: string }[];
  /** 被 hard 前置拦截：不进「现在做」，但留在列表里 */
  blocked?: boolean;
  blockers?: string[];
  blockerTitles?: string[];
  blockedReason?: string;
}

// ── 甘特图（2026-12-27）：服务端按 tz 算好窗口与日偏移，前端只按 left/width 百分比渲染 ──
export interface GanttColumn {
  date: string;
  year: number;
  month: number;
  day: number;
  /** 一 二 三 四 五 六 日 */
  weekday: string;
  isWeekend: boolean;
  isToday: boolean;
  isMonthStart: boolean;
}
export interface GanttBar {
  planId: string;
  title: string;
  status: PlanStatusLoose;
  done: boolean;
  overdue: boolean;
  blocked: boolean;
  /** bar = 起止双端；milestone = 只有单日（只有截止/开始/计划日之一） */
  kind: "bar" | "milestone";
  startDate: string;
  endDate: string;
  /** 窗口内 0 基日偏移与宽度（天，含首尾，已按窗口裁剪） */
  left: number;
  width: number;
  containerId?: string;
  containerName?: string;
}
export interface GanttGroup {
  id: string;
  name: string;
  rows: GanttBar[];
}
export interface GanttUnscheduled {
  planId: string;
  title: string;
  status: PlanStatusLoose;
  done: boolean;
  containerName?: string;
}
export interface GanttView {
  today: string;
  from: string;
  to: string;
  days: number;
  weeks: number;
  offsetDays: number;
  columns: GanttColumn[];
  /** 今天在窗口内的 0 基列号；不在窗口为 null */
  todayIndex: number | null;
  groups: GanttGroup[];
  unscheduled: GanttUnscheduled[];
  /** 有日期但整段落在窗口外的计划数 */
  outsideCount: number;
}

export interface PlanPayloadLoose {
  planId: string;
}
/** plan 卡读时实时解析的引用面（后端派生，前端只读；计划不存在为 null） */
export interface WidgetRefLoose {
  planId: string;
  title: string;
  status: PlanStatusLoose;
  dropped: boolean;
  dueDate?: string;
}

export type NotifyChannel = "inapp" | "wechat" | "qq" | "telegram" | "discord" | "whatsapp";

export const api = {
  register: (username: string, password: string) =>
    request<{ uid: string; username: string }>("/api/auth/register", {
      method: "POST",
      body: JSON.stringify({ username, password }),
    }),
  login: (username: string, password: string) =>
    request<{ uid: string; username: string }>("/api/auth/login", {
      method: "POST",
      body: JSON.stringify({ username, password }),
    }),
  logout: () => request<{ ok: boolean }>("/api/auth/logout", { method: "POST" }),
  me: () => request<MeLoose>("/api/auth/me"),
  updateProfile: (patch: {
    avatar?: string;
    emoji?: string;
    color?: string;
    tzOffsetMinutes?: number;
    timezone?: string;
  }) => request<MeLoose>("/api/auth/profile", { method: "PUT", body: JSON.stringify(patch) }),

  // ── 时区（S6/S7/S8，Rules_Todo_Cron#184） ─────────────────
  getTzInfo: () => request<TzInfo>("/api/tzinfo"),
  confirmTz: (input?: { timezone?: string }) =>
    request<{ ok: boolean; timezone: string | null; tzConfirmed: boolean }>("/api/tzinfo/confirm", {
      method: "POST",
      body: JSON.stringify(input ?? {}),
    }),

  // ── ICS 导出对账（S10，Rules_Todo_Cron#184） ─────────────
  getIcsReconcile: () => request<RtcIcsReconcile>("/api/rtc/ics-reconcile"),

  // ── 模型接入（BYOK 多供应商） ──────────────────────────
  getModels: () => request<{ activeId: string | null; providers: ModelProvider[] }>("/api/models"),
  addModel: (input: {
    baseURL: string;
    apiKey?: string;
    model: string;
    contextWindow?: number | null;
    platform?: string;
    kind?: string;
    multimodal?: boolean;
  }) => request<{ id: string }>("/api/models", { method: "POST", body: JSON.stringify(input) }),
  updateModel: (
    id: string,
    input: {
      baseURL?: string;
      apiKey?: string;
      model?: string;
      contextWindow?: number | null;
      kind?: string;
      multimodal?: boolean;
    },
  ) => request<{ ok: boolean }>(`/api/models/${id}`, { method: "PUT", body: JSON.stringify(input) }),
  deleteModel: (id: string) => request<{ ok: boolean }>(`/api/models/${id}`, { method: "DELETE" }),
  activateModel: (id: string) => request<{ ok: boolean }>(`/api/models/${id}/active`, { method: "PUT" }),
  // 连接测试客户端也设兜底超时（服务端 45s 中断之外，网络层挂起时浏览器侧 60s 必出结果，页面不再干等）
  testModel: (id: string) =>
    request<{ ok: boolean; error?: string }>(`/api/models/${id}/test`, {
      method: "POST",
      signal: AbortSignal.timeout(60_000),
    }),
  /** 表单草稿测试（未保存也能测）：Key 留空且 editingId 有值时，服务端沿用该行已存 Key */
  testModelDraft: (draft: {
    baseURL: string;
    model: string;
    apiKey?: string;
    kind?: string;
    editingId?: string | null;
  }) =>
    request<{ ok: boolean; error?: string }>("/api/models/test", {
      method: "POST",
      body: JSON.stringify(draft),
      signal: AbortSignal.timeout(60_000),
    }),

  listConversations: () => request<ConversationEntry[]>("/api/conversations"),
  createConversation: (title?: string) =>
    request<ConversationEntry>("/api/conversations", { method: "POST", body: JSON.stringify(title ? { title } : {}) }),
  deleteConversation: (cid: string) => request<{ ok: boolean }>(`/api/conversations/${cid}`, { method: "DELETE" }),
  autoTitle: (cid: string) =>
    request<{ ok: boolean; title?: string }>(`/api/conversations/${cid}/title`, { method: "POST" }),
  /** 手动压缩（2026-10-19）：要求会话空闲；错误带可读文案（太短 / AI 回复中） */
  compactConversation: (cid: string) =>
    request<{ ok: boolean }>(`/api/conversations/${cid}/compact`, { method: "POST" }),
  /** 分段加载（2026-09-23）：limit = 最近 N 条；before = seq 游标（取更早一段）；都不传 = 全量 */
  conversationEvents: (cid: string, options?: { before?: number; limit?: number }): Promise<SessionEventLoose[]> => {
    const params = new URLSearchParams();
    if (options?.before !== undefined) params.set("before", String(options.before));
    if (options?.limit !== undefined) params.set("limit", String(options.limit));
    const query = params.toString();
    return request<SessionEventLoose[]>(`/api/conversations/${cid}/events${query ? `?${query}` : ""}`);
  },
  sendMessage: (cid: string, text: string, attachments: AttachmentInput[] = [], thinking?: boolean) =>
    request<{ ok: boolean }>(`/api/conversations/${cid}/messages`, {
      method: "POST",
      body: JSON.stringify({
        text,
        ...(attachments.length > 0 ? { attachments } : {}),
        ...(thinking !== undefined ? { thinking } : {}),
      }),
    }),
  /** 手动中止当前回合（2026-09-27 打断）：部分输出保留为 interrupted 消息 */
  stopConversation: (cid: string) => request<{ ok: boolean }>(`/api/conversations/${cid}/stop`, { method: "POST" }),

  today: () => request<TodayView>(`/api/today?tz=${browserTzOffsetMinutes()}`),
  quickFlow: (input: { category: string; note?: string; value?: number; unit?: string }) =>
    request<{ seq: number }>("/api/flows", { method: "POST", body: JSON.stringify(input) }),
  voidRecord: (seq: number) => request<{ ok: boolean }>("/api/void", { method: "POST", body: JSON.stringify({ seq }) }),
  checkin: (planId: string, done = true, date?: string) =>
    request<{ ok: boolean; seq?: number }>("/api/checkin", {
      method: "POST",
      body: JSON.stringify({ planId, done, ...(date !== undefined ? { date } : {}) }),
    }),

  // ── 计划（双入口：对话工具 + Today 页直建/编辑，共用同一账本校验） ──
  createPlan: (input: {
    title: string;
    scope: "day" | "week" | "month" | "year" | "ndays" | "deadline";
    due?: string;
    ndays?: number;
    timesPerPeriod?: number;
    details?: string;
    weekdays?: number[];
  }) => request<{ planId: string; ts: number }>("/api/plans", { method: "POST", body: JSON.stringify(input) }),
  /** UI 修订计划（2026-09-29）：与 update_plan 工具同源（mergePlanUpdate）——追加新版本+void 旧记录，planId 稳定。
   *  details（2026-10-17 执行内容）：不传=保持、空白串=清除、非空=设置 */
  updatePlan: (
    planId: string,
    patch: { title?: string; scope?: string; due?: string; ndays?: number; details?: string; weekdays?: number[] },
  ) =>
    request<{ ok: boolean; planId: string; title: string }>(`/api/plans/${encodeURIComponent(planId)}`, {
      method: "PUT",
      body: JSON.stringify(patch),
    }),
  /** 甘特图读口（2026-12-27） */
  planGantt: (offset: number, weeks: number) =>
    request<GanttView>(`/api/plans/gantt?tz=${browserTzOffsetMinutes()}&offset=${offset}&weeks=${weeks}`),
  setPlanStatus: (planId: string, patch: { status?: PlanStatusLoose; dropped?: boolean; dropReason?: string }) =>
    request<{ ok: boolean }>(`/api/plans/${encodeURIComponent(planId)}/status`, {
      method: "PUT",
      body: JSON.stringify(patch),
    }),
  updatePlanTimes: (planId: string, patch: Record<string, unknown>) =>
    request<{ ok: boolean }>(`/api/plans/${encodeURIComponent(planId)}/times`, {
      method: "PUT",
      body: JSON.stringify(patch),
    }),

  // ── 清单（issue #11）：任务的分组层 ──
  listContainers: () => request<{ containerId: string; name: string; planCount: number }[]>("/api/plan-containers"),
  createContainer: (name: string) =>
    request<{ containerId: string }>("/api/plan-containers", { method: "POST", body: JSON.stringify({ name }) }),
  renameContainer: (id: string, name: string) =>
    request<{ ok: boolean }>(`/api/plan-containers/${encodeURIComponent(id)}`, {
      method: "PUT",
      body: JSON.stringify({ name }),
    }),
  deleteContainer: (id: string) =>
    request<{ ok: boolean }>(`/api/plan-containers/${encodeURIComponent(id)}`, { method: "DELETE" }),
  setPlanContainer: (planId: string, containerId: string | null) =>
    request<{ ok: boolean; planId: string }>(`/api/plans/${encodeURIComponent(planId)}/container`, {
      method: "POST",
      body: JSON.stringify({ containerId }),
    }),
};

/** 对话 SSE 重连退避（#326）：最多 5 次，1/2/4/8/16 秒，超限后关闭交用户手动重连 */
const STREAM_MAX_RETRIES = 5;
const STREAM_BASE_DELAY_MS = 1000;
const STREAM_MAX_DELAY_MS = 16000;

export type ConversationStreamState =
  { kind: "connected" } | { kind: "reconnecting"; attempt: number; delayMs: number } | { kind: "disconnected" };

type ConversationEventSource = Pick<EventSource, "readyState" | "onopen" | "onmessage" | "onerror" | "close">;

export interface ConversationStreamOptions {
  /** 连接状态：重连中 / 恢复 / 不可重连或超限已关闭 */
  onState?: (state: ConversationStreamState) => void;
  /** 确定性测试注入替身（生产用浏览器 EventSource 与 setTimeout） */
  createSource?: (url: string) => ConversationEventSource;
  wait?: (ms: number) => Promise<void>;
}

export function conversationStreamDelay(attempt: number): number {
  return Math.min(STREAM_BASE_DELAY_MS * 2 ** (attempt - 1), STREAM_MAX_DELAY_MS);
}

export function openConversationStream(
  cid: string,
  onEvent: (event: LiveEventLoose) => void,
  options: ConversationStreamOptions = {},
): () => void {
  const url = `/api/conversations/${cid}/stream`;
  const createSource = options.createSource ?? ((u: string) => new EventSource(u));
  const wait = options.wait ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  let closed = false;
  let retries = 0;
  let active: ConversationEventSource | null = null;
  const close = () => {
    closed = true;
    active?.close();
    active = null;
  };
  const connect = () => {
    if (closed) return;
    const source = createSource(url);
    active = source;
    source.onmessage = (message: MessageEvent<string>) => {
      try {
        onEvent(JSON.parse(message.data) as LiveEventLoose);
      } catch {
        /* 坏帧忽略 */
      }
    };
    source.onopen = () => {
      if (closed || active !== source) return;
      retries = 0;
      options.onState?.({ kind: "connected" });
    };
    source.onerror = () => {
      if (closed || active !== source) return;
      // readyState 为 CLOSED(2) 表示服务端/浏览器拒绝重试（401/403/404/204 等），不自动重连
      const retryable = source.readyState !== 2 && retries < STREAM_MAX_RETRIES;
      source.close();
      active = null;
      if (!retryable) {
        closed = true;
        options.onState?.({ kind: "disconnected" });
        return;
      }
      retries += 1;
      const delayMs = conversationStreamDelay(retries);
      options.onState?.({ kind: "reconnecting", attempt: retries, delayMs });
      void wait(delayMs).then(() => {
        if (!closed && active === null) connect();
      });
    };
  };
  connect();
  return close;
}

// ── 批次 2：伙伴 / 技能 / MCP / 记忆 ────────────────────
export interface AgentBindingLoose {
  tools?: string[];
  skills: string[];
  mcps: string[];
}
export interface AgentIdentityLoose {
  description: string;
  emoji: string;
  color: string;
  avatar?: string;
  language: string; // ''=自动跟随 | zh | en
  modelProviderId?: string;
}
export interface AgentLoose {
  id: string;
  name: string;
  createdTs: number;
  identity: AgentIdentityLoose;
  binding: AgentBindingLoose;
  persona?: string;
}
export interface AgentCreatePayload {
  name: string;
  persona: string;
  description?: string;
  emoji?: string;
  color?: string;
  avatar?: string;
  language?: string;
  modelProviderId?: string | null;
  binding?: AgentBindingLoose;
}
export interface SkillLoose {
  id: string;
  name: string;
  description: string;
  whenToUse?: string;
  /** 安装态（2026-10-21 Docker 沙箱化）；粘贴安装缺省视为 ready */
  status?: "ready" | "installing" | "failed";
  version?: string;
  enabled?: boolean;
  imageTag?: string;
  installError?: string;
}

/** 安装进度事件（SSE install-events） */
export interface InstallProgressLoose {
  percent: number;
  phase: string;
  message?: string;
  error?: string;
}
export interface McpLoose {
  id: string;
  name: string;
  url: string;
}
export interface ConversationMetaLoose {
  agentId?: string;
  modelProviderId?: string;
  switches: { ts: number; agentId: string }[];
}

export const api2 = {
  listAgents: () => request<AgentLoose[]>("/api/agents"),
  createAgent: (payload: AgentCreatePayload) =>
    request<AgentLoose>("/api/agents", { method: "POST", body: JSON.stringify(payload) }),
  getAgent: (id: string) => request<AgentLoose & { persona: string }>(`/api/agents/${id}`),
  updateAgentIdentity: (id: string, patch: Partial<AgentIdentityLoose & { name: string }>) =>
    request<{ name: string }>(`/api/agents/${id}/identity`, { method: "PUT", body: JSON.stringify(patch) }),
  updatePersona: (id: string, markdown: string) =>
    request<{ name: string }>(`/api/agents/${id}/persona`, { method: "PUT", body: JSON.stringify({ markdown }) }),
  updateBinding: (id: string, binding: AgentBindingLoose) =>
    request<{ ok: boolean }>(`/api/agents/${id}/binding`, { method: "PUT", body: JSON.stringify({ binding }) }),
  deleteAgent: (id: string) => request<{ ok: boolean }>(`/api/agents/${id}`, { method: "DELETE" }),

  listSkills: () => request<SkillLoose[]>("/api/skills"),
  installSkill: (content: string) =>
    request<SkillLoose>("/api/skills", { method: "POST", body: JSON.stringify({ content }) }),
  installSkillFromUrl: (source: string) =>
    request<{ id: string }>("/api/skills/install", { method: "POST", body: JSON.stringify({ source }) }),
  /** multipart 上传（不能走 JSON request：Content-Type 由浏览器按 FormData 生成） */
  installSkillZip: async (file: File): Promise<{ id: string }> => {
    const form = new FormData();
    form.append("file", file, file.name);
    const res = await fetch("/api/skills/install-zip", { method: "POST", body: form });
    if (!res.ok) {
      let error = `HTTP ${res.status}`;
      try {
        error = ((await res.json()) as { error?: string }).error ?? error;
      } catch {
        /* 保持状态码文案 */
      }
      throw new Error(error);
    }
    return (await res.json()) as { id: string };
  },
  retrySkillInstall: (id: string) => request<{ id: string }>(`/api/skills/${id}/retry`, { method: "POST" }),
  setSkillEnabled: (id: string, enabled: boolean) =>
    request<{ ok: boolean }>(`/api/skills/${id}/enable`, { method: "POST", body: JSON.stringify({ enabled }) }),
  skillFiles: (id: string) => request<{ files: string[] }>(`/api/skills/${id}/files`),
  skillFile: (id: string, path: string) =>
    request<{ content: string }>(`/api/skills/${id}/file?path=${encodeURIComponent(path)}`),
  /** 安装进度 SSE；返回关闭函数。错误时立即 close，防止 EventSource 无限重连泄漏（旧 #205 教训） */
  openSkillInstallEvents: (id: string, onEvent: (event: InstallProgressLoose) => void): (() => void) => {
    const source = new EventSource(`/api/skills/${id}/install-events`);
    let closed = false;
    const close = () => {
      if (!closed) {
        closed = true;
        source.close();
      }
    };
    source.onmessage = (message) => {
      try {
        onEvent(JSON.parse(message.data) as InstallProgressLoose);
      } catch {
        /* 坏帧忽略 */
      }
    };
    source.onerror = close;
    return close;
  },
  skillBody: (id: string) => request<{ body: string }>(`/api/skills/${id}/body`),
  deleteSkill: (id: string) => request<{ ok: boolean }>(`/api/skills/${id}`, { method: "DELETE" }),

  listMcps: () => request<McpLoose[]>("/api/mcps"),
  addMcp: (name: string, url: string) =>
    request<McpLoose>("/api/mcps", { method: "POST", body: JSON.stringify({ name, url }) }),
  deleteMcp: (id: string) => request<{ ok: boolean }>(`/api/mcps/${id}`, { method: "DELETE" }),
  mcpTools: (id: string) => request<{ tools: string[] }>(`/api/mcps/${id}/tools`, { method: "POST" }),

  getMemory: () => request<MemoryOverviewLoose>("/api/memory"),
  listMemoryItems: (query: { kind?: string; status?: string; limit?: number }) => {
    const params = new URLSearchParams();
    if (query.kind) params.set("kind", query.kind);
    if (query.status) params.set("status", query.status);
    params.set("limit", String(query.limit ?? 200));
    return request<{ items: MemoryItemLoose[] }>(`/api/memory/items?${params.toString()}`);
  },
  addMemoryItem: (payload: { kind: string; content: string; importance?: number; topic?: string }) =>
    request<{ item: MemoryItemLoose }>("/api/memory/items", { method: "POST", body: JSON.stringify(payload) }),
  clearMemoryItems: () =>
    request<{ removed: number }>("/api/memory/items", { method: "DELETE", body: JSON.stringify({ confirm: "clear" }) }),
  editMemoryItem: (id: string, patch: { content?: string; importance?: number; topic?: string }) =>
    request<{ item: MemoryItemLoose }>(`/api/memory/items/${id}`, { method: "PUT", body: JSON.stringify(patch) }),
  removeMemoryItem: (id: string) => request<{ ok: boolean }>(`/api/memory/items/${id}`, { method: "DELETE" }),
  confirmMemoryItem: (id: string) => request<{ ok: boolean }>(`/api/memory/items/${id}/confirm`, { method: "POST" }),
  rejectMemoryItem: (id: string) => request<{ ok: boolean }>(`/api/memory/items/${id}/reject`, { method: "POST" }),
  extractMemory: () =>
    request<{ segments: number; added: number; updated: number; deleted: number; skipped?: string }>(
      "/api/memory/extract",
      { method: "POST" },
    ),
  consolidateMemory: () =>
    request<{ reviewed: number; expired: number; demoted: number; merged: number; skipped?: string }>(
      "/api/memory/consolidate",
      { method: "POST" },
    ),
  exportMemoryUrl: () => "/api/memory/export",
  /** 数据导出（2026-09-30）：json = 全量备份（含历史与作废）；md = 按日时间线（人读） */
  exportDataUrl: (format: "json" | "md") => `/api/export/data.${format}`,

  // ── 主题计数与向量召回（2026-09-18） ──────────────────
  listMemoryTopics: () =>
    request<{ topics: MemoryTopicLoose[]; total: number; threshold: number }>("/api/memory/topics"),
  promoteMemoryTopic: (key: string) =>
    request<{ ok: boolean; topic: string }>(`/api/memory/topics/${encodeURIComponent(key)}/promote`, {
      method: "POST",
    }),
  forgetMemoryTopic: (key: string) =>
    request<{ ok: boolean }>(`/api/memory/topics/${encodeURIComponent(key)}`, { method: "DELETE" }),
  restoreMemoryTopic: (key: string) =>
    request<{ ok: boolean }>(`/api/memory/topics/${encodeURIComponent(key)}/restore`, { method: "POST" }),
  patchMemoryConfig: (patch: { interestThreshold?: number | null; embeddingProviderId?: string | null }) =>
    request<{ ok: boolean; config: MemoryConfigLoose }>("/api/memory/config", {
      method: "PATCH",
      body: JSON.stringify(patch),
    }),

  convMeta: (cid: string) => request<ConversationMetaLoose>(`/api/conversations/${cid}/meta`),
  setConversationModel: (cid: string, providerId: string | null) =>
    request<{ ok: boolean }>(`/api/conversations/${cid}/model`, {
      method: "PUT",
      body: JSON.stringify({ providerId }),
    }),
  switchAgent: (cid: string, agentId: string) =>
    request<{ ok: boolean }>(`/api/conversations/${cid}/agent`, { method: "PUT", body: JSON.stringify({ agentId }) }),
  /** 场景标签（2026-10-12 工作台化一期）：scene = null 清除 */
  setConversationScene: (cid: string, scene: string | null) =>
    request<ConversationEntry>(`/api/conversations/${cid}/scene`, { method: "PUT", body: JSON.stringify({ scene }) }),
};

// ── 今天页自定义卡片（2026-10-12 工作台化一期：note 便签 | progress 进度） ──
export interface NotePayloadLoose {
  text: string;
}
export interface ProgressPayloadLoose {
  value: number;
  target: number;
  unit?: string;
}
export interface WidgetLoose {
  id: string;
  kind: "note" | "progress" | "plan" | "metric" | "habit_grid" | "feed" | "checklist";
  title: string;
  payload:
    | NotePayloadLoose
    | ProgressPayloadLoose
    | PlanPayloadLoose
    | MetricPayloadLoose
    | HabitGridPayloadLoose
    | FeedPayloadLoose
    | ChecklistPayloadLoose;
  computed?: MetricComputedLoose | HabitGridComputedLoose;
  ref?: WidgetRefLoose | null;
  sort: number;
  createdTs: number;
}

export const apiW = {
  listWidgets: () => request<WidgetLoose[]>(`/api/widgets?tz=${browserTzOffsetMinutes()}`),
  createWidget: (input: { kind: string; title: string; payload: unknown }) =>
    request<WidgetLoose>("/api/widgets", { method: "POST", body: JSON.stringify(input) }),
  updateWidget: (id: string, patch: { title?: string; payload?: unknown }) =>
    request<WidgetLoose>(`/api/widgets/${encodeURIComponent(id)}`, { method: "PUT", body: JSON.stringify(patch) }),
  deleteWidget: (id: string) =>
    request<{ ok: boolean }>(`/api/widgets/${encodeURIComponent(id)}`, { method: "DELETE" }),
};

// ── 批次 3：定时任务 / 通知 ──────────────────────────────
export interface TaskTriggerLoose {
  kind: "once" | "daily" | "weekly" | "monthly" | "yearly" | "interval" | "cron";
  at?: number;
  time?: string;
  days?: number[];
  day?: number;
  month?: number;
  expr?: string;
  every?: number; // interval：每 N 个单位
  unit?: "minute" | "hour" | "day" | "week" | "month" | "year";
  startTs?: number;
  endTs?: number; // 结束日当天末尾（含当天）
}
export interface TaskLoose {
  id: string;
  title: string;
  instruction: string;
  trigger: TaskTriggerLoose;
  enabled: boolean;
  agentId?: string;
  /** 通知渠道（2026-09-27）：inapp 站内（默认）| wechat 站内记录+微信机器人推送 */
  notifyChannel?: NotifyChannel;
  /** 内置任务标记（2026-09-29）：daily-brief | daily-report | weekly-review——UI 带「内置」徽标 */
  builtin?: string;
  /** 内置任务指令已被用户改过（2026-09-30 任务编辑）：启动同步跳过；「恢复默认文案」可清除 */
  customized?: boolean;
  lastRunTs?: number;
  /** 最近一次运行结果（2026-09-30 失败反馈）：failed 时任务行带「上次失败」徽标，detail 为错误原因 */
  lastRun?: { ts: number; status: string; detail?: string } | null;
}
// ── 记忆三层（对齐 DeepTutor：L1 工作区镜像 / L2 模块事实 / L3 跨模块知识） ──
export interface MemoryOverviewLoose {
  counts: Record<string, number>;
  meta: { runs: number; lastExtractTs?: number; consolidatedTs?: number; scheduledTs?: number };
  config?: MemoryConfigLoose;
}
export interface MemoryConfigLoose {
  interestThreshold: number;
  embeddingProviderId: string | null;
}
/** 未晋升主题（主题计数，2026-09-18）：hits 达 threshold 自动变兴趣记忆 */
export interface MemoryTopicLoose {
  id: string;
  topic: string;
  aliases: string[];
  hits: number;
  lastSeenTs: number;
}
export interface MemoryItemLoose {
  id: string;
  kind: string;
  status: string;
  origin: string;
  topic: string;
  content: string;
  importance: number;
  sourceRef?: string;
  validFrom: number;
  invalidAt?: number;
  supersededBy?: string;
  expiresAt?: number;
  slotKey?: string;
  stateStatus?: string;
  useCount: number;
}
export interface TaskRunLoose {
  ts: number;
  status: "ran" | "skipped" | "failed";
  detail?: string;
}
export interface NotificationLoose {
  seq: number;
  ts: number;
  kind: string;
  taskId?: string;
  text: string;
  readTs?: number;
}

// ── 定时简报任务（2026-12-09）：列表 / 开关 / 手动跑一次 ──
/** 一条定时简报任务（与服务端 JobRecord 同形，camelCase） */
export interface JobLoose {
  jobId: string;
  uid: string;
  title: string;
  enabled: boolean;
  routineId: string | null;
  promptTemplate: string;
  toolAllowlist: string[];
  outputDir: string;
  requireReview: boolean;
  /** 网关侧轻量 cron（5 段）；为 null 表示未配置到点调度 */
  cron?: string | null;
  /** 下次到点时刻（毫秒）；仅启用且配置了 cron 的任务有值 */
  nextRunAt?: number | null;
  createdTs: number;
  updatedTs: number;
}
/** 一条任务运行记录（job_runs 视图） */
export interface JobRunLoose {
  runId: string;
  jobId: string;
  runDate: string;
  startedTs: number;
  finishedTs: number | null;
  status: string;
  errorCode: string | null;
  outputPath: string | null;
  model: string | null;
  toolCalls: number;
  tokens: number;
}

export const apiJ = {
  listJobs: () => request<JobLoose[]>("/api/jobs"),
  setEnabled: (id: string, enabled: boolean) =>
    request<JobLoose>(`/api/jobs/${encodeURIComponent(id)}/enable`, {
      method: "POST",
      body: JSON.stringify({ enabled }),
    }),
  /** 手动跑一次（后端串行执行，返回收尾后的 run 记录；同日已在跑时 409 RUN_CONFLICT） */
  runJob: (id: string) => request<JobRunLoose>(`/api/jobs/${encodeURIComponent(id)}/run`, { method: "POST" }),
  /** 运行记录（job_runs 视图，按时间升序） */
  jobRuns: (id: string) => request<JobRunLoose[]>(`/api/jobs/${encodeURIComponent(id)}/runs`),
};

export const api3 = {
  listTasks: () => request<TaskLoose[]>("/api/tasks"),
  createTask: (input: {
    title: string;
    instruction: string;
    trigger: TaskTriggerLoose;
    tzOffsetMinutes?: number;
    agentId?: string;
    notifyChannel?: NotifyChannel;
  }) =>
    request<TaskLoose>("/api/tasks", {
      method: "POST",
      body: JSON.stringify({ tzOffsetMinutes: browserTzOffsetMinutes(), ...input }),
    }),
  updateTask: (
    id: string,
    patch: Partial<Pick<TaskLoose, "enabled" | "instruction" | "title" | "notifyChannel">> & {
      trigger?: TaskTriggerLoose;
      resetInstruction?: boolean;
    },
  ) => request<TaskLoose>(`/api/tasks/${id}`, { method: "PUT", body: JSON.stringify(patch) }),
  deleteTask: (id: string) => request<{ ok: boolean }>(`/api/tasks/${id}`, { method: "DELETE" }),
  /** 内置三件套模板投影（评审 #13 单源）：与服务端 BUILTIN_TASK_DEFS 同源，提醒页模板按钮取此文案 */
  taskTemplates: () =>
    request<{ builtin: string; title: string; instruction: string; trigger: TaskTriggerLoose; label: string }[]>(
      "/api/tasks/templates",
    ),
  /** 可选自动化配方（2026-12-26 P2）：与内置三件套隔离 */
  taskRecipes: () =>
    request<
      {
        id: string;
        title: string;
        description: string;
        instruction: string;
        trigger: TaskTriggerLoose;
        label: string;
      }[]
    >("/api/tasks/recipes"),
  runTask: (id: string) => request<{ ok: boolean }>(`/api/tasks/${id}/run`, { method: "POST" }),
  taskRuns: (id: string) => request<TaskRunLoose[]>(`/api/tasks/${id}/runs`),

  listNotifications: (unreadOnly = false) =>
    request<NotificationLoose[]>(`/api/notifications${unreadOnly ? "?unread=1" : ""}`),
  markAllRead: () =>
    request<{ ok: boolean }>("/api/notifications/read", { method: "POST", body: JSON.stringify({ all: true }) }),
  markRead: (seq: number) =>
    request<{ ok: boolean }>("/api/notifications/read", { method: "POST", body: JSON.stringify({ seq }) }),
};

// ── 批次 4：盘面 / 成长 ──────────────────────────────────
export interface CategoryStatLoose {
  category: string;
  lastTs: number;
  count: number;
}
export interface CategoryValueStatsLoose {
  avg: number;
  min: number;
  max: number;
  latest: number;
  latestTime: number;
}
export interface CategoryPeriodLoose {
  period: "today" | "week" | "month" | "year";
  category: string;
  /** S4/S5：服务端（RTC 权威）today，前端不再本地取日期 */
  today?: string;
  count: number;
  total: number;
  daily: { date: string; count: number; total: number; avg?: number | null }[];
  flows: TodayFlowView[];
  /** 上一同长周期截至同进度对照（消除未完周期假暴跌） */
  lastPeriod: { count: number; total: number; avg?: number | null };
  streakDays?: number;
  unit?: string;
  mixedUnits?: boolean;
  metricMode?: "cumulative" | "gauge" | "count";
  stats?: CategoryValueStatsLoose | null;
}
export interface UnitGroupCategoryLoose {
  category: string;
  count: number;
  total: number;
  avg: number | null;
  latest: number | null;
  lastPeriodTotal: number;
  lastPeriodAvg: number | null;
  sharePct: number;
}
export interface UnitGroupSummaryLoose {
  unit: string;
  metricMode: "cumulative" | "gauge";
  count: number;
  total: number;
  avg: number | null;
  lastPeriodTotal: number;
  categories: UnitGroupCategoryLoose[];
}
export interface PanelsOverviewLoose {
  period: "today" | "week" | "month" | "year";
  /** S4/S5：服务端（RTC 权威）today，前端不再本地取日期 */
  today?: string;
  count: number;
  activeCategories: number;
  streakDays: number;
  daily: { date: string; count: number }[];
  flows: TodayFlowView[];
  lastPeriod: { count: number };
  unitGroups: UnitGroupSummaryLoose[];
}
export interface HabitWeekCellLoose {
  weekStart: string;
  doneDays: number;
  target: number | null;
  met: boolean;
}
export interface HabitHistoryRowLoose {
  planId: string;
  title: string;
  scope: "day" | "week" | "month" | "year";
  timesPerPeriod: number;
  currentStreak: number;
  bestStreak: number;
  streakUnit?: "day" | "week";
  weeks: HabitWeekCellLoose[];
}
export interface ProgressLoose {
  streakDays: number;
  checkinStreakDays?: number;
  completion: { done: number; total: number; rate: number };
  weekOverWeek: { category: string; thisWeek: number; lastWeek: number; deltaPct: number | null }[];
  trend14: { date: string; count: number; checkins?: number }[];
  bestStreak: number;
  weeklyDone8w: { weekStart: string; done: number }[];
  activePriorWeeks?: number;
  habitHistory?: HabitHistoryRowLoose[];
  hourBuckets: { morning: number; afternoon: number; evening: number; night: number };
  topCategory: { category: string; count: number } | null;
  voidedFlows: number;
  insights: string[];
}

export const api4 = {
  panels: () => request<{ categories: CategoryStatLoose[]; archived: string[] }>("/api/panels"),
  overview: (period: string) =>
    request<PanelsOverviewLoose>(
      `/api/panels/overview?period=${encodeURIComponent(period)}&tz=${browserTzOffsetMinutes()}`,
    ),
  categoryPanel: (name: string, period: string) =>
    request<CategoryPeriodLoose>(
      `/api/panels/category/${encodeURIComponent(name)}?period=${encodeURIComponent(period)}&tz=${browserTzOffsetMinutes()}`,
    ),
  progress: () => request<ProgressLoose>(`/api/panels/progress?tz=${browserTzOffsetMinutes()}`),
  mergeCategory: (from: string, to: string) =>
    request<{ moved: number }>("/api/panels/merge", { method: "POST", body: JSON.stringify({ from, to }) }),
  archiveCategory: (name: string) =>
    request<{ archived: string[] }>("/api/panels/archive", { method: "POST", body: JSON.stringify({ name }) }),
  unarchiveCategory: (name: string) =>
    request<{ archived: string[] }>("/api/panels/unarchive", { method: "POST", body: JSON.stringify({ name }) }),
};

// ── 企业微信自建应用（微信插件）唯一微信双向通道（2026-12-25 Phase 1） ──
export interface WecomConfigView {
  configured: boolean;
  enabled: boolean;
  corpId?: string;
  agentId?: number;
  allowUser?: string;
  hasSecret: boolean;
  hasToken: boolean;
  hasAesKey: boolean;
  callbackPath: string;
  lastInboundTs?: number;
  lastPushTs?: number;
  lastPushErr?: string;
}

export interface WecomSaveInput {
  corpId: string;
  agentId: number;
  secret?: string;
  token?: string;
  encodingAesKey?: string;
  allowUser: string;
  enabled?: boolean;
}

export const apiWecom = {
  getConfig: () => request<WecomConfigView>("/api/wecom/config"),
  saveConfig: (input: WecomSaveInput) =>
    request<WecomConfigView>("/api/wecom/config", { method: "PUT", body: JSON.stringify(input) }),
  deleteConfig: () => request<{ ok: boolean }>("/api/wecom/config", { method: "DELETE" }),
  testSend: () => request<{ ok: boolean }>("/api/wecom/test", { method: "POST" }),
  bindAgentState: () => request<{ agentId: string | null }>("/api/wecom/agent"),
  bindAgent: (agentId: string | null) =>
    request<{ ok: boolean }>("/api/wecom/agent", { method: "PUT", body: JSON.stringify({ agentId }) }),
};

// ── P1: 驾驶舱扩展 & 个人洞察 ──────────────────────────────────
export type AnalyticsRangeLoose = "week" | "month" | "30d" | "90d" | "year";

export interface CockpitBriefLoose {
  seq: number;
  ts: number;
  title: string;
  text: string;
  read: boolean;
}
export interface CockpitNextTaskLoose {
  id: string;
  title: string;
  dueTs: number;
}
export interface CockpitHabitStripLoose {
  planId: string;
  title: string;
  scope: "day" | "week" | "month" | "year";
  timesPerPeriod: number;
  currentStreak: number;
  bestStreak: number;
  streakUnit: "day" | "week";
  days: { date: string; done: boolean; count: number; target: number | null; scheduled: boolean }[];
}
export interface CockpitExtrasLoose {
  brief: CockpitBriefLoose | null;
  nextTask: CockpitNextTaskLoose | null;
  inbox: {
    pendingMemories: { id: string; kind: string; content: string; createdTs: number }[];
    yesterdayMissed: {
      planId: string;
      title: string;
      date: string;
      scope: string;
      timesPerPeriod?: number;
      doneCount?: number;
    }[];
    candidateTopics: { key: string; topic: string; hits: number; lastSeenTs: number }[];
  };
  habitStrips: CockpitHabitStripLoose[];
  onThisDay: {
    daysAgo: 7 | 30 | 90 | 365;
    date: string;
    label: string;
    flows: { category: string; note?: string; value?: number; unit?: string }[];
    checkins: string[];
    memoryNote?: string;
  }[];
}

export interface AnalyticsSignalPointLoose {
  date: string;
  value: number;
  count: number;
  ma7: number | null;
  isOutlier: boolean;
  topNote?: string;
}
export interface AnalyticsCategoryLoose {
  category: string;
  metricMode: "cumulative" | "gauge" | "count";
  unit?: string;
  mixedUnits: boolean;
  count: number;
  total: number;
  avg: number | null;
  min: number | null;
  max: number | null;
  latest: number | null;
  lastPeriodTotal: number;
  lastPeriodAvg: number | null;
  lastPeriodCount: number;
  deltaPct: number | null;
  paceCurve: { label: string; current: number | null; previous: number; ideal: number }[] | null;
  signalSeries: AnalyticsSignalPointLoose[];
}
export interface AnalyticsViewLoose {
  range: AnalyticsRangeLoose;
  rangeLabel: string;
  paceLabel: string;
  overview: {
    activeDays: number;
    totalCheckins: number;
    totalFlows: number;
    streakDays: number;
    bestStreak: number;
    checkinStreakDays: number;
    paceCheckinsDeltaPct: number | null;
    paceFlowsDeltaPct: number | null;
    calendar90d: { date: string; flows: number; checkins: number; total: number }[];
    truncated?: boolean;
    insights: string[];
  };
  execution: {
    completion: { done: number; total: number; rate: number };
    planStats: {
      planId: string;
      title: string;
      scope: string;
      timesPerPeriod?: number;
      doneDays: number;
      targetDays: number | null;
      rate: number | null;
      currentStreak: number;
      bestStreak: number;
      streakUnit: "day" | "week";
    }[];
    habitMatrix: HabitHistoryRowLoose[];
    weeklyCheckins12w: { weekStart: string; done: number; flows: number }[];
    weekdayRhythm: { weekday: number; label: string; flows: number; checkins: number; total: number }[];
  };
  metrics: {
    unitPanels: UnitGroupSummaryLoose[];
    categories: AnalyticsCategoryLoose[];
  };
  rhythm: {
    punchcard: { weekday: number; slot: number; count: number; flows: number; checkins: number }[];
    hourBuckets: { morning: number; afternoon: number; evening: number; night: number };
    keystoneLifts: {
      planId: string;
      title: string;
      withDays: number;
      withoutDays: number;
      withAvgOthers: number;
      withoutAvgOthers: number;
      liftAbs: number;
      liftPct: number | null;
    }[];
    loadCurve: { bucket: "1–2" | "3–4" | "5–6" | "7+"; days: number; avgCheckins: number; nextDayActiveRate: number }[];
  };
}

export const apiCockpit = {
  get: () => request<CockpitExtrasLoose>(`/api/cockpit?tz=${browserTzOffsetMinutes()}`),
};

export const apiAnalytics = {
  get: (range: AnalyticsRangeLoose) =>
    request<AnalyticsViewLoose>(`/api/analytics?range=${encodeURIComponent(range)}&tz=${browserTzOffsetMinutes()}`),
};

// ── P2: 活卡片扩展 & 生活志 ──────────────────────────────────
export interface MetricPayloadLoose {
  category: string;
  period: "today" | "week" | "month" | "year";
  mode?: "sum" | "avg" | "latest" | "count";
  target?: number;
  unit?: string;
}
export interface HabitGridPayloadLoose {
  planIds?: string[];
  days?: number;
}
export interface FeedItemLoose {
  title: string;
  summary?: string;
  url?: string;
  tag?: string;
  ts?: number;
}
export interface FeedPayloadLoose {
  items: FeedItemLoose[];
  updatedTs?: number;
}
export interface ChecklistItemLoose {
  id: string;
  text: string;
  done: boolean;
}
export interface ChecklistPayloadLoose {
  items: ChecklistItemLoose[];
}
export interface MetricComputedLoose {
  kind: "metric";
  current: number | null;
  previous: number | null;
  count: number;
  mode: "sum" | "avg" | "latest" | "count";
  unit?: string;
  target?: number;
  paceForecast: number | null;
  sparkline: { date: string; value: number }[];
}
export interface HabitGridComputedLoose {
  kind: "habit_grid";
  days: number;
  rows: {
    planId: string;
    title: string;
    scope: string;
    timesPerPeriod: number;
    currentStreak: number;
    streakUnit: "day" | "week";
    doneToday: boolean;
    days: { date: string; done: boolean; count: number; scheduled: boolean }[];
  }[];
}
export interface JournalIndexLoose {
  activeDates: { date: string; flows: number; checkins: number; messages: number; photos: number }[];
  weeks: string[];
  months: string[];
}
export interface DayCapsuleLoose {
  date: string;
  flows: { seq: number; time: number; category: string; note?: string; value?: number; unit?: string }[];
  checkins: { seq: number; planId: string; title: string; at: number }[];
  highlights: { cid: string; convTitle: string; role: string; ts: number; snippet: string }[];
  photos: { cid: string; ref: string; mediaType: string; url: string; ts: number }[];
  memories: { id: string; kind: string; content: string; validFrom: number }[];
  notifications: { seq: number; ts: number; kind: string; text: string }[];
}
export interface PeriodEditionLoose {
  kind: "week" | "month";
  key: string;
  periodLabel: string;
  startDate: string;
  endDate: string;
  summary: {
    activeDays: number;
    totalDays: number;
    flows: number;
    checkins: number;
    memoriesAdded: number;
    photos: number;
  };
  topCategories: { category: string; count: number; total: number | null; unit?: string }[];
  habitSummary: { planId: string; title: string; doneDays: number; scope: string }[];
  notableMoments: { date: string; kind: "milestone" | "brief" | "memory"; text: string }[];
  newMemories: { id: string; kind: string; content: string; validFrom: number }[];
  photoRefs: { cid: string; ref: string; mediaType: string; url: string; ts: number }[];
}
export interface ArtifactsViewLoose {
  artifacts: { skillId: string; ref: string; name: string; mediaType: string; size: number; cid: string; ts: number }[];
  planGuides: { planId: string; title: string; scope: string; details: string; ts: number }[];
}

export interface JournalEntryLoose {
  id: string;
  date: string;
  kind: "note" | "highlight" | "milestone";
  title: string;
  content: string;
  payload?: Record<string, unknown>;
  createdTs: number;
  updatedTs: number;
}
export interface JournalEntriesPageLoose {
  items: JournalEntryLoose[];
  total: number;
  limit: number;
  offset: number;
}

export const apiJournal = {
  index: () => request<JournalIndexLoose>(`/api/journal/index?tz=${browserTzOffsetMinutes()}`),
  day: (date: string) =>
    request<DayCapsuleLoose>(`/api/journal/day?date=${encodeURIComponent(date)}&tz=${browserTzOffsetMinutes()}`),
  edition: (kind: "week" | "month", key: string) =>
    request<PeriodEditionLoose>(
      `/api/journal/edition?kind=${encodeURIComponent(kind)}&key=${encodeURIComponent(key)}&tz=${browserTzOffsetMinutes()}`,
    ),
  artifacts: () => request<ArtifactsViewLoose>("/api/artifacts"),
  entries: (input: { date?: string; kind?: string; limit?: number; offset?: number }) => {
    const params = new URLSearchParams({ tz: String(browserTzOffsetMinutes()) });
    if (input.date) params.set("date", input.date);
    if (input.kind) params.set("kind", input.kind);
    if (input.limit !== undefined) params.set("limit", String(input.limit));
    if (input.offset !== undefined) params.set("offset", String(input.offset));
    return request<JournalEntriesPageLoose>(`/api/journal/entries?${params.toString()}`);
  },
  createEntry: (input: { date: string; kind?: JournalEntryLoose["kind"]; title?: string; content: string }) =>
    request<{ entry: JournalEntryLoose }>("/api/journal/entries", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  updateEntry: (
    id: string,
    input: { date?: string; kind?: JournalEntryLoose["kind"]; title?: string; content?: string },
  ) =>
    request<{ entry: JournalEntryLoose }>(`/api/journal/entries/${encodeURIComponent(id)}`, {
      method: "PUT",
      body: JSON.stringify(input),
    }),
  deleteEntry: (id: string) =>
    request<{ ok: boolean }>(`/api/journal/entries/${encodeURIComponent(id)}`, { method: "DELETE" }),
};

// ── P3: 7 天实验 & 跨四域全局搜索 ──────────────────────────────────
export interface MetricSnapshotLoose {
  days: number;
  activeDays: number;
  value: number;
  count: number;
  unit?: string;
}
export interface ExperimentViewLoose {
  id: string;
  title: string;
  hypothesis: string;
  metricType: "checkins" | "habit" | "category";
  metricRef: string;
  startDate: string;
  endDate: string;
  baseline: MetricSnapshotLoose;
  current: MetricSnapshotLoose;
  status: "active" | "concluded" | "abandoned";
  conclusion?: string;
  createdTs: number;
  concludedTs?: number;
  elapsedDays: number;
  totalDays: number;
  deltaAbs: number;
  deltaPct: number | null;
}
export interface GlobalSearchResultLoose {
  query: string;
  memories: { id: string; kind: string; content: string; date: string; route: string }[];
  ledger: { seq: number; kind: "event" | "plan"; title: string; snippet: string; date: string; route: string }[];
  /** 缝 A 回填（#246/#249）：生活志条目命中 */
  journal?: { id: string; title: string; content: string; date: string; route: string }[];
  conversations: { cid: string; title: string; snippet: string; date: string; route: string }[];
  notifications: { seq: number; snippet: string; date: string; route: string }[];
}

export const apiExperiments = {
  list: () => request<ExperimentViewLoose[]>(`/api/experiments?tz=${browserTzOffsetMinutes()}`),
  create: (input: {
    title: string;
    hypothesis?: string;
    metricType: string;
    metricRef?: string;
    durationDays?: number;
  }) =>
    request<ExperimentViewLoose>(`/api/experiments?tz=${browserTzOffsetMinutes()}`, {
      method: "POST",
      body: JSON.stringify(input),
    }),
  conclude: (id: string, input: { status: "concluded" | "abandoned"; conclusion?: string }) =>
    request<{ ok: boolean }>(`/api/experiments/${encodeURIComponent(id)}/conclude`, {
      method: "POST",
      body: JSON.stringify(input),
    }),
  remove: (id: string) => request<{ ok: boolean }>(`/api/experiments/${encodeURIComponent(id)}`, { method: "DELETE" }),
};

export const apiSearch = {
  query: (q: string) =>
    request<GlobalSearchResultLoose>(`/api/search?q=${encodeURIComponent(q)}&tz=${browserTzOffsetMinutes()}`),
};

// ── 微信桥（2026-09-27）：iLink 扫码绑定 ──────────────────
export interface WechatBindState {
  bound: boolean;
  state: "active" | "expired";
  ilinkBotId?: string;
  /** 上次用户消息时刻（ms；2026-10-06 健康度）——缺省 = 绑定后从未对话，主动推送不可用 */
  lastMsgTs?: number;
}

/** 通道无关的通道状态（2026-12-06 IM 抽象：微信 + QQ 共用一种形状） */
export interface ImChannelStatus {
  channel: string;
  label: string;
  configured: boolean;
  bound: boolean;
  state?: "active" | "expired" | "blocked";
  detail?: string;
  lastMsgTs?: number;
}

export const apiIm = {
  /** 申请登录二维码（content = 要编码成二维码图形的 URL——真机实证它本身不是图片，前端用 QR 组件渲染） */
  bindQRCode: () => request<{ qrcode: string; content: string }>("/api/wechat/bind/qrcode", { method: "POST" }),
  /** 扫码状态长轮询（~35s 一轮；confirmed 即完成绑定） */
  bindStatus: (qrcode: string) =>
    request<{ status: "wait" | "scaned" | "confirmed" | "expired" }>(
      `/api/wechat/bind/status?qrcode=${encodeURIComponent(qrcode)}`,
    ),
  bindState: () => request<WechatBindState>("/api/wechat/bind"),
  unbind: () => request<{ ok: boolean }>("/api/wechat/bind", { method: "DELETE" }),
  /** 「微信对话」会话当前绑定的伙伴（2026-09-28 增补）：null = 默认助手 */
  bindAgentState: () => request<{ agentId: string | null }>("/api/wechat/bind/agent"),
  /** 切换伙伴（null = 默认助手）；web 与微信同一会话，同步生效 */
  bindAgent: (agentId: string | null) =>
    request<{ ok: boolean }>("/api/wechat/bind/agent", { method: "PUT", body: JSON.stringify({ agentId }) }),
  // ── 通道无关面（2026-12-06）：列表 / 绑定码 / 解绑 / QQ 部署凭证 ──
  channels: () => request<{ channels: ImChannelStatus[] }>("/api/im/channels"),
  qqConfig: () => request<{ configured: boolean; appId?: string; updatedTs?: number }>("/api/im/qq/config"),
  qqConfigure: (appId: string, appSecret: string) =>
    request<{ configured: boolean; appId?: string }>("/api/im/qq/config", {
      method: "PUT",
      body: JSON.stringify({ appId, appSecret }),
    }),
  /** 生成 6 位一次性绑定码：用户在 QQ 里把它发给机器人即完成绑定 */
  qqBindCode: () => request<{ code: string; expiresTs: number }>("/api/im/qq/bind-code", { method: "POST" }),
  unbindChannel: (channel: string) => request<{ ok: boolean }>(`/api/im/${channel}/bind`, { method: "DELETE" }),
  // ── 海外通道（2026-12-06）：Telegram / Discord / WhatsApp 共用同一组端点 ──
  imConfig: (channel: string) =>
    request<{ configured: boolean; public: Record<string, string>; updatedTs?: number }>(`/api/im/${channel}/config`),
  imConfigure: (channel: string, config: Record<string, string>) =>
    request<{ ok: boolean }>(`/api/im/${channel}/config`, { method: "PUT", body: JSON.stringify(config) }),
  imBindCode: (channel: string) =>
    request<{ code: string; expiresTs: number }>(`/api/im/${channel}/bind-code`, { method: "POST" }),
};

// ── Git 同步（2026-12-08）：数据仓库本地提交 + 多远端推送 / 拉取 ──
export type SyncPlatform = "github" | "gitlab" | "huggingface";
export type SyncRepoType = "" | "model" | "dataset" | "space";

/** 单个远端的视图（Token 永不回传，只给末四位 tokenLast4） */
export interface SyncRemoteView {
  id: string;
  name: string;
  url: string;
  branch: string;
  authUser: string;
  tokenLast4: string;
  enabled: boolean;
  platform: SyncPlatform;
  /** 只有 huggingface 有值，其它平台是空字符串 */
  repoType: SyncRepoType;
  /** null = 从未跑过；true/false = 最近一次结果 */
  lastOk: boolean | null;
  lastTs: number | null;
  lastError: string | null;
  /** null = 远端未返回领先/落后计数 */
  ahead: number | null;
  behind: number | null;
  hasUnpushed: boolean;
}

export interface SyncOverview {
  enabled: boolean;
  repoDir: string;
  branch: string;
  dirty: boolean;
  /** 最近一次成功推送或拉取的时间；一个成功的都没有时为 null（不再回 0） */
  lastSyncTs: number | null;
  authorName: string;
  authorEmail: string;
  remotes: SyncRemoteView[];
}

/** 推送 / 测试失败的归类（后端已翻成中文 error，前端只按 reason 选文案） */
export type SyncPushReason = "rejected" | "auth" | "notfound" | "write" | "network" | "other";

export interface SyncRemoteResult {
  ok: boolean;
  error?: string;
  reason?: SyncPushReason;
}

export type SyncCommitReason = "commit-failed" | "git-missing";

export interface SyncCommitResult {
  ok: boolean;
  noChanges?: boolean;
  sha?: string;
  files?: string[];
  reason?: SyncCommitReason;
  error?: string;
}

/** apply 成功后回传的导入条数；失败时只有 ok:false 与 error */
export interface SyncApplyResult {
  ok: boolean;
  error?: string;
  imported?: {
    conversations: number;
    tasks: number;
    taskRuns: number;
    memoryItems: number;
    topics: number;
  };
}

export const apiSync = {
  syncOverview: () => request<SyncOverview>("/api/sync/overview"),
  saveSyncSettings: (input: {
    repoDir: string;
    branch: string;
    authorName: string;
    authorEmail: string;
    enabled: boolean;
  }) =>
    request<{
      enabled?: boolean;
      repoDir?: string;
      branch?: string;
      authorName?: string;
      authorEmail?: string;
      updatedTs?: number;
    }>("/api/sync/settings", { method: "PUT", body: JSON.stringify(input) }),
  listSyncRemotes: () => request<{ remotes: SyncRemoteView[] }>("/api/sync/remotes"),
  saveSyncRemote: (input: {
    id?: string;
    name: string;
    url: string;
    branch?: string;
    authUser?: string;
    token?: string;
    enabled: boolean;
    platform: SyncPlatform;
    repoType?: SyncRepoType;
  }) => request<{ id?: string; ok?: boolean }>("/api/sync/remotes", { method: "POST", body: JSON.stringify(input) }),
  deleteSyncRemote: (id: string) =>
    request<{ ok: boolean }>(`/api/sync/remotes/${encodeURIComponent(id)}`, { method: "DELETE" }),
  testSyncRemote: (id: string) =>
    request<SyncRemoteResult>(`/api/sync/remotes/${encodeURIComponent(id)}/test`, { method: "POST" }),
  syncCommit: () => request<SyncCommitResult>("/api/sync/commit", { method: "POST" }),
  syncPush: (id: string, input: { force?: boolean; confirm?: boolean }) =>
    request<SyncRemoteResult>(`/api/sync/remotes/${encodeURIComponent(id)}/push`, {
      method: "POST",
      body: JSON.stringify(input),
    }),
  syncPull: (input: { remoteId?: string; confirm?: boolean }) =>
    request<SyncRemoteResult>("/api/sync/pull", { method: "POST", body: JSON.stringify(input) }),
  syncApply: () =>
    request<SyncApplyResult>("/api/sync/apply", { method: "POST", body: JSON.stringify({ confirm: true }) }),
};
