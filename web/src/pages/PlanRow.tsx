import { useEffect, useRef, useState } from "react";
import { api, type PlanStatusLoose, type PlanViewV2, type TodayView } from "../api";
import { daysUntil } from "../days";
import { CheckSolidIcon } from "../icons";

// ── 缝 A 统一错误与网关投影归一化（供业务页共用，不另建文件） ──────────

/** 网关错误统一为 {error, code}：展示"错误文案（CODE）"，无 code 时退回状态码 */
export function seamErrorText(e: unknown): string {
  const err = e as Error & { code?: string; status?: number };
  const message = err instanceof Error && err.message !== "" ? err.message : String(e);
  const code = err.code ?? (err.status === 404 ? "NOT_FOUND" : undefined);
  return code !== undefined && !message.includes(code) ? `${message}（${code}）` : message;
}

/** 本地 fetch：仅用于 api.ts 未封装的缝 A 端点；错误按 {error, code} 归一 */
export async function seamFetch<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    ...init,
    headers: { "Content-Type": "application/json", ...(init?.headers ?? {}) },
  });
  let body: unknown = null;
  try {
    body = await res.json();
  } catch {
    /* 非 JSON 响应按状态码兜底 */
  }
  if (!res.ok) {
    const obj = (body ?? {}) as { error?: string; code?: string };
    const error = obj.error ?? `HTTP ${res.status}`;
    const code = obj.code ?? (res.status === 404 ? "NOT_FOUND" : undefined);
    throw Object.assign(new Error(error), { status: res.status, code });
  }
  return body as T;
}

const asStr = (v: unknown): string | undefined => (typeof v === "string" && v !== "" ? v : undefined);

/** 网关 due 可能是 YYYY-MM-DD 或带时分的时间串；日期判断只取日期部分 */
const splitDate = (v: unknown): { date?: string; time?: string } => {
  const s = asStr(v);
  if (s === undefined) return {};
  const m = /^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}:\d{2}))?/.exec(s);
  return m !== null ? { date: m[1], time: m[2] } : { date: s };
};

/** 网关允许 status=dropped；api.ts 的 PlanStatusLoose 暂未列入，本地按网关契约收口 */
const DROPPED_STATUS = "dropped" as PlanStatusLoose;

/** 网关 /api/today 的 plans（db.list_plans 投影）→ 前端 PlanViewV2；null 字段收口为缺省 */
export function normalizeGatewayPlan(raw: unknown, date: string): PlanViewV2 {
  const p = (raw ?? {}) as Record<string, unknown>;
  const meta = p.meta !== null && typeof p.meta === "object" ? (p.meta as Record<string, unknown>) : {};
  const rawStatus = asStr(p.status);
  const dropped = Boolean(p.dropped ?? meta.dropped ?? rawStatus === DROPPED_STATUS);
  const status = rawStatus as PlanStatusLoose | undefined;
  const done = Boolean(p.done ?? status === "done");
  const duePart = splitDate(p.due ?? p.dueDate ?? meta.due);
  const due = duePart.date;
  const dueTime = asStr(p.dueTime) ?? duePart.time;
  const containerId = asStr(p.containerId);
  const details = asStr(p.details);
  const state: PlanViewV2["state"] =
    done || status === "done"
      ? "done"
      : due !== undefined && due < date
        ? "overdue"
        : due !== undefined && due === date
          ? "dueToday"
          : status === "in_progress" || status === "testing"
            ? "doing"
            : due !== undefined && due > date
              ? "upcoming"
              : "todo";
  return {
    planId: asStr(p.planId) ?? "",
    title: asStr(p.title) ?? "",
    scope: asStr(p.scope) ?? "day",
    done,
    status: status ?? "todo",
    state,
    ...(due !== undefined ? { due, dueDate: due } : {}),
    ...(dueTime !== undefined ? { dueTime } : {}),
    ...(asStr(p.startDate) !== undefined ? { startDate: asStr(p.startDate) } : {}),
    ...(containerId !== undefined ? { containerId } : {}),
    ...(asStr(meta.containerName) !== undefined ? { containerName: asStr(meta.containerName) } : {}),
    ...(details !== undefined ? { details, hasDetails: true } : {}),
    ...(typeof p.checkinTs === "number" ? { checkinTs: p.checkinTs } : {}),
    ...(dropped ? { dropped: true, dropReason: asStr(p.dropReason) ?? asStr(meta.dropReason) } : {}),
    ...(typeof meta.timesPerPeriod === "number" ? { timesPerPeriod: meta.timesPerPeriod } : {}),
  };
}

