import { useCallback, useEffect, useMemo, useState } from "react";
import { isRequestAborted, request } from "../api";
import { catColor } from "../catcolor";
import { browserTzOffsetMinutes } from "../days";
import { seamErrorText } from "./PlanRow";

const WEEKS_OPTIONS = [2, 4] as const;

const STATUS_TEXT: Record<string, string> = {
  todo: "未开始",
  in_progress: "进行中",
  testing: "待验收",
  done: "已完成",
  dropped: "已放弃",
};

/** 网关 /api/plans/gantt 的响应：日期窗口与条目由 RTC 经缝 B 给出，前端不做日期换算 */
interface GanttGatewayView {
  date: string;
  tz?: number;
  offset: number;
  weeks: number;
  items?: GanttGatewayItem[];
  plans?: GanttGatewayItem[];
  rtc?: { code?: string; rev?: unknown; seq?: unknown; params?: Record<string, unknown> };
}

interface GanttGatewayItem {
  planId?: string;
  id?: string;
  uid?: string;
  title?: string;
  label?: string;
  name?: string;
  status?: string;
  state?: string;
  done?: boolean;
  overdue?: boolean;
  blocked?: boolean;
  start?: string;
  startDate?: string;
  end?: string;
  due?: string;
  dueDate?: string;
  containerName?: string;
}

interface Row {
  planId: string;
  title: string;
  status: string;
  done: boolean;
  overdue: boolean;
  blocked: boolean;
  start?: string;
  end?: string;
  containerName?: string;
}

const str = (v: unknown): string | undefined => (typeof v === "string" && v !== "" ? v : undefined);

function rowsOf(view: GanttGatewayView): Row[] {
  const raw = Array.isArray(view.items) && view.items.length > 0 ? view.items : (view.plans ?? []);
  return raw.map((entry, i) => {
    const p = (entry ?? {}) as GanttGatewayItem;
    const status = str(p.status) ?? str(p.state) ?? "todo";
    const done = Boolean(p.done ?? status === "done");
    return {
      planId: str(p.planId) ?? str(p.id) ?? str(p.uid) ?? `item-${i}`,
      title: str(p.title) ?? str(p.label) ?? str(p.name) ?? "（未命名）",
      status,
      done,
      overdue: Boolean(p.overdue ?? status === "overdue"),
      blocked: Boolean(p.blocked),
      start: str(p.start) ?? str(p.startDate),
      end: str(p.end) ?? str(p.due) ?? str(p.dueDate),
      containerName: str(p.containerName),
    };
  });
}

function statusText(row: Row): string {
  if (row.done) return "已完成";
  if (row.overdue) return "已逾期";
  if (row.blocked) return "等前置";
  return STATUS_TEXT[row.status] ?? "未开始";
}

/** 条形/里程碑配色：已完成灰、逾期暖橙、等前置淡绿虚线、其余墨绿 */
function dotClass(row: Row): string {
  if (row.done) return "bg-ink3/50";
  if (row.overdue) return "bg-warm";
  if (row.blocked) return "bg-accent/40";
  return "bg-accent";
}

/**
 * 甘特图页：读网关 `/api/plans/gantt`（RTC 给出日期窗口与 items）。
 * 口径：日期算术与窗口裁剪全在服务端，前端只按后端返回只读渲染，不做任何日期换算。
 */
