import { useCallback, useEffect, useMemo, useState } from "react";
import { api, type GanttBar, type GanttView } from "../api";
import { catColor } from "../catcolor";

const WEEKS_OPTIONS = [2, 4] as const;

const STATUS_TEXT: Record<string, string> = {
  todo: "未开始",
  in_progress: "进行中",
  testing: "待验收",
  done: "已完成",
};

function statusText(row: GanttBar): string {
  if (row.done) return "已完成";
  if (row.overdue) return "已逾期";
  if (row.blocked) return "等前置";
  return STATUS_TEXT[row.status] ?? "未开始";
}

/** 条形/里程碑配色：已完成灰、逾期暖橙、等前置淡绿虚线、其余墨绿 */
function barClass(row: GanttBar): string {
  if (row.done) return "bg-ink3/40";
  if (row.overdue) return "bg-warm";
  if (row.blocked) return "border border-dashed border-accent bg-accent/20";
  return "bg-accent";
}

/**
 * 甘特图页（2026-12-27）：一张按清单分组的时间轴。
 * 口径：日期算术全在服务端 `/api/plans/gantt`（窗口、列头、left/width 都已算好）；
 * 前端只按百分比放置条形与里程碑，不做任何日期换算。
 */
export function Gantt() {
  const [weeks, setWeeks] = useState(4);
  const [offset, setOffset] = useState(0);
  const [view, setView] = useState<GanttView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [hideDone, setHideDone] = useState(false);
  const [pickedId, setPickedId] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setView(await api.planGantt(offset, weeks));
      setError(null);
    } catch (e) {
      setError((e as Error).message);
    }
  }, [offset, weeks]);

  useEffect(() => {
    void load();
  }, [load]);

  // 切窗口 / 切周数后旧选中的条目可能已不在本段，直接收掉
  useEffect(() => {
    setPickedId(null);
  }, [offset, weeks]);

  const monthSegments = useMemo(() => {
    const out: { label: string; span: number }[] = [];
    for (const c of view?.columns ?? []) {
      const label = `${c.year} 年 ${c.month} 月`;
      const last = out[out.length - 1];
      if (last !== undefined && last.label === label) last.span += 1;
      else out.push({ label, span: 1 });
    }
    return out;
  }, [view]);

  const visibleGroups = useMemo(
    () =>
      (view?.groups ?? [])
        .map((g) => ({ ...g, rows: hideDone ? g.rows.filter((r) => !r.done) : g.rows }))
        .filter((g) => g.rows.length > 0),
    [view, hideDone],
  );

  const visibleUnscheduled = useMemo(
    () => (view?.unscheduled ?? []).filter((p) => !hideDone || !p.done),
    [view, hideDone],
  );

  const picked = useMemo(() => {
    if (view === null || pickedId === null) return null;
    for (const g of view.groups) {
      const row = g.rows.find((r) => r.planId === pickedId);
      if (row !== undefined) return { row, groupName: g.name };
    }
    return null;
  }, [view, pickedId]);

  if (view === null) {
    return <div className="mx-auto max-w-2xl px-4 py-16 text-center text-sm text-ink3">{error ?? "读取中…"}</div>;
  }

  const totalInWindow = view.groups.reduce((n, g) => n + g.rows.length, 0);
  const outOfWindowHint = view.outsideCount > 0 ? ` · 本段外还有 ${view.outsideCount} 件` : "";

  return (
    <div className="mx-auto max-w-2xl px-4 py-6">
      <header className="mb-4 flex items-end justify-between">
        <div>
          <div className="text-xs text-ink3">把计划摊到时间轴上</div>
          <h1 className="text-2xl font-semibold tracking-tight text-ink">甘特图</h1>
        </div>
        <div className="num text-[13px] text-ink3">本段 {totalInWindow} 件</div>
      </header>

      <div className="mb-3 flex flex-wrap items-center gap-2">
        <button
          type="button"
          onClick={() => setOffset((o) => o - weeks * 7)}
          className="rounded-lg border border-line bg-surface px-2.5 py-1.5 text-sm text-ink2 transition hover:bg-surface2"
        >
          ‹ 上一段
        </button>
        <button
          type="button"
          onClick={() => setOffset(0)}
          disabled={offset === 0}
          className="rounded-lg border border-line bg-surface px-2.5 py-1.5 text-sm text-ink2 transition hover:bg-surface2 disabled:opacity-40"
        >
          回到本周
        </button>
        <button
          type="button"
          onClick={() => setOffset((o) => o + weeks * 7)}
          className="rounded-lg border border-line bg-surface px-2.5 py-1.5 text-sm text-ink2 transition hover:bg-surface2"
        >
          下一段 ›
        </button>
        <span className="num text-xs text-ink3">
          {view.from} — {view.to}
          {outOfWindowHint}
        </span>
        <div className="ml-auto flex items-center gap-2">
          <label className="flex cursor-pointer items-center gap-1.5 text-xs text-ink2">
            <input
              type="checkbox"
              checked={hideDone}
              onChange={(e) => setHideDone(e.target.checked)}
              className="h-3.5 w-3.5 accent-[var(--accent)]"
            />
            隐藏已完成
          </label>
          <div className="flex rounded-lg bg-surface2 p-1 text-xs">
            {WEEKS_OPTIONS.map((w) => (
              <button
                key={w}
                type="button"
                onClick={() => {
                  setWeeks(w);
                  setOffset(0);
                }}
                className={`rounded-md px-2.5 py-1 transition ${
                  weeks === w ? "bg-surface font-medium text-ink shadow-sm" : "text-ink3 hover:text-ink"
                }`}
              >
                {w} 周
              </button>
            ))}
          </div>
        </div>
      </div>

      <section className="rounded-2xl border border-line bg-surface p-3">
        <div className="overflow-x-auto">
          <div className="min-w-[600px]">
            {/* 月份条 */}
            <div className="flex">
              <div className="w-40 shrink-0 px-1 pb-1 text-[11px] text-ink3">计划</div>
              <div className="flex min-w-0 flex-1">
                {monthSegments.map((seg) => (
                  <div
                    key={seg.label}
                    style={{ flexGrow: seg.span, flexBasis: 0 }}
                    className="min-w-0 truncate border-l border-line px-1 pb-1 text-[11px] font-medium text-ink2"
                  >
                    {seg.label}
                  </div>
                ))}
              </div>
            </div>

            {/* 日头：日号 + 周几；今天高亮 */}
            <div className="flex border-b border-line pb-1">
              <div className="w-40 shrink-0" />
              <div className="flex min-w-0 flex-1">
                {view.columns.map((c) => (
                  <div
                    key={c.date}
                    className={`min-w-0 flex-1 text-center leading-tight ${
                      c.isToday ? "font-semibold text-accent" : c.isWeekend ? "text-ink3" : "text-ink2"
                    }`}
                  >
                    <div className="text-[11px]">
                      <span className={c.isToday ? "rounded-full bg-accent px-1 text-white" : ""}>{c.day}</span>
                    </div>
                    <div className="text-[10px] text-ink3">{c.weekday}</div>
                  </div>
                ))}
              </div>
            </div>

            {/* 行区：按清单分组；今天线覆盖在时间轴列上 */}
            <div className="relative">
              {visibleGroups.length === 0 && (
                <div className="px-4 py-10 text-center">
                  <p className="text-sm text-ink2">本段没有可显示的计划</p>
                  <p className="mt-1 text-xs text-ink3">
                    {view.outsideCount > 0
                      ? "切到相邻时段看看，或给计划补上开始 / 截止日期"
                      : "给计划填上开始或截止日期，它就会出现在时间轴上"}
                  </p>
                </div>
              )}

              {visibleGroups.map((group) => (
                <div key={group.id} className="mt-2 first:mt-0">
                  <div className="flex items-center gap-2 py-1.5">
                    <span
                      className="h-2 w-2 shrink-0 rounded-full"
                      style={{ background: group.id === "__ungrouped" ? "var(--ink-3)" : catColor(group.name) }}
                    />
                    <span className="truncate text-[13px] font-semibold text-ink2">{group.name}</span>
                    <span className="num text-[11px] text-ink3">{group.rows.length}</span>
                    <span className="h-px flex-1 bg-line" />
                  </div>

                  {group.rows.map((row) => {
                    const isPicked = pickedId === row.planId;
                    return (
                      <div key={row.planId} className="flex items-center border-t border-line/60">
                        <button
                          type="button"
                          onClick={() => setPickedId(isPicked ? null : row.planId)}
                          title={row.title}
                          className="flex w-40 shrink-0 items-center gap-1.5 py-2 pr-2 text-left"
                        >
                          <span
                            className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                              row.done
                                ? "bg-ink3/50"
                                : row.overdue
                                  ? "bg-warm"
                                  : row.blocked
                                    ? "bg-accent/40"
                                    : "bg-accent"
                            }`}
                          />
                          <span
                            className={`min-w-0 truncate text-[13px] ${
                              row.done ? "text-ink3 line-through" : row.overdue ? "text-warm" : "text-ink"
                            }`}
                          >
                            {row.title}
                          </span>
                        </button>

                        <div
                          className="relative h-8 min-w-0 flex-1"
                          style={{
                            backgroundImage: "linear-gradient(to right, var(--line) 1px, transparent 1px)",
                            backgroundSize: `${100 / view.days}% 100%`,
                          }}
                        >
                          {row.kind === "bar" ? (
                            <button
                              type="button"
                              onClick={() => setPickedId(isPicked ? null : row.planId)}
                              title={`${row.title} · ${row.startDate} → ${row.endDate} · ${statusText(row)}`}
                              aria-label={`${row.title}，${row.startDate} 至 ${row.endDate}，${statusText(row)}`}
                              className={`absolute top-1/2 -translate-y-1/2 rounded-full transition hover:brightness-110 ${
                                isPicked ? "z-10 h-3" : "h-2.5"
                              } ${barClass(row)}`}
                              style={{
                                left: `${(row.left / view.days) * 100}%`,
                                width: `${(row.width / view.days) * 100}%`,
                              }}
                            />
                          ) : (
                            <button
                              type="button"
                              onClick={() => setPickedId(isPicked ? null : row.planId)}
                              title={`${row.title} · ${row.startDate} · ${statusText(row)}`}
                              aria-label={`${row.title}，${row.startDate}，${statusText(row)}`}
                              className={`absolute top-1/2 -translate-x-1/2 -translate-y-1/2 rotate-45 rounded-[2px] transition hover:brightness-110 ${
                                isPicked ? "z-10 h-3.5 w-3.5" : "h-2.5 w-2.5"
                              } ${barClass(row)}`}
                              style={{ left: `${((row.left + 0.5) / view.days) * 100}%` }}
                            />
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              ))}

              {view.todayIndex !== null && (
                <div className="pointer-events-none absolute inset-y-0 left-40 right-0 z-10">
                  <div
                    className="absolute inset-y-0 w-px bg-accent/55"
                    style={{ left: `${((view.todayIndex + 0.5) / view.days) * 100}%` }}
                  />
                </div>
              )}
            </div>
          </div>
        </div>

        {/* 图例 */}
        <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-1 border-t border-line pt-2.5 text-[11px] text-ink3">
          <span className="flex items-center gap-1.5">
            <span className="h-2 w-4 rounded-full bg-accent" />
            计划条
          </span>
          <span className="flex items-center gap-1.5">
            <span className="h-2 w-4 rounded-full bg-warm" />
            已逾期
          </span>
          <span className="flex items-center gap-1.5">
            <span className="h-2 w-4 rounded-full bg-ink3/40" />
            已完成
          </span>
          <span className="flex items-center gap-1.5">
            <span className="h-1.5 w-1.5 rotate-45 rounded-[1px] bg-accent" />
            单日 / 里程碑
          </span>
          <span className="flex items-center gap-1.5">
            <span className="h-3 w-px bg-accent/55" />
            今天
          </span>
        </div>
      </section>

      {picked !== null && (
        <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-1 rounded-xl border border-line bg-surface2 px-4 py-3 text-sm">
          <span className="font-medium text-ink">{picked.row.title}</span>
          <span className="text-xs text-ink3">{picked.groupName}</span>
          <span className="num text-xs text-ink2">
            {picked.row.startDate === picked.row.endDate
              ? picked.row.startDate
              : `${picked.row.startDate} → ${picked.row.endDate}`}
          </span>
          <span
            className={`text-xs ${picked.row.done ? "text-ink3" : picked.row.overdue ? "text-warm" : "text-accent"}`}
          >
            {statusText(picked.row)}
          </span>
          <button
            type="button"
            onClick={() => setPickedId(null)}
            className="ml-auto text-xs text-ink3 transition hover:text-ink"
          >
            收起
          </button>
        </div>
      )}

      {visibleUnscheduled.length > 0 && (
        <section className="mt-6">
          <div className="mb-2 flex items-center gap-3">
            <span className="text-[13px] font-semibold text-ink2">未排期</span>
            <span className="h-px flex-1 bg-line" />
            <span className="num text-[11px] text-ink3">{visibleUnscheduled.length}</span>
          </div>
          <div className="rounded-xl border border-line bg-surface px-4 py-1">
            {visibleUnscheduled.map((p) => (
              <div key={p.planId} className="flex items-center gap-2 border-t border-line/60 py-2 first:border-t-0">
                <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${p.done ? "bg-ink3/50" : "bg-ink3/70"}`} />
                <span
                  className={`min-w-0 flex-1 truncate text-[13px] ${p.done ? "text-ink3 line-through" : "text-ink"}`}
                >
                  {p.title}
                </span>
                {p.containerName !== undefined && (
                  <span className="shrink-0 text-[11px] text-ink3">{p.containerName}</span>
                )}
              </div>
            ))}
          </div>
          <p className="mt-2 text-xs text-ink3">这些计划没有开始或截止日期，不在时间轴上。</p>
        </section>
      )}

      {error !== null && <div className="mt-3 text-xs text-warm">{error}</div>}
      <p className="mt-2 text-xs text-ink3">
        条形长度 = 开始到截止（或计划日）；只有单日期的计划画成菱形里程碑。本页只读，改期请到计划行或对话里改。
      </p>
    </div>
  );
}
