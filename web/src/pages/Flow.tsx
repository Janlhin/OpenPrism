import { useState } from "react";
import { api, type TodayPlanView, type TodayView } from "../api";
import { daysTo, dueLabel, isTimed, PlanRow, toneClass } from "./PlanRow";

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
    { key: "week", title: "本周", items: week },
    { key: "later", title: "以后", tone: undefined, items: later },
  ].filter((b) => b.items.length > 0);
}

/**
 * 任务流面板：现在做 + 四段分组 + 习惯打卡 + 已完成折叠。
 * 只管"做事"，记账/统计归调用方（今天页把它放在记录面之前）。数据和刷新都由调用方给，自己不拉。
 */
export function FlowBoard({ view, reload }: { view: TodayView; reload: () => void | Promise<void> }) {
  const [showDone, setShowDone] = useState(false);
  const [pending, setPending] = useState<string | null>(null);

  const live = view.plans.filter((p) => !p.done);
  const timed = live.filter(isTimed);
  const habits = live.filter((p) => !isTimed(p));
  const done = view.plans.filter((p) => p.done);
  const list = bandsOf(timed, view.date);
  const next = [...(list.find((b) => b.key === "overdue")?.items ?? []), ...(list.find((b) => b.key === "today")?.items ?? [])][0];
  const nextDue = next !== undefined ? dueLabel(next, view.date) : undefined;

  // 现在做那一条只可能是 deadline 型（bandsOf 只喂 timed），直接打卡即可
  const finishNext = async (planId: string) => {
    if (pending !== null) return;
    setPending(planId);
    try {
      await api.checkin(planId, true);
    } catch (e) {
      window.alert(String((e as Error).message));
    }
    await reload();
    setPending(null);
  };

  const row = (plan: TodayPlanView) => <PlanRow key={plan.planId} plan={plan} viewDate={view.date} onChanged={reload} />;

  return (
    <>
      {/* 下一件事只从"有时间"的那一类里挑：习惯没有该做的时候，不该抢这个位置 */}
      {next !== undefined ? (
        <div className="mb-5 rounded-2xl border border-line bg-surface p-4">
          <div className="mb-2 text-[11px] uppercase tracking-wide text-ink3">现在做</div>
          <div className="truncate text-[17px] font-medium text-ink">{next.title}</div>
          {nextDue !== undefined && nextDue.text !== "" && (
            <div className="mt-1 text-[13px]">
              <span className={`num ${toneClass(nextDue.tone)}`}>{nextDue.text}</span>
            </div>
          )}
          <button
            className="mt-3 rounded-lg bg-accent2 px-3 py-1.5 text-xs font-semibold text-white transition hover:opacity-90 disabled:opacity-50"
            disabled={pending === next.planId}
            onClick={() => void finishNext(next.planId)}
          >
            做完了
          </button>
        </div>
      ) : (
        <div className="mb-5 rounded-2xl border border-dashed border-line px-4 py-6 text-center text-sm text-ink3">
          {list.length > 0
            ? "今天该做的时间线清空了——剩下的按日期排在下面"
            : habits.length > 0
              ? "没有带截止日的事，习惯按自己的节奏来"
              : "今天没有待办——跟助手说一句（\"明天背单词\"\"周五前交报告\"），它会建好"}
        </div>
      )}

      {list.map((band) => (
        <section key={band.key} className="mb-5">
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
        <section className="mb-5">
          <div className="mb-2 flex items-center justify-between px-1 text-[13px] font-semibold text-ink2">
            <span>习惯打卡</span>
            <span className="num font-normal text-ink3">{habits.length}</span>
          </div>
          <div className="nt-group">{habits.map(row)}</div>
        </section>
      )}

      {done.length > 0 && (
        <section className="mb-5">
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
    </>
  );
}