/** 读取网关 /api/today 并把计划投影归一为前端视图 */
export async function readGatewayToday(): Promise<Omit<TodayView, "plans"> & { plans: PlanViewV2[] }> {
  const raw = await api.today();
  return { ...raw, plans: (raw.plans ?? []).map((p) => normalizeGatewayPlan(p, raw.date)) };
}

/** 距今天还有几天：负数=过期，0=今天，正数=未来（S4/S5：单源走 days.ts 纯日历算术，due/today 均为服务端日期） */
export function daysTo(due: string, today: string): number {
  return daysUntil(due, today);
}

/** 带截止日/计划日的，是"时间"这一类；没有时间只有次数的，是"打卡"这一类。两者不进同一组。 */
export const isTimed = (plan: PlanViewV2): boolean =>
  plan.due !== undefined || plan.dueDate !== undefined || plan.scheduledDate !== undefined;

/** 习惯节奏词：属于"多久一次"，跟截止日不是一回事 */
export const SCOPE_LABEL: Record<string, string> = { day: "每天", week: "每周", month: "每月", year: "每年" };

export const toneClass = (tone: "error" | "accent" | "") =>
  tone === "error" ? "text-warm" : tone === "accent" ? "text-accent" : "text-ink3";

/** 时间那一类的副标题：只有"什么时候" */
export function dueLabel(plan: PlanViewV2, viewDate: string): { text: string; tone: "error" | "accent" | "" } {
  const due = plan.due ?? plan.dueDate;
  if (due === undefined) return { text: "", tone: "" };
  const d = daysTo(due, viewDate);
  if (d < 0) return { text: `逾期 ${-d} 天`, tone: "error" };
  if (d === 0) return { text: "今天截止", tone: "accent" };
  if (d === 1) return { text: "明天", tone: "accent" };
  return { text: due.slice(5), tone: "" };
}

/** 次数用圆点表示：几个点就是这一期几次，点满就是这一期完成 */
function Dots({ done, total }: { done: number; total: number }) {
  if (total > 8) return null;
  return (
    <span className="flex items-center gap-1">
      {Array.from({ length: total }, (_, i) => (
        <span key={i} className={`h-2 w-2 rounded-full ${i < done ? "bg-accent" : "bg-line"}`} />
      ))}
    </span>
  );
}

const localYmd = (ts: number): string => {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};

const field =
  "min-w-0 rounded-lg border border-line bg-surface px-2.5 py-1.5 text-sm text-ink outline-none focus:border-accent";

// ── 任务模型 v2 第 6 片 · 投影面分支 ─────────────────────────────────────
// 账本折叠面（plansSource=ledger）走下面的旧 PlanRow，一行不动；投影面走 ProjectionPlanRow。
// 投影行带 status 字段（四态 + 放弃），旧折叠行没有该字段——以此判别分支，不靠额外标记。

const STATUS_OPTIONS: { value: PlanStatusLoose; label: string }[] = [
  { value: "todo", label: "待办" },
  { value: "in_progress", label: "进行中" },
  { value: "testing", label: "测试中" },
  { value: "done", label: "完成" },
];

/** 一对日期+时分：日期必填；时分填了但日期为空时置灰不可用（体验层兜底，后端再校验一次） */
function TimePair({
  label,
  date,
  time,
  onDate,
  onTime,
}: {
  label: string;
  date: string;
  time: string;
  onDate: (v: string) => void;
  onTime: (v: string) => void;
}) {
  return (
    <label className="flex items-center gap-1.5 text-xs text-ink2">
      <span className="w-8 shrink-0">{label}</span>
      <input
        className={field}
        type="date"
        value={date}
        onChange={(e) => {
          onDate(e.target.value);
          // 日期清空时分一并清掉，避免留下"没日期的裸时间"
          if (e.target.value === "") onTime("");
        }}
        aria-label={`${label}日期`}
      />
      <input
        className={field}
        type="time"
        value={time}
        disabled={date === ""}
        onChange={(e) => onTime(e.target.value)}
        aria-label={`${label}时分`}
      />
    </label>
  );
}

