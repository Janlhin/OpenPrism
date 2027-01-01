import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, type PlanViewV2 } from "../api";
import { catColor } from "../catcolor";
import { daysUntil } from "../days";
import { normalizeGatewayPlan, seamErrorText, seamFetch } from "./PlanRow";

/**
 * 项目总览（工作台化二期）：把「清单」当成项目看。
 * 数据只读两张现成的表——plan_containers（清单）+ plans 投影（计划），不新建任何实体；
 * 卡片上的进度、档期、状态全部由属下计划现场推导，不落库、不进账本。
 * 提醒（RTC 内核）与 IM 通道完全不在这页的链路上。
 */

type CardState = "empty" | "todo" | "doing" | "late" | "done";

interface Card {
  id: string;
  name: string;
  color: string;
  plans: PlanViewV2[];
  total: number;
  done: number;
  rate: number;
  from: string | null;
  to: string | null;
  left: number | null;
  state: CardState;
}

const STATE_TEXT: Record<CardState, string> = {
  empty: "空清单",
  todo: "未开始",
  doing: "进行中",
  late: "已超期",
  done: "已完成",
};

const STATE_TONE: Record<CardState, string> = {
  empty: "text-ink3",
  todo: "text-ink3",
  doing: "text-accent",
  late: "text-warm",
  done: "text-accent",
};

/** 排序：先看急的（超期 > 进行中 > 未开始 > 空 > 完成），同状态按名字 */
const STATE_ORDER: Record<CardState, number> = { late: 0, doing: 1, todo: 2, empty: 3, done: 4 };

/** 完成判断：投影面看四态，账本面退回 done 标记 */
const isDone = (plan: PlanViewV2): boolean => (plan.status !== undefined ? plan.status === "done" : plan.done === true);

/** 截止日：投影面字段优先，旧面退回 due */
const dueOf = (plan: PlanViewV2): string | undefined => plan.dueDate ?? plan.due;

/** 开始日：没有 start 就退到计划日（scheduled） */
const startOf = (plan: PlanViewV2): string | undefined => plan.startDate ?? plan.scheduledDate;

const isOverdue = (plan: PlanViewV2, today: string): boolean => {
  if (isDone(plan)) return false;
  const due = dueOf(plan);
  return due !== undefined && due < today;
};

function buildCard(id: string, name: string, source: PlanViewV2[], today: string): Card {
  const plans = source.filter((p) => p.dropped !== true);
  const total = plans.length;
  const done = plans.filter(isDone).length;
  const marks = plans
    .flatMap((p) => [startOf(p), dueOf(p)])
    .filter((d): d is string => typeof d === "string" && d !== "");
  const from = marks.length > 0 ? marks.reduce((a, b) => (a < b ? a : b)) : null;
  const to = marks.length > 0 ? marks.reduce((a, b) => (a > b ? a : b)) : null;

  let state: CardState = "todo";
  if (total === 0) state = "empty";
  else if (done === total) state = "done";
  else if (plans.some((p) => isOverdue(p, today))) state = "late";
  else if (plans.some((p) => p.status === "in_progress" || p.status === "testing" || p.state === "doing"))
    state = "doing";

  return {
    id,
    name,
    color: catColor(name),
    plans,
    total,
    done,
    rate: total > 0 ? Math.round((done / total) * 100) : 0,
    from,
    to,
    left: to !== null ? daysUntil(to, today) : null,
    state,
  };
}

const shortDate = (date: string): string => date.slice(5);

