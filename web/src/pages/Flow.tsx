import { useCallback, useEffect, useState } from "react";
import { api, type TodayPlanView, type TodayView } from "../api";
import { daysTo, dueLabel, isTimed, PlanRow, toneClass } from "./PlanRow";
import { usePlanToggle } from "./planToggle";

/** 一个组：标题 + 成员；NextTodo 的「逾期 / 今天 / 本周 / 以后」四段。 */
interface Band {
  key: string;
  title: string;
  tone?: "error" | "warn";
  items: TodayPlanView[];
}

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

export function Flow() {
  const [view, setView] = useState<TodayView | null>(null);
  const [loadError, setLoadError] = useState("");
  const [showDone, setShowDone] = useState(false);

  const load = useCallback(async () => {
    try {
      setView(await api.today());
      setLoadError("");
    } catch (e) {
      setLoadError((e as Error).message);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const { busy, optimistic, error, toggle } = usePlanToggle(load);

  if (view === null) {
    return <div className="mx-auto max-w-2xl px-4 py-16 text-center text-sm text-ink3">{loadError || "读取中…"}</div>;
  }

  const live = view.plans.filter((p) => !p.done);
  const timed = live.filter(isTimed);
  const habits = live.filter((p) => !isTimed(p));
  const done = view.plans.filter((p) => p.done);
  const list = bandsOf(timed, view.date);
  const next = [...(list.find((b) => b.key === "overdue")?.items ?? []), ...(list.find((b) => b.key === "today")?.items ?? [])][0];
  const nextDue = next !== undefined ? dueLabel(next, view.date) : undefined;

  const row = (plan: TodayPlanView) => (
    <PlanRow
      key={plan.planId}
      plan={plan}
      date={view.date}
      shown={optimistic[plan.planId] ?? plan.done}
      busy={busy === plan.planId}
      onToggle={() => void toggle(plan)}
    />
  );

  return (
    <div className="mx-auto max-w-2xl px-4 py-6">
      <header className="mb-5">
        <div className="text-xs text-ink3">先后有序，只看下一步</div>
        <h1 className="text-2xl font-semibold tracking-tight text-ink">任务流</h1>
      </header>

      {/* 下一件事只从"有时间"的那一类里挑：习惯没有该做的时候，不该抢这个位置 */}
      {next !== undefined ? (
        <div className="mb-6 rounded-2xl border border-line bg-surface p-4">
          <div className="mb-2 text-[11px] uppercase tracking-wide text-ink3">现在做</div>
          <div className={`truncate text-[17px] font-medium ${optimistic[next.planId] ?? next.done ? "text-ink3 line-through" : "text-ink"}`}>
            {next.title}
          </div>
          {nextDue !== undefined && nextDue.text !== "" && (
            <div className="mt-1 text-[13px]">
              <span className={`num ${toneClass(nextDue.tone)}`}>{nextDue.text}</span>
            </div>
          )}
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
          <div
            className={`mb-2 flex items-center justify-between px-1 text-[13px] font-semibold ${
              band.tone === "error" ? "text-warm" : band.tone === "warn" ? "text-accent" : "text-ink2"
            }`}
          >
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

      {(error !== "" || loadError !== "") && <div className="mt-3 text-xs text-warm">{error || loadError}</div>}
      <p className="mt-2 text-xs text-ink3">新建计划仍走对话（这里只负责看与勾）。</p>
    </div>
  );
}