/** 投影面副标题：截止优先，其次计划日、等待日；逾期用暖色标 */
function projTimeLabel(plan: PlanViewV2, viewDate: string): { text: string; tone: "error" | "accent" | "" } {
  const due = plan.dueDate ?? plan.due;
  if (due !== undefined) {
    const d = daysTo(due, viewDate);
    const time = plan.dueTime !== undefined ? ` ${plan.dueTime}` : "";
    if (d < 0) return { text: `逾期 ${-d} 天${time}`, tone: "error" };
    if (d === 0) return { text: `今天截止${time}`, tone: "accent" };
    if (d === 1) return { text: `明天${time}`, tone: "accent" };
    return { text: `${due.slice(5)}${time}`, tone: "" };
  }
  if (plan.scheduledDate !== undefined) {
    return {
      text: `计划 ${plan.scheduledDate.slice(5)}${plan.scheduledTime ? ` ${plan.scheduledTime}` : ""}`,
      tone: "",
    };
  }
  if (plan.waitDate !== undefined) {
    return { text: `等待 ${plan.waitDate.slice(5)}${plan.waitTime ? ` ${plan.waitTime}` : ""}`, tone: "" };
  }
  return { text: "", tone: "" };
}

/** 时间面板六项草稿统一由 plan 派生：打开面板或收到新 plan 时按此重置，不再停留在挂载快照 */
const timeDraftOf = (plan: PlanViewV2) => ({
  schedDate: plan.scheduledDate ?? "",
  schedTime: plan.scheduledTime ?? "",
  waitDate: plan.waitDate ?? "",
  waitTime: plan.waitTime ?? "",
  dueDate: plan.dueDate ?? plan.due ?? "",
  dueTime: plan.dueTime ?? "",
});

type TimeDraft = ReturnType<typeof timeDraftOf>;

const sameTimeDraft = (a: TimeDraft, b: TimeDraft) =>
  a.schedDate === b.schedDate &&
  a.schedTime === b.schedTime &&
  a.waitDate === b.waitDate &&
  a.waitTime === b.waitTime &&
  a.dueDate === b.dueDate &&
  a.dueTime === b.dueTime;

