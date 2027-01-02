import { useEffect, useState } from "react";
import { api, type PlanViewV2, type TodayView } from "../api";
import { daysTo, dueLabel, isTimed, PlanRow, seamErrorText, toneClass } from "./PlanRow";

/** 一个组：标题 + 成员；NextTodo 的「逾期 / 今天 / 本周 / 以后」四段。 */
interface Band {
  key: string;
  title: string;
  tone?: "error" | "warn";
  items: PlanViewV2[];
}

/** 只切"有时间"的那一类：逾期 / 今天 / 本周 / 以后。 */
function bandsOf(plans: PlanViewV2[], date: string): Band[] {
  const overdue: PlanViewV2[] = [];
  const today: PlanViewV2[] = [];
  const week: PlanViewV2[] = [];
  const later: PlanViewV2[] = [];
  for (const plan of plans) {
    const state = plan.state ?? "todo";
    const due = plan.dueDate ?? plan.due;
    if (state === "overdue") overdue.push(plan);
    else if (due !== undefined && daysTo(due, date) > 7) later.push(plan);
    else if (state === "upcoming" && due !== undefined) week.push(plan);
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
  const [draft, setDraft] = useState("");
  const [adding, setAdding] = useState(false);
  // 打卡后弹一条可撤销的提示：误点一下不至于留下错账（6 秒后自己消失）
  const [toast, setToast] = useState<{ title: string; seq?: number } | null>(null);

  useEffect(() => {
    if (toast === null) return;
    const timer = setTimeout(() => setToast(null), 6000);
    return () => clearTimeout(timer);
  }, [toast]);

  const quickAdd = async () => {
    const title = draft.trim();
    if (title === "" || adding) return;
    setAdding(true);
    try {
      // 建到「今天」：截止日 = 当天，所以它带时间、进四段分组，不会被当成打卡的重复项
      await api.createPlan({ title, scope: "deadline", due: view.date });
      setDraft("");
      await reload();
    } catch (e) {
      window.alert(seamErrorText(e));
    } finally {
      setAdding(false);
    }
  };

  const undo = async () => {
    if (toast?.seq === undefined) return setToast(null);
    try {
      await api.voidRecord(toast.seq);
    } catch (e) {
      window.alert(`撤销失败：${seamErrorText(e)}`);
      setToast({ ...toast }); // 刷新 6 秒计时，保留重试入口
      return;
    }
    setToast(null);
    await reload();
  };

  const plans = view.plans as unknown as PlanViewV2[];
  const live = plans.filter((p) => !p.done && p.dropped !== true);
  const timed = live.filter(isTimed);
  const habits = live.filter((p) => !isTimed(p));
  const done = plans.filter((p) => p.done);
  const dropped = plans.filter((p) => p.dropped === true);
  const list = bandsOf(timed, view.date);
  // 「现在做」跳过被 hard 前置拦截的条目：它仍在下面列表里可见，只是不抢这个位置
  const next = [
    ...(list.find((b) => b.key === "overdue")?.items ?? []),
    ...(list.find((b) => b.key === "today")?.items ?? []),
  ].find((p) => p.blocked !== true);
  const nextDue = next !== undefined ? dueLabel(next, view.date) : undefined;
  // 「现在做」那一张就是列表里的这一条，提到上面强调一次即可——两处都列会让人以为有两件事
  const bands =
    next === undefined
      ? list
      : list
          .map((band) => ({ ...band, items: band.items.filter((p) => p.planId !== next.planId) }))
          .filter((band) => band.items.length > 0);

  // 现在做那一条只可能是 deadline 型（bandsOf 只喂 timed）：账本面打卡，投影面切完成态
  const finishNext = async (planId: string) => {
    if (pending !== null) return;
    setPending(planId);
    try {
      const plan = plans.find((p) => p.planId === planId);
      if (plan?.status !== undefined) await api.setPlanStatus(planId, { status: "done" });
      else await api.checkin(planId, true);
    } catch (e) {
      window.alert(seamErrorText(e));
    }
    await reload();
    setPending(null);
  };

  const row = (plan: PlanViewV2) => (
    <PlanRow
      key={plan.planId}
      plan={plan}
      viewDate={view.date}
      onChanged={reload}
      onChecked={(title, seq) => setToast({ title, seq })}
    />
  );

  return (
    <>
      {/* 快速添加：一行、回车就落账（与对话同一个账本；想带截止日就建完再点行尾「编辑」） */}
      <form
        className="mb-4 flex items-center gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          void quickAdd();
        }}
      >
        <input
          className="min-w-0 flex-1 rounded-lg border border-line bg-surface px-3 py-2 text-[15px] text-ink outline-none transition placeholder:text-ink3 focus:border-accent"
          placeholder="记一件今天要做的事，回车就建好"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          disabled={adding}
        />
        <button
          type="submit"
          className="shrink-0 rounded-lg border border-line px-3 py-2 text-xs text-ink2 transition hover:bg-surface disabled:opacity-50"
          disabled={adding || draft.trim() === ""}
        >
          添加
        </button>
      </form>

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
              : '今天没有待办——跟助手说一句（"明天背单词""周五前交报告"），它会建好'}
        </div>
      )}

      {bands.map((band) => (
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

      {dropped.length > 0 && (
        <section className="mb-5">
          <div className="mb-2 px-1 text-[13px] font-semibold text-ink2">已放弃 {dropped.length}</div>
          <div className="nt-group">{dropped.map(row)}</div>
        </section>
      )}

      {/* 打卡回执：可撤销，6 秒后自己消失 */}
      {toast !== null && (
        <div className="fixed bottom-5 left-1/2 z-30 flex -translate-x-1/2 items-center gap-3 rounded-full border border-line bg-surface px-4 py-2 text-[13px] shadow-lg">
          <span className="max-w-[16rem] truncate text-ink2">「{toast.title}」已完成</span>
          <button className="shrink-0 font-medium text-accent" onClick={() => void undo()}>
            撤销
          </button>
        </div>
      )}
    </>
  );
}
