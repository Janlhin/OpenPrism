import { useCallback, useEffect, useState } from "react";
import { api, type TodayPlanView, type TodayView } from "../api";
import { PlanRow } from "./PlanRow";
import { usePlanToggle } from "./planToggle";

const pad = (n: number) => String(n).padStart(2, "0");
const ymd = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

/** 一整屏 42 格，周一起头，把月初那天的星期几补齐。 */
function monthCells(cursor: string): { date: string; inMonth: boolean; day: number }[] {
  const first = new Date(`${cursor}-01T00:00:00`);
  const offset = (first.getDay() + 6) % 7; // 周一=0
  const out: { date: string; inMonth: boolean; day: number }[] = [];
  for (let i = 0; i < 42; i++) {
    const d = new Date(first);
    d.setDate(1 - offset + i);
    out.push({ date: ymd(d), inMonth: d.getMonth() === first.getMonth(), day: d.getDate() });
  }
  return out;
}

function shiftMonth(cursor: string, delta: number): string {
  const d = new Date(`${cursor}-01T00:00:00`);
  d.setMonth(d.getMonth() + delta);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}`;
}

const WEEK = ["一", "二", "三", "四", "五", "六", "日"];

export function Calendar() {
  const [view, setView] = useState<TodayView | null>(null);
  const [loadError, setLoadError] = useState("");
  const [cursor, setCursor] = useState("");
  const [sel, setSel] = useState("");

  const load = useCallback(async () => {
    try {
      const next = await api.today();
      setView(next);
      setLoadError("");
      setCursor((c) => c || next.date.slice(0, 7));
      setSel((s) => s || next.date);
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

  // 日历只认"有截止日"的：习惯没有日子，硬塞进格子就是编造
  const byDate = new Map<string, TodayPlanView[]>();
  for (const plan of view.plans) {
    if (plan.due === undefined) continue;
    const bucket = byDate.get(plan.due) ?? [];
    bucket.push(plan);
    byDate.set(plan.due, bucket);
  }
  const monthPlans = view.plans.filter((p) => p.due !== undefined && p.due.slice(0, 7) === cursor);
  const cells = monthCells(cursor || "2026-01");
  const selPlans = [...(byDate.get(sel) ?? [])].sort((a, b) => Number(a.done) - Number(b.done));
  const [year, month] = cursor.split("-");

  return (
    <div className="mx-auto max-w-2xl px-4 py-6">
      <header className="mb-4 flex items-end justify-between">
        <div>
          <div className="text-xs text-ink3">哪天有什么，摊开看</div>
          <h1 className="text-2xl font-semibold tracking-tight text-ink">日历</h1>
        </div>
        <div className="num text-[13px] text-ink3">本月 {monthPlans.length} 件</div>
      </header>

      <div className="mb-2 flex items-center justify-between px-1">
        <button className="rounded-lg px-2 py-1 text-sm text-ink2 transition hover:bg-surface" onClick={() => setCursor((c) => shiftMonth(c, -1))}>
          ‹ 上个月
        </button>
        <div className="num text-[15px] font-medium text-ink">
          {Number(year)} 年 {Number(month)} 月
        </div>
        <button className="rounded-lg px-2 py-1 text-sm text-ink2 transition hover:bg-surface" onClick={() => setCursor((c) => shiftMonth(c, 1))}>
          下个月 ›
        </button>
      </div>

      <div className="rounded-2xl border border-line bg-surface p-3">
        <div className="mb-1 grid grid-cols-7 gap-1 text-center text-[11px] text-ink3">
          {WEEK.map((w) => (
            <div key={w}>周{w}</div>
          ))}
        </div>
        <div className="grid grid-cols-7 gap-1">
          {cells.map((cell) => {
            const items = byDate.get(cell.date) ?? [];
            const pending = items.filter((p) => !p.done).length;
            const overdue = items.some((p) => p.state === "overdue");
            const isSel = cell.date === sel;
            const isToday = cell.date === view.date;
            return (
              <button
                key={cell.date}
                onClick={() => setSel(cell.date)}
                className={`flex h-14 flex-col items-center justify-center rounded-xl transition ${
                  isSel ? "bg-accent2 text-white" : isToday ? "bg-surface2 text-ink" : cell.inMonth ? "text-ink2 hover:bg-surface2" : "text-ink3 opacity-40"
                }`}
              >
                <span className={`num text-[13px] ${isToday && !isSel ? "font-semibold" : ""}`}>{cell.day}</span>
                <span className="mt-1 flex h-2 items-center gap-1">
                  {Array.from({ length: Math.min(pending, 3) }, (_, i) => (
                    <span
                      key={i}
                      className={`h-1.5 w-1.5 rounded-full ${isSel ? "bg-white" : overdue ? "bg-warm" : "bg-accent"}`}
                    />
                  ))}
                </span>
              </button>
            );
          })}
        </div>
      </div>

      <section className="mt-6">
        <div className="mb-2 flex items-center justify-between px-1 text-[13px] font-semibold text-ink2">
          <span className="num">
            {Number(sel.slice(5, 7))} 月 {Number(sel.slice(8))} 日
            {sel === view.date && <span className="ml-2 font-normal text-accent">今天</span>}
          </span>
          <span className="num font-normal text-ink3">{selPlans.length}</span>
        </div>
        {selPlans.length === 0 ? (
          <div className="rounded-2xl border border-dashed border-line px-4 py-6 text-center text-sm text-ink3">这天没有截止的事</div>
        ) : (
          <div className="nt-group">
            {selPlans.map((plan) => (
              <PlanRow
                key={plan.planId}
                plan={plan}
                date={view.date}
                shown={optimistic[plan.planId] ?? plan.done}
                busy={busy === plan.planId}
                onToggle={() => void toggle(plan)}
              />
            ))}
          </div>
        )}
      </section>

      {(error !== "" || loadError !== "") && <div className="mt-3 text-xs text-warm">{error || loadError}</div>}
      <p className="mt-2 text-xs text-ink3">日历只显示带截止日的计划；习惯没有日子，不在格子里出现。</p>
    </div>
  );
}