export function Gantt() {
  const [weeks, setWeeks] = useState(4);
  const [offset, setOffset] = useState(0);
  const [view, setView] = useState<GanttGatewayView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [hideDone, setHideDone] = useState(false);
  const [pickedId, setPickedId] = useState<string | null>(null);

  const load = useCallback(
    async (signal?: AbortSignal) => {
      try {
        const tz = browserTzOffsetMinutes();
        setView(
          await request<GanttGatewayView>(`/api/plans/gantt?tz=${tz}&offset=${offset}&weeks=${weeks}`, { signal }),
        );
        setError(null);
      } catch (e) {
        if (!isRequestAborted(e)) setError(seamErrorText(e));
      }
    },
    [offset, weeks],
  );

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);

  // 切窗口 / 切周数后旧选中的条目可能已不在本段，直接收掉
  useEffect(() => {
    setPickedId(null);
  }, [offset, weeks]);

  const rows = useMemo(() => rowsOf(view ?? { date: "", offset: 0, weeks: 0 }), [view]);
  const visibleRows = useMemo(() => (hideDone ? rows.filter((r) => !r.done) : rows), [rows, hideDone]);
  const groups = useMemo(() => {
    const buckets = new Map<string, Row[]>();
    for (const row of visibleRows) {
      const name = row.containerName ?? "未分组";
      const bucket = buckets.get(name) ?? [];
      bucket.push(row);
      buckets.set(name, bucket);
    }
    return [...buckets].map(([name, items]) => ({ id: name, name, rows: items }));
  }, [visibleRows]);
  const unscheduled = useMemo(
    () => visibleRows.filter((r) => r.start === undefined && r.end === undefined),
    [visibleRows],
  );
  const picked = useMemo(() => rows.find((r) => r.planId === pickedId) ?? null, [rows, pickedId]);

  if (view === null) {
    return <div className="mx-auto max-w-2xl px-4 py-16 text-center text-sm text-ink3">{error ?? "读取中…"}</div>;
  }

  return (
    <div className="mx-auto max-w-2xl px-4 py-6">
      <header className="mb-4 flex items-end justify-between">
        <div>
          <div className="text-xs text-ink3">把计划摊到时间轴上</div>
          <h1 className="text-2xl font-semibold tracking-tight text-ink">甘特图</h1>
        </div>
        <div className="num text-[13px] text-ink3">本段 {rows.length} 件</div>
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
          {view.date} · {view.weeks} 周 · 偏移 {view.offset} 天{view.rtc?.code !== undefined && ` · ${view.rtc.code}`}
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
        {groups.length === 0 && (
          <div className="px-4 py-10 text-center">
            <p className="text-sm text-ink2">本段没有可显示的计划</p>
            <p className="mt-1 text-xs text-ink3">切到相邻时段看看，或给计划补上开始 / 截止日期</p>
          </div>
        )}

        {groups.map((group) => (
          <div key={group.id} className="mt-2 first:mt-0">
            <div className="flex items-center gap-2 py-1.5">
              <span
                className="h-2 w-2 shrink-0 rounded-full"
                style={{ background: group.id === "未分组" ? "var(--ink-3)" : catColor(group.name) }}
              />
              <span className="truncate text-[13px] font-semibold text-ink2">{group.name}</span>
              <span className="num text-[11px] text-ink3">{group.rows.length}</span>
              <span className="h-px flex-1 bg-line" />
            </div>

            {group.rows.map((row) => {
              const isPicked = pickedId === row.planId;
              const range =
                row.start !== undefined && row.end !== undefined
                  ? row.start === row.end
                    ? row.start
                    : `${row.start} → ${row.end}`
                  : (row.start ?? row.end ?? "未排期");
              return (
                <button
                  key={row.planId}
                  type="button"
                  onClick={() => setPickedId(isPicked ? null : row.planId)}
                  title={`${row.title} · ${range} · ${statusText(row)}`}
                  aria-label={`${row.title}，${range}，${statusText(row)}`}
                  className={`flex w-full items-center gap-2 border-t border-line/60 py-2 text-left transition hover:bg-surface2/60 ${
                    isPicked ? "bg-surface2" : ""
                  }`}
                >
                  <span className={`h-2 w-2 shrink-0 rounded-full ${dotClass(row)}`} />
                  <span
                    className={`min-w-0 flex-1 truncate text-[13px] ${
                      row.done ? "text-ink3 line-through" : row.overdue ? "text-warm" : "text-ink"
                    }`}
                  >
                    {row.title}
                  </span>
                  <span className="num shrink-0 text-[11px] text-ink3">{range}</span>
                  <span
                    className={`shrink-0 text-[11px] ${
                      row.done ? "text-ink3" : row.overdue ? "text-warm" : "text-accent"
                    }`}
                  >
                    {statusText(row)}
                  </span>
                </button>
              );
            })}
          </div>
        ))}

        {/* 图例 */}
        <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-1 border-t border-line pt-2.5 text-[11px] text-ink3">
          <span className="flex items-center gap-1.5">
            <span className="h-2 w-2 rounded-full bg-accent" />
            计划
          </span>
          <span className="flex items-center gap-1.5">
            <span className="h-2 w-2 rounded-full bg-warm" />
            已逾期
          </span>
          <span className="flex items-center gap-1.5">
            <span className="h-2 w-2 rounded-full bg-ink3/50" />
            已完成
          </span>
          <span className="flex items-center gap-1.5">
            <span className="h-2 w-2 rounded-full bg-accent/40" />
            等前置
          </span>
        </div>
      </section>

      {picked !== null && (
        <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-1 rounded-xl border border-line bg-surface2 px-4 py-3 text-sm">
          <span className="font-medium text-ink">{picked.title}</span>
          {picked.containerName !== undefined && <span className="text-xs text-ink3">{picked.containerName}</span>}
          <span className="num text-xs text-ink2">
            {picked.start !== undefined || picked.end !== undefined
              ? `${picked.start ?? "—"} → ${picked.end ?? "—"}`
              : "未排期"}
          </span>
          <span className={`text-xs ${picked.done ? "text-ink3" : picked.overdue ? "text-warm" : "text-accent"}`}>
            {statusText(picked)}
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

      {unscheduled.length > 0 && (
        <section className="mt-6">
          <div className="mb-2 flex items-center gap-3">
            <span className="text-[13px] font-semibold text-ink2">未排期</span>
            <span className="h-px flex-1 bg-line" />
            <span className="num text-[11px] text-ink3">{unscheduled.length}</span>
          </div>
          <div className="rounded-xl border border-line bg-surface px-4 py-1">
            {unscheduled.map((p) => (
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
        日期窗口与排期由网关经 RTC 给出，本页只读渲染；改期请到计划行或对话里改。
      </p>
    </div>
  );
}