export function Projects() {
  const [plans, setPlans] = useState<PlanViewV2[] | null>(null);
  const [containers, setContainers] = useState<{ containerId: string; name: string }[] | null>(null);
  // S4/S5 客户端零换算：today 只来自服务端（缝 A /api/today 的 date，RTC 权威给出）
  const [today, setToday] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [degraded, setDegraded] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [openId, setOpenId] = useState<string | null>(null);
  // 按 planId 记录归属切换序号与串行队列：只发最新一次，丢弃过期响应
  const moveSeqRef = useRef(new Map<string, number>());
  const moveChainRef = useRef(new Map<string, Promise<void>>());

  const reload = useCallback(async () => {
    try {
      // 服务端 today 是日差/逾期判断的锚点；顺带在 /api/plans 不可用时复用其计划投影
      const todayView = await api.today();
      setToday(todayView.date);
      const [plansRaw, lists] = await Promise.all([
        // 优先读计划清单端点；网关尚未实现 GET /api/plans 时退回 /api/today 的计划投影
        seamFetch<unknown[]>("/api/plans").catch(async (e: unknown) => {
          const err = e as Error & { code?: string };
          if (err.code !== "NOT_FOUND") throw e;
          setDegraded(`网关尚未开放 GET /api/plans，已用 /api/today 的计划投影只读展示（${seamErrorText(e)}）`);
          return todayView.plans ?? [];
        }),
        api.listContainers(),
      ]);
      setPlans(plansRaw.map((p) => normalizeGatewayPlan(p, todayView.date)));
      setContainers(lists.map((c) => ({ containerId: c.containerId, name: c.name })));
      setError(null);
    } catch (e) {
      setError(seamErrorText(e));
    }
  }, []);

  useEffect(() => {
    void reload();
  }, [reload]);

  const { cards, ungrouped, stats } = useMemo(() => {
    const all = (plans ?? []).filter((p) => p.dropped !== true);
    const buckets = new Map<string, PlanViewV2[]>();
    for (const c of containers ?? []) buckets.set(c.containerId, []);
    const loose: PlanViewV2[] = [];
    for (const plan of all) {
      const bucket = plan.containerId !== undefined ? buckets.get(plan.containerId) : undefined;
      if (bucket !== undefined) bucket.push(plan);
      else loose.push(plan);
    }
    const built = (containers ?? [])
      .map((c) => buildCard(c.containerId, c.name, buckets.get(c.containerId) ?? [], today))
      .sort((a, b) => STATE_ORDER[a.state] - STATE_ORDER[b.state] || a.name.localeCompare(b.name));
    const done = all.filter(isDone).length;
    return {
      cards: built,
      ungrouped: loose,
      stats: {
        projects: built.length,
        plans: all.length,
        done,
        rate: all.length > 0 ? Math.round((done / all.length) * 100) : 0,
        overdue: all.filter((p) => isOverdue(p, today)).length,
        weekDue: all.filter((p) => {
          if (isDone(p)) return false;
          const due = dueOf(p);
          if (due === undefined) return false;
          const d = daysUntil(due, today);
          return d >= 0 && d <= 7;
        }).length,
      },
    };
  }, [plans, containers, today]);

  const createList = async () => {
    const value = name.trim();
    if (value === "" || busy) return;
    setBusy(true);
    try {
      await api.createContainer(value);
      setName("");
      await reload();
    } catch (e) {
      setError(seamErrorText(e));
    } finally {
      setBusy(false);
    }
  };

  const movePlan = async (planId: string, containerId: string) => {
    const seq = (moveSeqRef.current.get(planId) ?? 0) + 1;
    moveSeqRef.current.set(planId, seq);
    const prev = moveChainRef.current.get(planId) ?? Promise.resolve();
    const run = prev.then(async () => {
      if (moveSeqRef.current.get(planId) !== seq) return;
      try {
        await api.setPlanContainer(planId, containerId === "" ? null : containerId);
        if (moveSeqRef.current.get(planId) !== seq) return;
        await reload();
      } catch (e) {
        if (moveSeqRef.current.get(planId) !== seq) return;
        await reload(); // 失败后从服务端恢复 select 的真实归属
        setError(seamErrorText(e));
      }
    });
    moveChainRef.current.set(planId, run);
    await run;
  };

  if (plans === null || containers === null) {
    return (
      <div className="mx-auto max-w-2xl px-4 py-6">
        <p className="text-sm text-ink3">{error ?? "加载中…"}</p>
      </div>
    );
  }

  const planRow = (plan: PlanViewV2) => {
    const due = dueOf(plan);
    const left = due !== undefined ? daysUntil(due, today) : null;
    const done = isDone(plan);
    return (
      <div key={plan.planId} className="flex items-center gap-2 py-1.5">
        <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${done ? "bg-accent" : "bg-ink3/40"}`} />
        <span className={`min-w-0 flex-1 truncate text-[13px] ${done ? "text-ink3 line-through" : "text-ink"}`}>
          {plan.title}
        </span>
        <span className={`num shrink-0 text-[11px] ${left !== null && left < 0 && !done ? "text-warm" : "text-ink3"}`}>
          {left === null ? "未排期" : left < 0 ? `逾期 ${-left} 天` : left === 0 ? "今天" : `${left} 天后`}
        </span>
        <select
          value={plan.containerId ?? ""}
          onChange={(e) => void movePlan(plan.planId, e.target.value)}
          title="移到别的清单"
          className="max-w-[7rem] shrink-0 rounded-md border border-line bg-surface px-1 py-0.5 text-[11px] text-ink2 outline-none focus:border-accent"
        >
          <option value="">未分组</option>
          {containers.map((c) => (
            <option key={c.containerId} value={c.containerId}>
              {c.name}
            </option>
          ))}
        </select>
      </div>
    );
  };

  return (
    <div className="mx-auto max-w-2xl px-4 py-6">
      <header className="mb-5">
        <div className="text-xs text-ink3">项目总览 · 进度由计划自己长出来，不用手填</div>
        <h1 className="text-2xl font-semibold tracking-tight text-ink">项目</h1>
      </header>

      {/* 统计：四个数，都从计划现算 */}
      <div className="mb-5 grid grid-cols-2 gap-3 md:grid-cols-4">
        <div className="rounded-xl border border-line bg-surface px-4 py-3">
          <div className="text-xs text-ink2">项目</div>
          <div className="num mt-1 text-xl font-semibold text-ink">{stats.projects}</div>
        </div>
        <div className="rounded-xl border border-line bg-surface px-4 py-3">
          <div className="text-xs text-ink2">计划完成</div>
          <div className="num mt-1 text-xl font-semibold text-ink">
            {stats.done}
            <span className="text-sm font-normal text-ink3"> / {stats.plans}</span>
          </div>
        </div>
        <div className="rounded-xl border border-line bg-surface px-4 py-3">
          <div className="text-xs text-ink2">逾期</div>
          <div className={`num mt-1 text-xl font-semibold ${stats.overdue > 0 ? "text-warm" : "text-ink"}`}>
            {stats.overdue}
          </div>
        </div>
        <div className="rounded-xl border border-line bg-surface px-4 py-3">
          <div className="text-xs text-ink2">本周到期</div>
          <div className="num mt-1 text-xl font-semibold text-ink">{stats.weekDue}</div>
        </div>
      </div>

      {degraded !== null && (
        <div className="mb-4 rounded-lg border border-line bg-surface2 px-3 py-2 text-xs text-ink2">{degraded}</div>
      )}
      {error !== null && (
        <div className="mb-4 rounded-lg border border-warm bg-surface px-3 py-2 text-sm text-warm">{error}</div>
      )}

      {/* 新建清单：一个清单就是一个项目 */}
      <div className="mb-4 flex gap-2">
        <input
          value={name}
          onChange={(e) => setName(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") void createList();
          }}
          maxLength={32}
          placeholder="新建清单：项目名，回车就建"
          className="min-w-0 flex-1 rounded-lg border border-line bg-surface px-3 py-2 text-sm text-ink outline-none transition placeholder:text-ink3 focus:border-accent"
        />
        <button
          type="button"
          disabled={busy || name.trim() === ""}
          onClick={() => void createList()}
          className="rounded-lg bg-accent2 px-3.5 py-2 text-sm font-semibold text-white transition hover:opacity-90 disabled:opacity-40"
        >
          添加
        </button>
      </div>

      {cards.length === 0 && (
        <div className="rounded-xl border border-dashed border-line bg-surface px-4 py-8 text-center">
          <p className="text-sm text-ink2">还没有清单</p>
          <p className="mt-1 text-xs text-ink3">建一个清单，把计划按项目归堆，这里就会长出卡片</p>
        </div>
      )}

      {/* 项目卡片：一列为主，宽屏两列 */}
      <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
        {cards.map((card) => (
          <div key={card.id} className="rounded-xl border border-line bg-surface">
            <button
              type="button"
              onClick={() => setOpenId(openId === card.id ? null : card.id)}
              className="w-full p-4 text-left"
            >
              <div className="mb-1 flex items-center gap-2">
                <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: card.color }} />
                <span className="min-w-0 flex-1 truncate text-[15px] font-medium text-ink">{card.name}</span>
                <span className={`shrink-0 text-[11px] ${STATE_TONE[card.state]}`}>{STATE_TEXT[card.state]}</span>
              </div>
              <div className="mb-2 text-[11px] text-ink3">
                {card.from !== null && card.to !== null
                  ? card.from === card.to
                    ? shortDate(card.from)
                    : `${shortDate(card.from)} → ${shortDate(card.to)}`
                  : "未排期"}
                {card.state === "empty"
                  ? ""
                  : card.left === null
                    ? ""
                    : card.left >= 0
                      ? ` · 还剩 ${card.left} 天`
                      : ` · 超 ${-card.left} 天`}
              </div>
              <div className="h-1.5 overflow-hidden rounded-full bg-surface2">
                <div
                  className="h-full rounded-full transition-all"
                  style={{ width: `${card.rate}%`, background: card.color }}
                />
              </div>
              <div className="mt-1.5 flex items-center justify-between text-[11px] text-ink3">
                <span>
                  {card.done}/{card.total} 条完成
                </span>
                <span className="num">{card.rate}%</span>
              </div>
            </button>
            {openId === card.id && (
              <div className="border-t border-line px-4 pb-2 pt-1">
                {card.plans.length === 0 ? (
                  <p className="py-2 text-xs text-ink3">这个清单还没有计划</p>
                ) : (
                  card.plans.map(planRow)
                )}
              </div>
            )}
          </div>
        ))}
      </div>

      {/* 未分组：还没归到任何项目的计划 */}
      {ungrouped.length > 0 && (
        <div className="mt-5">
          <div className="mb-2 flex items-center gap-3">
            <span className="text-[13px] font-semibold text-ink2">未分组</span>
            <span className="h-px flex-1 bg-line" />
            <span className="num text-[11px] text-ink3">{ungrouped.length}</span>
          </div>
          <div className="rounded-xl border border-line bg-surface px-4 py-2">
            <p className="pb-1 text-[11px] text-ink3">这些计划还没归到清单，右边下拉选一个就归过去</p>
            {ungrouped.map(planRow)}
          </div>
        </div>
      )}
    </div>
  );
}
