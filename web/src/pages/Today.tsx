import { useCallback, useEffect, useState } from "react";
import { api, type TodayView } from "../api";
import { catColor } from "../catcolor";
import { FlowBoard } from "./Flow";

function hhmm(ts: number): string {
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

/** 今天页（2026-12-08 与任务流合并）：上半是做事区（现在做 + 四段分组 + 习惯 + 已完成），下半是记录面（快速记录 + 三统计卡 + 今日流水）。计划列表只有一处，不再分 tab。
 *  2026-12-12（issue #13 收敛）：便签/进度/引用卡归「我的卡片」二级页，本页只留入口。 */
export function Today({ onOpenWidgets }: { onOpenWidgets: () => void }) {
  const [view, setView] = useState<TodayView | null>(null);
  const [quickOpen, setQuickOpen] = useState(false);
  const [category, setCategory] = useState("");
  const [note, setNote] = useState("");
  const [value, setValue] = useState("");
  const [unit, setUnit] = useState("");
  const [error, setError] = useState<string | null>(null);

  // 返回 Promise（2026-10-01 打卡即显）：行内乐观翻转后要等新数据落地再解锁，避免解锁瞬间仍在旧 props 上吃到二击
  const reload = useCallback(async () => {
    try {
      setView(await api.today());
    } catch (e) {
      setError(String((e as Error).message));
    }
  }, []);

  useEffect(() => void reload(), [reload]);

  const quickRecord = async () => {
    if (category.trim() === "") {
      setError("分类必填（如：餐饮 / 运动 / 心情）");
      return;
    }
    setError(null);
    await api.quickFlow({
      category: category.trim(),
      ...(note.trim() !== "" ? { note: note.trim() } : {}),
      ...(value.trim() !== "" ? { value: Number(value) } : {}),
      ...(unit.trim() !== "" ? { unit: unit.trim() } : {}),
    });
    setCategory("");
    setNote("");
    setValue("");
    setUnit("");
    setQuickOpen(false);
    void reload();
  };

  if (!view) {
    return (
      <div className="mx-auto max-w-2xl px-4 py-6">
        <p className="text-sm text-ink3">{error ?? "加载中…"}</p>
      </div>
    );
  }

  const weekday = ["日", "一", "二", "三", "四", "五", "六"][new Date().getDay()];

  // 统计卡口径 = 今天这一摊（逾期 / 今天截止 / 覆盖今天的未完成 + 今天完成的）
  const ymd = (ts: number): string => {
    const d = new Date(ts);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  };
  const projection = view.plans.some((p) => p.status !== undefined);
  const todayPlans = projection
    ? view.plans.filter((p) => p.dropped !== true)
    : view.plans.filter(
        (p) =>
          (p.state !== "upcoming" && p.state !== "done") || (p.doneAt !== undefined && ymd(p.doneAt) === view.date),
      );
  const doneCount = todayPlans.filter((p) => p.done).length;

  return (
    <div className="mx-auto max-w-2xl px-4 py-6">
      {/* 头部 */}
      <header className="mb-5 flex items-end justify-between">
        <div>
          <div className="text-xs text-ink3">
            {new Date().getFullYear()} 年 {new Date().getMonth() + 1} 月 {new Date().getDate()} 日 · 星期{weekday}
          </div>
          <h1 className="text-2xl font-semibold tracking-tight text-ink">今天</h1>
        </div>
        <button
          className="rounded-lg bg-accent2 px-3.5 py-2 text-sm font-semibold text-white transition hover:opacity-90 active:scale-[0.98]"
          onClick={() => setQuickOpen(!quickOpen)}
        >
          ＋ 快速记录
        </button>
      </header>

      {/* 快速记录（按钮展开；不经模型直接落账） */}
      {quickOpen && (
        <div className="mb-5 rounded-xl border border-line bg-surface p-4">
          <div className="mb-2 text-sm text-ink2">快速记录 · 不经模型，直接落账</div>
          <div className="grid grid-cols-2 gap-2">
            <input
              className="rounded-lg border border-line bg-surface px-3 py-2.5 text-[15px] text-ink outline-none transition placeholder:text-ink3 focus:border-accent focus:ring-2 focus:ring-accent3"
              placeholder="分类（必填，如：餐饮）"
              value={category}
              onChange={(e) => setCategory(e.target.value)}
            />
            <input
              className="rounded-lg border border-line bg-surface px-3 py-2.5 text-[15px] text-ink outline-none transition placeholder:text-ink3 focus:border-accent focus:ring-2 focus:ring-accent3"
              placeholder="备注（如：午餐）"
              value={note}
              onChange={(e) => setNote(e.target.value)}
            />
            <input
              className="rounded-lg border border-line bg-surface px-3 py-2.5 text-[15px] text-ink outline-none transition placeholder:text-ink3 focus:border-accent focus:ring-2 focus:ring-accent3"
              placeholder="数值"
              inputMode="decimal"
              value={value}
              onChange={(e) => setValue(e.target.value)}
            />
            <input
              className="rounded-lg border border-line bg-surface px-3 py-2.5 text-[15px] text-ink outline-none transition placeholder:text-ink3 focus:border-accent focus:ring-2 focus:ring-accent3"
              placeholder="单位（¥/分钟…）"
              value={unit}
              onChange={(e) => setUnit(e.target.value)}
            />
          </div>
          <div className="mt-3 flex items-center gap-3">
            <button
              className="rounded-lg bg-accent2 px-4 py-2 text-sm font-semibold text-white transition hover:opacity-90"
              onClick={() => void quickRecord()}
            >
              记一笔
            </button>
            <button className="text-sm text-ink3 transition hover:text-ink" onClick={() => setQuickOpen(false)}>
              收起
            </button>
            {error && <span className="text-sm text-warm">{error}</span>}
          </div>
        </div>
      )}

      {/* 做事区（任务流面板）：现在做 + 逾期/今天/本周/以后 + 习惯打卡 + 已完成 */}
      <FlowBoard view={view} reload={reload} />

      {/* 下面不再是待办，是"今天的账" */}
      <div className="mb-4 mt-1 flex items-center gap-3">
        <span className="text-[13px] font-semibold text-ink2">今天的账</span>
        <span className="h-px flex-1 bg-line" />
      </div>

      {/* 三统计卡（窄屏两列，第三张跨满行） */}
      <div className="mb-5 grid grid-cols-2 gap-3 md:grid-cols-3">
        <div className="rounded-xl border border-line bg-surface px-4 py-3">
          <div className="text-xs text-ink2">今日笔数</div>
          <div className="num mt-1 text-xl font-semibold text-ink">{view.flows.length}</div>
        </div>
        <div className="rounded-xl border border-line bg-surface px-4 py-3">
          <div className="text-xs text-ink2">计划完成</div>
          <div className="num mt-1 text-xl font-semibold text-ink">
            {doneCount}
            <span className="text-sm font-normal text-ink3">/{todayPlans.length}</span>
          </div>
        </div>
        <div className="col-span-2 rounded-xl border border-line bg-surface px-4 py-3 md:col-span-1">
          <div className="text-xs text-ink2">连续打卡</div>
          <div className="num mt-1 text-xl font-semibold text-warm">{view.streakDays} 天</div>
        </div>
      </div>

      {/* 我的卡片入口（2026-12-12 issue #13 收敛）：便签 / 进度 / 引用卡归二级页，本页不展开 */}
      <button
        type="button"
        onClick={onOpenWidgets}
        className="mb-5 flex w-full items-center justify-between rounded-xl border border-line bg-surface px-4 py-3 text-left transition hover:bg-surface2"
      >
        <div>
          <div className="text-sm font-semibold text-ink">我的卡片</div>
          <div className="mt-0.5 text-xs text-ink3">便签 · 进度 · 引用卡</div>
        </div>
        <span className="text-sm text-ink3">更多 ›</span>
      </button>

      {/* 今日记录 */}
      <section>
        <h2 className="mb-2 text-sm font-semibold text-ink">今日记录</h2>
        <div className="divide-y divide-line rounded-xl border border-line bg-surface">
          {view.flows.length === 0 && (
            <button
              className="w-full px-4 py-3.5 text-left text-sm text-accent transition hover:text-accent2"
              onClick={() => setQuickOpen(true)}
            >
              今天还没有记录——记第一笔，哪怕只是一句心情
            </button>
          )}
          {view.flows.map((flow) => (
            <div key={flow.seq} className="group flex items-center gap-3 px-4 py-3">
              <span
                className="h-2.5 w-2.5 shrink-0 rounded-full"
                style={{ background: catColor(flow.category) }}
                title={flow.category}
              />
              <div className="min-w-0 flex-1">
                <div className="whitespace-pre-wrap break-words text-[15px] text-ink">{flow.note ?? flow.category}</div>
                <div className="text-xs text-ink3">
                  {flow.category} · {hhmm(flow.time)}
                </div>
              </div>
              {flow.value !== undefined && (
                <span className="num text-[15px] font-medium text-ink">
                  {flow.value}
                  {flow.unit ?? ""}
                </span>
              )}
              <button
                className="shrink-0 text-xs text-ink3 opacity-0 transition focus-visible:opacity-100 group-hover:opacity-100 hover:text-warm"
                title="作废这一笔（留痕可审计）"
                onClick={async () => {
                  await api.voidRecord(flow.seq);
                  await reload();
                }}
              >
                作废
              </button>
            </div>
          ))}
        </div>
        {view.totalByCategory.length > 0 && (
          <div className="mt-3 flex flex-wrap gap-2 text-xs text-ink3">
            {view.totalByCategory.map((c) => (
              <span key={c.category} className="rounded-md bg-surface2 px-2 py-1">
                {c.category} 合计 <b className="num">{c.total}</b> · {c.count} 笔
              </span>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
