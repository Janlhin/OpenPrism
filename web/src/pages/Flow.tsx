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

/** 把今天的计划视图切成 NextTodo 那种四段（已完成单独折叠）。 */
function bands(view: TodayView): Band[] {
  const overdue: TodayPlanView[] = [];
  const today: TodayPlanView[] = [];
  const week: TodayPlanView[] = [];
  const later: TodayPlanView[] = [];
  for (const plan of view.plans) {
    if (plan.done) continue;
    const state = plan.state ?? (plan.done ? "done" : "todo");
    if (state === "overdue") overdue.push(plan);
    else if (plan.due !== undefined && daysTo(plan.due, view.date) > 7) later.push(plan);
    else if (state === "upcoming" && plan.due !== undefined) week.push(plan);
    else today.push(plan);
  }
  return [
    { key: "overdue", title: "逾期", tone: "error" as const, items: overdue },
    { key: "today", title: "今天", tone: "warn" as const, items: today },
    { key: "week", title: "本周", items: week },
    { key: "later", title: "以后", items: later },
  ].filter((b) => b.items.length > 0);
}

/** 行右侧的小字：截止日 / 习惯进度 / 状态。 */
function meta(plan: TodayPlanView, date: string): string[] {
  const out: string[] = [];
  if (plan.due !== undefined) {
    const d = daysTo(plan.due, date);
    out.push(d < 0 ? `逾期 ${-d} 天` : d === 0 ? "今天截止" : d === 1 ? "明天" : `${plan.due.slice(5)}`);
  }
  if (plan.timesPerPeriod !== undefined) out.push(`${plan.periodCount ?? 0}/${plan.timesPerPeriod}`);
  return out;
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

  const list = bands(view);
  const done = view.plans.filter((p) => p.done);
  const next = [...(list.find((b) => b.key === "overdue")?.items ?? []), ...(list.find((b) => b.key === "today")?.items ?? [])][0];

  const row = (plan: TodayPlanView) => {
    const shown = optimistic[plan.planId] ?? plan.done;
    const tags = meta(plan, view.date);
    return (
      <div
        key={plan.planId}
        className={`nt-row cursor-pointer transition hover:bg-surface2/60 ${busy === plan.planId ? "opacity-60" : ""}`}
        onClick={() => void toggle(plan)}
        title={plan.done ? "点击撤销打卡（留痕可审计）" : "点击打卡"}
      >
        <span className={`nt-check ${shown ? "is-done" : ""}`}>{shown && <CheckSolidIcon className="h-3.5 w-3.5" />}</span>
        <span className={`min-w-0 flex-1 truncate text-[15px] ${shown ? "text-ink3 line-through" : "text-ink"}`}>{plan.title}</span>
        {tags.map((s) => (
          <span key={s} className="num shrink-0 text-[13px] text-ink3">{s}</span>
        ))}
      </div>
    );
  };

  return (
    <div className="mx-auto max-w-2xl px-4 py-6">
      <header className="mb-5">
        <div className="text-xs text-ink3">先后有序，只看下一步</div>
        <h1 className="text-2xl font-semibold tracking-tight text-ink">任务流</h1>
      </header>

      {/* 下一件事：把逾期和今天的头一条顶到最上面，一眼就知道现在干什么 */}
      {next ? (
        <div className="mb-6 rounded-2xl border border-line bg-surface p-4">
          <div className="mb-2 text-[11px] uppercase tracking-wide text-ink3">现在做</div>
          <div className={`text-[17px] font-medium ${optimistic[next.planId] ?? next.done ? "text-ink3 line-through" : "text-ink"}`}>{next.title}</div>
          <div className="mt-1 flex items-center gap-3 text-[13px] text-ink3">
            {meta(next, view.date).map((s) => (
              <span key={s} className="num">{s}</span>
            ))}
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
          今天没有待办——跟助手说一句（"明天背单词""周五前交报告"），它会建好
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
