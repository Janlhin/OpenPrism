import { useEffect, useState } from "react";
import { api4, type ProgressLoose } from "../api";
import { WeekCompareChart } from "../charts/WeekCompareChart";
import { Card, CardHeader, EmptyState, Page, PageGrid, PageHeader, Skeleton } from "../components/ui";

/** 成长页（B4 升级）：指标带基准 + 行为模式（目标进度区随目标层级 2026-09-30 下线移除） */
export function Progress() {
  const [view, setView] = useState<ProgressLoose | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    void api4
      .progress()
      .then(setView)
      .catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)));
  }, []);

  if (!view) {
    return (
      <Page>
        <PageHeader eyebrow="复利向前 · 指标带基准，结论替你算好" title="成长" />
        {error !== null ? (
          <EmptyState tone="error" title="成长数据加载失败" hint={error} />
        ) : (
          <div
            aria-busy="true"
            aria-label="成长数据加载中"
            className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_320px] lg:gap-8"
          >
            <div className="space-y-5">
              <Card>
                <Skeleton className="h-4 w-40" />
                <Skeleton className="mt-3 h-16 w-full" />
              </Card>
              <Card>
                <Skeleton className="h-4 w-32" />
                <Skeleton className="mt-4 h-48 w-full" />
              </Card>
            </div>
            <Card>
              <Skeleton className="h-4 w-36" />
              <Skeleton className="mt-3 h-3 w-full" />
              <Skeleton className="mt-2 h-3 w-2/3" />
            </Card>
          </div>
        )}
      </Page>
    );
  }

  const ratePct = Math.round(view.completion.rate * 100);
  // 近 8 周打卡基准（本周完成率的参照）
  const weekly = view.weeklyDone8w ?? [];
  const doneThisWeek = weekly.at(-1)?.done ?? 0;
  const priorAvg = weekly.length > 1 ? weekly.slice(0, -1).reduce((s, w) => s + w.done, 0) / (weekly.length - 1) : 0;
  const insights = view.insights ?? [];

  return (
    <Page>
      <PageHeader eyebrow="复利向前 · 指标带基准，结论替你算好" title="成长" />
      <PageGrid>
        <div className="min-w-0 space-y-5">
          {/* 行为模式（B4 元认知）：结论句优先于图表 */}
          <Card>
            <CardHeader title="AI 从你的记录里看到" />
            {insights.length === 0 ? (
              <EmptyState
                title="还没有可总结的规律"
                hint="多记几笔（≥5），这里会开始总结你的规律——时段、分类、坚持节奏。"
              />
            ) : (
              <ul className="space-y-1.5">
                {insights.map((text) => (
                  <li key={text} className="flex gap-2 text-sm leading-relaxed text-ink">
                    <span className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-accent" />
                    {text}
                  </li>
                ))}
              </ul>
            )}
          </Card>

          {/* 趋势对照（本周 vs 上周）：SVG 成对横条，与盘面/热力图同一套图表语言 */}
          <Card>
            <CardHeader title="本周 vs 上周" hint="环比变化（笔数），向上 = 在变好" />
            {view.weekOverWeek.length === 0 ? (
              <EmptyState title="本周还没有记录" hint="记一笔或完成一次打卡，这里就会出现本周与上周的对照。" />
            ) : (
              <WeekCompareChart data={view.weekOverWeek} />
            )}
          </Card>
        </div>

        <aside className="min-w-0 space-y-5">
          {/* 完成率（本期计划）+ 周均基准 */}
          <Card>
            <CardHeader title="本周计划完成率" />
            <p className="text-xs text-ink3">
              本周期 {view.completion.total} 项，完成 {view.completion.done} 项
              {priorAvg > 0 ? ` · 近 8 周周均打卡 ${priorAvg.toFixed(1)} 次（本周已 ${doneThisWeek} 次）` : ""}
            </p>
            <div className="mt-3 flex items-center gap-3">
              <div
                className="h-3 flex-1 overflow-hidden rounded-full bg-surface2"
                role="progressbar"
                aria-label="本周计划完成率"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={ratePct}
              >
                <div className="num h-full rounded-full bg-accent transition-all" style={{ width: `${ratePct}%` }} />
              </div>
              <span className="num text-sm font-semibold text-ink">{ratePct}%</span>
            </div>
            {view.completion.total === 0 && (
              <p className="mt-2 text-xs text-ink2">还没有计划——直接跟助手说一句，它会帮你建好。</p>
            )}
          </Card>
        </aside>
      </PageGrid>
    </Page>
  );
}