function ProjectionPlanRow({
  plan,
  viewDate,
  onChanged,
}: {
  plan: PlanViewV2;
  viewDate: string;
  onChanged: () => void | Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const [timeEditing, setTimeEditing] = useState(false);
  const [draft, setDraft] = useState<TimeDraft>(() => timeDraftOf(plan));
  const baseline = useRef<TimeDraft>(timeDraftOf(plan));
  const [staleTimes, setStaleTimes] = useState(false);

  // plan 时间字段变化：未开面板直接对齐最新值；编辑中只标记外部变更，不擅改用户正在填的草稿
  useEffect(() => {
    const latest = timeDraftOf(plan);
    if (!timeEditing) {
      baseline.current = latest;
      setDraft(latest);
      setStaleTimes(false);
    } else if (!sameTimeDraft(latest, baseline.current)) {
      setStaleTimes(true);
    }
  }, [plan, timeEditing]);

  const setDraftField = (key: keyof TimeDraft, value: string) => setDraft((d) => ({ ...d, [key]: value }));

  const resetDraft = () => {
    const latest = timeDraftOf(plan);
    baseline.current = latest;
    setDraft(latest);
    setStaleTimes(false);
  };

  const resetDraftAndOpen = () => {
    resetDraft();
    setTimeEditing(true);
  };

  const terminal = plan.status === "done" || plan.dropped === true;
  const time = projTimeLabel(plan, viewDate);

  const switchStatus = async (status: PlanStatusLoose) => {
    if (busy || terminal) return;
    setBusy(true);
    try {
      // 网关 PUT /api/plans/:id/status 的 status 为必填；done/dropped 由网关经缝 B 转 RTC
      await api.setPlanStatus(plan.planId, { status });
      await onChanged();
    } catch (e) {
      window.alert(seamErrorText(e));
    } finally {
      setBusy(false);
    }
  };

  const drop = async () => {
    if (busy || terminal) return;
    const reason = window.prompt("放弃这件事的原因（必填）");
    if (reason === null) return;
    if (reason.trim() === "") {
      window.alert("放弃要写明原因");
      return;
    }
    setBusy(true);
    try {
      await api.setPlanStatus(plan.planId, { status: DROPPED_STATUS, dropped: true, dropReason: reason.trim() });
      await onChanged();
    } catch (e) {
      window.alert(seamErrorText(e));
    } finally {
      setBusy(false);
    }
  };

  const saveTimes = async () => {
    if (busy) return;
    if (staleTimes) {
      window.alert("计划时间已被其他端更新，请先刷新草稿再保存");
      return;
    }
    setBusy(true);
    try {
      // 网关 /api/plans/:id/times 仅接受白名单字段：计划日→start、截止日→end；
      // 网关把时间字段原样交缝 B，前端不换算日期。只提交相对基准变动的那一组，不整组覆写另一端的时间。
      const patch: Record<string, string> = {};
      const startChanged =
        draft.schedDate !== baseline.current.schedDate || draft.schedTime !== baseline.current.schedTime;
      const endChanged = draft.dueDate !== baseline.current.dueDate || draft.dueTime !== baseline.current.dueTime;
      if (startChanged && draft.schedDate !== "")
        patch.start = draft.schedTime !== "" ? `${draft.schedDate}T${draft.schedTime}` : draft.schedDate;
      if (endChanged && draft.dueDate !== "")
        patch.end = draft.dueTime !== "" ? `${draft.dueDate}T${draft.dueTime}` : draft.dueDate;
      if (Object.keys(patch).length === 0) {
        window.alert("至少填写计划日或截止日");
        return;
      }
      await api.updatePlanTimes(plan.planId, patch);
      setTimeEditing(false);
      await onChanged();
    } catch (e) {
      window.alert(seamErrorText(e));
    } finally {
      setBusy(false);
    }
  };

  const action = "shrink-0 rounded px-1.5 py-0.5 text-[10px] transition";

  return (
    <div className={`nt-row ${terminal ? "opacity-90" : "hover:bg-surface2/60"}`}>
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          <div className={`truncate text-[15px] ${terminal ? "text-ink3 line-through" : "text-ink"}`}>{plan.title}</div>
          {/* hard 前置未完成：仍留在列表，标一句等前置（不进「现在做」） */}
          {plan.blocked === true && plan.blockedReason !== undefined && (
            <span className="shrink-0 text-xs text-warm">{plan.blockedReason}</span>
          )}
        </div>
        <div className="mt-0.5 flex items-center gap-2 text-[13px]">
          {time.text !== "" && <span className={`num ${toneClass(time.tone)}`}>{time.text}</span>}
          {plan.containerName !== undefined && (
            <span className="shrink-0 rounded bg-surface2 px-1.5 py-0.5 text-xs text-ink2">{plan.containerName}</span>
          )}
          {plan.dropped === true && plan.dropReason !== undefined && (
            <span className="text-ink3">已放弃：{plan.dropReason}</span>
          )}
        </div>
        <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
          {STATUS_OPTIONS.map((o) => (
            <button
              key={o.value}
              className={`${action} ${plan.status === o.value ? "bg-accent3 text-accent" : "text-ink3 hover:bg-surface2 hover:text-accent"}`}
              disabled={busy || terminal}
              onClick={() => void switchStatus(o.value)}
            >
              {o.label}
            </button>
          ))}
          {plan.dropped !== true && (
            <button
              className={`${action} text-ink3 hover:bg-surface2 hover:text-warm`}
              disabled={busy || terminal}
              onClick={() => void drop()}
            >
              放弃
            </button>
          )}
          <button
            className={`${action} text-ink3 hover:bg-surface2 hover:text-ink`}
            disabled={busy}
            onClick={timeEditing ? () => setTimeEditing(false) : resetDraftAndOpen}
          >
            时间
          </button>
        </div>
        {timeEditing && (
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <TimePair
              label="计划"
              date={draft.schedDate}
              time={draft.schedTime}
              onDate={(v) => setDraftField("schedDate", v)}
              onTime={(v) => setDraftField("schedTime", v)}
            />
            <TimePair
              label="等待"
              date={draft.waitDate}
              time={draft.waitTime}
              onDate={(v) => setDraftField("waitDate", v)}
              onTime={(v) => setDraftField("waitTime", v)}
            />
            <TimePair
              label="截止"
              date={draft.dueDate}
              time={draft.dueTime}
              onDate={(v) => setDraftField("dueDate", v)}
              onTime={(v) => setDraftField("dueTime", v)}
            />
            <button
              className="rounded bg-accent2 px-2.5 py-1.5 text-xs font-semibold text-white transition hover:opacity-90 disabled:opacity-50"
              disabled={busy}
              onClick={() => void saveTimes()}
            >
              保存时间
            </button>
            <button className="text-xs text-ink3 transition hover:text-ink" onClick={() => setTimeEditing(false)}>
              取消
            </button>
            {staleTimes && (
              <p className="w-full text-[11px] text-warm">
                计划时间已被其他端更新，当前草稿已过时；请
                <button className="underline" onClick={resetDraft}>
                  刷新为最新值
                </button>
                后再保存。
              </p>
            )}
            <p className="w-full text-[11px] text-ink3">网关仅同步计划日与截止日；等待日暂不落库。</p>
          </div>
        )}
      </div>
    </div>
  );
}

/**
 * 唯一的计划行：勾在左；第一行只有标题，第二行只承载一种信息（时间或次数），
 * 行内操作（补卡/详情/编辑/跳过）压成第二行右侧的小字，不跟勾和时间抢位置。
 */
export function PlanRow({
  plan,
  viewDate,
  onChanged,
  onChecked,
}: {
  plan: PlanViewV2;
  viewDate: string;
  onChanged: () => void | Promise<void>;
  /** 打完卡回调：把刚落的这一条交给页面弹"撤销"（不然误点只能重新去找） */
  onChecked?: (title: string, seq: number | undefined) => void;
}) {
  const state = plan.state ?? (plan.done ? "done" : "todo");
  const undoable = plan.done && (plan.doneSeqs ?? []).length > 0;
  const [editing, setEditing] = useState(false);
  const [titleDraft, setTitleDraft] = useState(plan.title);
  const [dueDraft, setDueDraft] = useState(plan.due ?? "");
  const [detailsDraft, setDetailsDraft] = useState(plan.details ?? "");
  const [showDetails, setShowDetails] = useState(false);
  const [backfilling, setBackfilling] = useState(false);
  const [backfillDate, setBackfillDate] = useState("");
  const [busy, setBusy] = useState(false);
  // 打卡即显：先乐观翻转，等新数据落地再解锁——慢网下双击不会误发撤销/重复打卡
  const [toggling, setToggling] = useState(false);
  const [optimisticDone, setOptimisticDone] = useState<boolean | null>(null);
  const done = optimisticDone ?? plan.done;
  const canBackfill = plan.scope !== "deadline" && !done;
  const habit = plan.timesPerPeriod !== undefined;
  const due = dueLabel(plan, viewDate);

  // 投影面（带四态 status）走新行；账本折叠面无此字段，走下面旧渲染，保持原样
  if (plan.status !== undefined) {
    return <ProjectionPlanRow plan={plan} viewDate={viewDate} onChanged={onChanged} />;
  }

  const skip = async () => {
    if (!window.confirm(`跳过「${plan.title}」？= 作废这条计划（留痕可审计）。`)) return;
    try {
      if (plan.seq !== undefined) await api.voidRecord(plan.seq);
      else await api.setPlanStatus(plan.planId, { status: DROPPED_STATUS, dropped: true, dropReason: "跳过" });
    } catch (e) {
      window.alert(seamErrorText(e));
    }
    void onChanged();
  };

  const save = async () => {
    if (titleDraft.trim() === "") {
      window.alert("标题不能为空");
      return;
    }
    setBusy(true);
    try {
      // due 只对 deadline 型生效（周期/习惯计划没有截止日概念）——非 deadline 不带该键
      const detailsChanged = detailsDraft.trim() !== (plan.details ?? "");
      await api.updatePlan(plan.planId, {
        title: titleDraft.trim(),
        ...(plan.scope === "deadline" && dueDraft !== "" ? { due: dueDraft } : {}),
        ...(detailsChanged ? { details: detailsDraft.trim() } : {}),
      });
      setEditing(false);
    } catch (e) {
      window.alert(seamErrorText(e));
    } finally {
      setBusy(false);
    }
    void onChanged();
  };

  const backfill = async () => {
    if (backfillDate === "") {
      window.alert("先选补卡日期");
      return;
    }
    setBusy(true);
    try {
      await api.checkin(plan.planId, true, backfillDate);
      setBackfilling(false);
      setBackfillDate("");
    } catch (e) {
      window.alert(seamErrorText(e));
    } finally {
      setBusy(false);
    }
    void onChanged();
  };

  if (editing) {
    return (
      <div className="px-4 py-3">
        <div className="flex flex-wrap items-center gap-2">
          <input
            className={`${field} min-w-40 flex-1`}
            value={titleDraft}
            onChange={(e) => setTitleDraft(e.target.value)}
            placeholder="标题"
          />
          {plan.scope === "deadline" && (
            <input
              className={field}
              type="date"
              value={dueDraft}
              onChange={(e) => setDueDraft(e.target.value)}
              title="修改截止日"
              aria-label="截止日"
            />
          )}
          <button
            className="rounded bg-accent2 px-3 py-1.5 text-xs font-semibold text-white transition hover:opacity-90 disabled:opacity-50"
            disabled={busy}
            onClick={() => void save()}
          >
            保存
          </button>
          <button
            className="text-xs text-ink3 transition hover:text-ink"
            onClick={() => {
              setEditing(false);
              setTitleDraft(plan.title);
              setDueDraft(plan.due ?? "");
              setDetailsDraft(plan.details ?? "");
            }}
          >
            取消
          </button>
        </div>
        <textarea
          className={`${field} mt-2 w-full resize-y text-[13px] leading-relaxed`}
          rows={4}
          maxLength={8000}
          value={detailsDraft}
          onChange={(e) => setDetailsDraft(e.target.value)}
          placeholder="执行内容（可选，≤8000 字）：组数×次数 / 动作要点 / 步骤——AI 会按它指导执行。清空保存 = 删除"
          aria-label="执行内容"
        />
      </div>
    );
  }
  if (backfilling) {
    return (
      <div className="flex flex-wrap items-center gap-2 px-4 py-3">
        <span className="text-sm text-ink2">补卡（{plan.title}）：</span>
        <input
          className={field}
          type="date"
          value={backfillDate}
          max={viewDate}
          onChange={(e) => setBackfillDate(e.target.value)}
        />
        <button
          className="rounded bg-accent2 px-3 py-1.5 text-xs font-semibold text-white transition hover:opacity-90 disabled:opacity-50"
          disabled={busy}
          onClick={() => void backfill()}
        >
          记为当天已做
        </button>
        <button className="text-xs text-ink3 transition hover:text-ink" onClick={() => setBackfilling(false)}>
          取消
        </button>
      </div>
    );
  }

  const action = "shrink-0 rounded px-1.5 py-0.5 text-[10px] transition";
  return (
    <>
      <div
        className={`nt-row transition ${undoable || !done ? "cursor-pointer hover:bg-surface2/60" : "opacity-90"}`}
        onClick={async () => {
          if (toggling || (plan.done && !undoable)) return; // 请求在途的二击 = 在旧数据上误发撤销，直接忽略
          setToggling(true);
          try {
            if (plan.done) {
              setOptimisticDone(false);
              for (const seq of plan.doneSeqs!) await api.voidRecord(seq);
            } else if (habit && plan.scope !== "day" && plan.checkinTs !== undefined) {
              // 按天计数的习惯今天已计入：第二击 = 撤销今天的卡（不新增一天）
              const seqs = (plan.checkins ?? []).filter((c) => localYmd(c.at) === viewDate).map((c) => c.seq);
              if (
                seqs.length === 0 ||
                !window.confirm(
                  `今天这一卡已经算进 ${plan.periodCount ?? 0}/${plan.timesPerPeriod} 了。撤销今天的打卡吗？`,
                )
              )
                return;
              for (const seq of seqs) await api.voidRecord(seq);
            } else {
              setOptimisticDone(true);
              const res = await api.checkin(plan.planId, true);
              onChecked?.(plan.title, res.seq);
            }
            await onChanged();
          } catch (e) {
            window.alert(seamErrorText(e));
            await onChanged(); // 撤销是逐条作废的循环，可能部分成功——失败也重拉一次对齐真相
          } finally {
            setOptimisticDone(null);
            setToggling(false);
          }
        }}
        title={
          done ? (undoable ? "点击撤销打卡（作废该打卡记录，历史留痕）" : "已完成") : "点击打卡（逾期项 = 现在补做）"
        }
      >
        {/* 圆勾是键盘入口：点击冒泡到整行，打卡 / 撤销只有一处逻辑 */}
        <button
          type="button"
          role="checkbox"
          aria-checked={done}
          aria-label={plan.title}
          disabled={plan.done && !undoable}
          className={`nt-check shrink-0 ${done ? "is-done" : ""}`}
        >
          {done && <CheckSolidIcon className="h-3.5 w-3.5" />}
        </button>
        <div className="min-w-0 flex-1">
          <div className={`truncate text-[15px] ${done ? "text-ink3 line-through" : "text-ink"}`}>{plan.title}</div>
          {/* 第二行：左边只放"什么时候"或"做了几次"，右边才是行内操作 */}
          <div className="mt-0.5 flex items-center gap-2 text-[13px]">
            {due.text !== "" && (
              <span className={`num ${toneClass(due.tone)} ${done ? "line-through opacity-70" : ""}`}>{due.text}</span>
            )}
            {habit && (
              <>
                <Dots done={plan.periodCount ?? 0} total={plan.timesPerPeriod ?? 0} />
                <span className="num text-ink3">
                  {plan.periodCount ?? 0}/{plan.timesPerPeriod}
                </span>
                {SCOPE_LABEL[plan.scope] !== undefined && <span className="text-ink3">{SCOPE_LABEL[plan.scope]}</span>}
              </>
            )}
            {done && <span className="text-ink3">已完成</span>}
            <span className="ml-auto flex items-center gap-1.5">
              {canBackfill && (
                <button
                  className={`${action} text-ink3 hover:bg-surface2 hover:text-accent`}
                  title="之前做了忘了打：选过去的日期补卡"
                  onClick={(e) => {
                    e.stopPropagation();
                    setBackfilling(true);
                  }}
                >
                  补卡
                </button>
              )}
              {plan.hasDetails && (
                <button
                  className={`${action} ${showDetails ? "text-accent" : "text-ink3 hover:bg-surface2 hover:text-accent"}`}
                  title="展开执行内容（组数×次数 / 要点）"
                  onClick={(e) => {
                    e.stopPropagation();
                    setShowDetails((v) => !v);
                  }}
                >
                  {showDetails ? "收起" : "详情"}
                </button>
              )}
              <button
                className={`${action} text-ink3 hover:bg-surface2 hover:text-ink`}
                title="编辑标题/截止日/执行内容（planId 不变，历史打卡保留）"
                onClick={(e) => {
                  e.stopPropagation();
                  setDetailsDraft(plan.details ?? ""); // 进编辑态重置草稿，别用挂载时的旧快照覆盖
                  setEditing(true);
                }}
              >
                编辑
              </button>
              {(state === "overdue" || (state === "upcoming" && plan.scope === "deadline")) && (
                <button
                  className={`${action} text-ink3 hover:bg-surface2 hover:text-warm`}
                  title="这事不做了：作废该计划（留痕可审计）"
                  onClick={(e) => {
                    e.stopPropagation();
                    void skip();
                  }}
                >
                  跳过
                </button>
              )}
            </span>
          </div>
        </div>
      </div>
      {showDetails && plan.details !== undefined && (
        <div className="whitespace-pre-wrap border-t border-line px-4 py-3 text-[13px] leading-relaxed text-ink2">
          {plan.details}
        </div>
      )}
    </>
  );
}
