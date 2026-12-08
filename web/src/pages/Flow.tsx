import { useCallback, useEffect, useState } from "react";
import { api, type TodayPlanView, type TodayView } from "../api";
import { CheckSolidIcon } from "../icons";

/** 一个组：标题 + 成员；NextTodo 的「逾期 / 今天 / 本周 / 以后」四段。 */
interface Band {
  key: string;
  title: string;
  tone?: "error" | "warn";
  items: TodayPlanView[];
}

/** 距今天还有几天：负数=过期，0=今天，正数=未来 */
function daysTo(due: string, today: string): number {
  const a = Date.parse(`${due}T00:00:00`);
  const b = Date.parse(`${today}T00:00:00`);
  return Math.round((a - b) / 86_400_000);
}

/** 带截止日的，是"时间"这一类；没有截止日只有次数的，是"打卡"这一类。两者不进同一组。 */
const isTimed = (plan: TodayPlanView): boolean => plan.due !== undefined;

/** 只切"有时间"的那一类：逾期 / 今天 / 本周 / 以后。 */
function bandsOf(plans: TodayPlanView[], date: string): Band[] {
  const overdue: TodayPlanView[] = [];
  const today: TodayPlanView[] = [];
  const week: TodayPlanView[] = [];
  const later: TodayPlanView[] = [];
  for (const plan of plans) {
    const state = plan.state ?? "todo";
    if (state === "overdue") overdue.push(plan);
    else if (plan.due !== undefined && daysTo(plan.due, date) > 7) later.push(plan);
    else if (state === "upcoming" && plan.due !== undefined) week.push(plan);
    else today.push(plan);
  }
  return [
    { key: "overdue", title: "逾期", tone: "error" as const, items: overdue },
    { key: "today", title: "今天", tone: "warn" as const, items: today },
    { key: "week", title: "本周", tone: undefined, items: week },
    { key: "later", title: "以后", tone: undefined, items: later },
  ].filter((b) => b.items.length > 0);
}

/** 时间那一类的副标题：只有"什么时候"。 */
function dueLabel(plan: TodayPlanView, date: string): { text: string; tone: "error" | "accent" | "" } {
  if (plan.due === undefined) return { text: "", tone: "" };
  const d = daysTo(plan.due, date);
  if (d < 0) return { text: `逾期 ${-d} 天`, tone: "error" };
  if (d === 0) return { text: "今天截止", tone: "accent" };
  if (d === 1) return { text: "明天", tone: "accent" };
  return { text: plan.due.slice(5), tone: "" };
}

/** 打卡那一类的节奏词，属于"多久一次"，跟截止日不是一回事。 */
const CADENCE: Record<string, string> = { day: "每天", week: "每周", month: "每月", year: "每年" };

/** 次数用圆点表示：几个点就是一周几次，点满就是这一期完成。 */
function Dots({ done, total }: { done: number; total: number }) {
  if (total > 8) return <span className="num text-[13px] text-ink3">{done}/{total}</span>;
  return (
    <span className="flex items-center gap-1">
      {Array.from({ length: total }, (_, i) => (
        <span key={i} className={`h-2 w-2 rounded-full ${i < done ? "bg-accent" : "bg-line"}`} />
      ))}
    </span>
  );
}

