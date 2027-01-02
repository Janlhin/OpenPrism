// 周对周对照图（2027-01 设计系统）：分类成对横条（本周 accent / 上周 surface2）+ 横轴刻度 + hover 读数
import { useState } from "react";
import { fmtValue, niceTicks, useContainerWidth } from "./utils";

export interface WeekCompareItem {
  category: string;
  thisWeek: number;
  lastWeek: number;
  deltaPct: number | null;
}

const ROW_H = 44;

export function WeekCompareChart({ data }: { data: WeekCompareItem[] }) {
  const [ref, width] = useContainerWidth(520);
  const [hover, setHover] = useState<number | null>(null);

  if (data.length === 0) return null;

  const pad = { top: 6, right: 16, bottom: 26, left: 76 };
  const plotW = Math.max(80, width - pad.left - pad.right);
  const plotH = data.length * ROW_H;
  const height = pad.top + plotH + pad.bottom;
  const maxValue = Math.max(1, ...data.map((d) => Math.max(d.thisWeek, d.lastWeek)));
  const ticks = niceTicks(maxValue, 4);
  const top = ticks[ticks.length - 1] ?? 1;
  const xOf = (v: number) => pad.left + (Math.max(0, Math.min(top, v)) / top) * plotW;
  const activeIndex = hover ?? 0;
  const active = data[activeIndex]!;

  const shortName = (name: string) => (name.length > 5 ? `${name.slice(0, 5)}…` : name);
  const deltaText = (d: WeekCompareItem) =>
    d.deltaPct === null ? "新增" : `${d.deltaPct > 0 ? "+" : ""}${d.deltaPct}%`;

  return (
    <div ref={ref} className="min-w-0">
      <div className="mb-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-ink2" aria-live="polite">
        <span className="font-medium text-ink">{active.category}</span>
        <span className="num">本周 {fmtValue(active.thisWeek, "笔")}</span>
        <span className="num">上周 {fmtValue(active.lastWeek, "笔")}</span>
        <span
          className="num font-medium"
          style={{ color: active.deltaPct !== null && active.deltaPct < 0 ? "var(--warm)" : "var(--accent)" }}
        >
          {deltaText(active)}
        </span>
      </div>
      <div className="mb-1.5 flex items-center gap-3 text-xs text-ink3">
        <span className="inline-flex items-center gap-1.5">
          <span className="inline-block h-2 w-2.5 rounded-sm bg-accent" aria-hidden="true" />
          本周
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span className="inline-block h-2 w-2.5 rounded-sm bg-surface2 ring-1 ring-line" aria-hidden="true" />
          上周
        </span>
      </div>
      <svg
        width={width}
        height={height}
        viewBox={`0 0 ${width} ${height}`}
        role="group"
        aria-label="本周与上周各分类记录数对照"
        className="block w-full select-none overflow-visible"
        onMouseLeave={() => setHover(null)}
      >
        {/* 横轴网格与刻度 */}
        {ticks.map((t) => {
          const x = xOf(t);
          return (
            <g key={t}>
              <line
                x1={x}
                y1={pad.top}
                x2={x}
                y2={pad.top + plotH}
                stroke="var(--line)"
                strokeWidth="1"
                strokeDasharray={t === 0 ? undefined : "3 4"}
              />
              <text x={x} y={height - 8} textAnchor="middle" fontSize="12" fill="var(--ink-3)" className="num">
                {t}
              </text>
            </g>
          );
        })}

        {data.map((d, i) => {
          const y0 = pad.top + i * ROW_H;
          const isActive = i === activeIndex;
          return (
            <g key={d.category}>
              {isActive && (
                <rect x="0" y={y0 + 1} width={width} height={ROW_H - 2} rx="8" fill="var(--surface-2)" opacity="0.65" />
              )}
              <text x={pad.left - 8} y={y0 + 24} textAnchor="end" fontSize="12" fill="var(--ink-2)">
                {shortName(d.category)}
              </text>
              <rect
                x={pad.left}
                y={y0 + 9}
                width={Math.max(0, xOf(d.thisWeek) - pad.left)}
                height={10}
                rx="4"
                fill="var(--accent)"
                opacity={isActive ? 1 : 0.75}
              />
              <rect
                x={pad.left}
                y={y0 + 23}
                width={Math.max(0, xOf(d.lastWeek) - pad.left)}
                height={10}
                rx="4"
                fill="var(--surface-2)"
                stroke="var(--line)"
                strokeWidth="1"
              />
              <rect
                x={pad.left}
                y={y0}
                width={plotW}
                height={ROW_H}
                fill="transparent"
                tabIndex={0}
                role="button"
                aria-label={`${d.category}：本周 ${d.thisWeek} 笔，上周 ${d.lastWeek} 笔，${deltaText(d)}`}
                onMouseEnter={() => setHover(i)}
                onFocus={() => setHover(i)}
                onBlur={() => setHover(null)}
              />
            </g>
          );
        })}
      </svg>
    </div>
  );
}