export function Flow() {
  const [view, setView] = useState<TodayView | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [optimistic, setOptimistic] = useState<Record<string, boolean>>({});
  const [showDone, setShowDone] = useState(false);

  const load = useCallback(async () => {
    try {
      setView(await api.today());
      setError("");
    } catch (e) {
      setError((e as Error).message);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  /** 勾一下：未完成→打卡；已完成→逐条作废存活打卡（与今日页同规）。先乐观翻转再发请求。 */
  const toggle = async (plan: TodayPlanView) => {
    if (busy === plan.planId) return;
    setBusy(plan.planId);
    setOptimistic((o) => ({ ...o, [plan.planId]: !plan.done }));
    try {
      if (plan.done) {
        for (const seq of plan.doneSeqs ?? []) await api.voidRecord(seq);
      } else {
        await api.checkin(plan.planId, true);
      }
      await load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setOptimistic((o) => {
        const next = { ...o };
        delete next[plan.planId];
        return next;
      });
      setBusy(null);
    }
  };

  if (view === null) {
    return <div className="mx-auto max-w-2xl px-4 py-16 text-center text-sm text-ink3">{error || "读取中…"}</div>;
  }

  const live = view.plans.filter((p) => !p.done);
  const timed = live.filter(isTimed);
  const habits = live.filter((p) => !isTimed(p));
  const done = view.plans.filter((p) => p.done);
  const list = bandsOf(timed, view.date);
  const next = [...(list.find((b) => b.key === "overdue")?.items ?? []), ...(list.find((b) => b.key === "today")?.items ?? [])][0];

  const row = (plan: TodayPlanView) => {
    const shown = optimistic[plan.planId] ?? plan.done;
    const due = dueLabel(plan, view.date);
    const total = plan.timesPerPeriod;
    return (
      <div
        key={plan.planId}
        className={`nt-row cursor-pointer items-center transition hover:bg-surface2/60 ${busy === plan.planId ? "opacity-60" : ""}`}
        onClick={() => void toggle(plan)}
        title={plan.done ? "点击撤销打卡（留痕可审计）" : "点击打卡"}
      >
        <span className={`nt-check shrink-0 ${shown ? "is-done" : ""}`}>{shown && <CheckSolidIcon className="h-3.5 w-3.5" />}</span>
        <div className="min-w-0 flex-1">
          <div className={`truncate text-[15px] ${shown ? "text-ink3 line-through" : "text-ink"}`}>{plan.title}</div>
          {/* 第二行只写一件事：有截止日就只写时间，是习惯就只写次数 */}
          {(due.text !== "" || total !== undefined) && (
            <div className="mt-0.5 flex items-center gap-2 text-[13px]">
              {due.text !== "" && (
                <span className={`num ${due.tone === "error" ? "text-warm" : due.tone === "accent" ? "text-accent" : "text-ink3"} ${shown ? "line-through opacity-70" : ""}`}>
                  {due.text}
                </span>
              )}
              {total !== undefined && (
                <>
                  <Dots done={plan.periodCount ?? 0} total={total} />
                  <span className="num text-ink3">{plan.periodCount ?? 0}/{total}</span>
                  {plan.scope !== undefined && CADENCE[plan.scope] !== undefined && (
                    <span className="text-ink3">{CADENCE[plan.scope]}</span>
                  )}
                </>
              )}
            </div>
          )}
        </div>
      </div>
    );
  };

  return (
    <div className="mx-auto max-w-2xl px-4 py-6">
      <header className="mb-5">
        <div className="text-xs text-ink3">先后有序，只看下一步</div>
        <h1 className="text-2xl font-semibold tracking-tight text-ink">任务流</h1>
      </header>

      {/* 下一件事只从"有时间"的那一类里挑：习惯没有该做的时候，不该抢这个位置 */}
      {next ? (
        <div className="mb-6 rounded-2xl border border-line bg-surface p-4">
          <div className="mb-2 text-[11px] uppercase tracking-wide text-ink3">现在做</div>
          <div className={`text-[17px] font-medium ${optimistic[next.planId] ?? next.done ? "text-ink3 line-through" : "text-ink"}`}>{next.title}</div>
          <div className="mt-1 flex items-center gap-3 text-[13px]">
            {(() => {
              const due = dueLabel(next, view.date);
              return due.text !== "" ? <span className={`num ${due.tone === "error" ? "text-warm" : due.tone === "accent" ? "text-accent" : "text-ink3"}`}>{due.text}</span> : null;
            })()}
          </div>
          <button
            className="mt-3 rounded-lg bg-accent2 px-3 py-1.5 text-xs font-semibold text-white transition hover:opacity-90 disabled:opacity-50"
            disabled={busy === next.planId}
            onClick={() => void toggle(next)}
          >
            做完了
          </button>
        </div>
      ) : (
        <div className="mb-6 rounded-2xl border border-dashed border-line px-4 py-6 text-center text-sm text-ink3">
          {habits.length > 0 ? "没有带截止日的事，习惯按自己的节奏来" : "今天没有待办——跟助手说一句（\"明天背单词\"\"周五前交报告\"），它会建好"}
        </div>
      )}

      {list.map((band) => (
        <section key={band.key} className="mb-6">
          <div className={`mb-2 flex items-center justify-between px-1 text-[13px] font-semibold ${band.tone === "error" ? "text-warm" : band.tone === "warn" ? "text-accent" : "text-ink2"}`}>
            <span>{band.title}</span>
            <span className="num font-normal text-ink3">{band.items.length}</span>
          </div>
          <div className="nt-group">{band.items.map(row)}</div>
        </section>
      ))}

      {/* 打卡单独一段：这里不谈截止日，只谈这一期做了几次 */}
      {habits.length > 0 && (
        <section className="mb-6">
          <div className="mb-2 flex items-center justify-between px-1 text-[13px] font-semibold text-ink2">
            <span>习惯打卡</span>
            <span className="num font-normal text-ink3">{habits.length}</span>
          </div>
          <div className="nt-group">{habits.map(row)}</div>
        </section>
      )}

      {done.length > 0 && (
        <section className="mb-6">
          <button
            className="mb-2 flex w-full items-center justify-between px-1 text-[13px] font-semibold text-ink2"
            onClick={() => setShowDone(!showDone)}
            aria-expanded={showDone}
          >
            <span>已完成 {done.length}</span>
            <span className="text-ink3">{showDone ? "收起" : "展开"}</span>
          </button>
          {showDone && <div className="nt-group">{done.map(row)}</div>}
        </section>
      )}

      {error !== "" && <div className="mt-3 text-xs text-warm">{error}</div>}
      <p className="mt-2 text-xs text-ink3">新建计划仍走对话（这里只负责看与勾）。</p>
    </div>
  );
}
