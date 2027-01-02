// 日粒度趋势柱图（2027-01 设计系统）：补零值日、纵轴刻度 + 网格、30 日均线、hover / 点击 / 键盘提示
import { useState } from "react";
import { fmtCompact, fmtValue, niceTicks, useContainerWidth } from "./utils";

export interface TrendBarPoint {
  date: string;
  /** 已按量纲归一后的非负值（0 = 无值日也画基线短柱） */
  value: number;
  hasValue: boolean;
}

export function TrendBarChart({
  data,
  average,
  unit = "",
  pickedDate,
  onPick,
  averageLabel = "30 日均",
  height = 200,
  ariaLabel,
  describe,
}: {
  data: TrendBarPoint[];
  /** 基线均线（0 = 不画） */
  average: number;
  unit?: string;
  pickedDate: string | null;
  onPick: (date: string | null) => void;
  averageLabel?: string;
  height?: number;
  ariaLabel: string;
  /** 单日读数文案（如 "3 笔" / "均 72.5kg"），hover 提示与读屏共用 */
  describe: (point: TrendBarPoint) => string;
}) {
  const [ref, width] = useContainerWidth(520);
  const [hover, setHover] = useState<number | null>(null);

  if (data.length === 0) return <div className="py-8 text-center text-xs text-ink3">{ariaLabel}暂无数据</div>;

  const pad = { top: 26, right: 12, bottom: 28, left: 40 };
  const plotW = Math.max(80, width - pad.left - pad.right);
  const plotH = Math.max(60, height - pad.top - pad.bottom);
  const n = data.length;
  const maxValue = Math.max(1, ...data.map((d) => d.value), average);
  const ticks = niceTicks(maxValue, 3);
  const top = ticks[ticks.length - 1] ?? 1;
  const slot = plotW / n;
  const barW = Math.max(3, Math.min(22, slot * 0.56));

  const xOf = (i: number) => pad.left + slot * (i + 0.5);
  const yOf = (v: number) => pad.top + plotH - (Math.max(0, Math.min(top, v)) / top) * plotH;

  const pickedIndex = pickedDate === null ? -1 : data.findIndex((d) => d.date === pickedDate);
  const lastIndex = n - 1;
  const activeIndex = hover ?? (pickedIndex >= 0 ? pickedIndex : lastIndex);
  const active = data[activeIndex]!;

  // 横轴日期标签：首日 + 等距步长 + 末日，且末日与前一标签不相邻
  const step = Math.max(1, Math.ceil(n / 6));
  const labelIdx = new Set<number>([0]);
  for (let i = step; i < n - 1; i += step) {
    if (lastIndex - i >= 2 || i === lastIndex) labelIdx.add(i);
  }
  labelIdx.add(lastIndex);

  // 提示气泡：跟随当前柱，夹在绘图区内
  const tipText = describe(active);
  const tipW = Math.max(56, 14 + tipText.length * 12);
  const tipX = Math.max(pad.left, Math.min(width - pad.right - tipW, xOf(activeIndex) - tipW / 2));

  return (
    <div ref={ref} className="min-w-0">
      <div className="mb-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-ink2" aria-live="polite">
        <span className="num font-medium text-ink">{active.date}</span>
        <span className="num">{tipText}</span>
        {average > 0 && (
          <span className="num inline-flex items-center gap-1.5 text-accent">
            <span className="inline-block h-0 w-4 border-t-2 border-dashed border-accent" aria-hidden="true" />
            {averageLabel} {fmtValue(average, unit)}
          </span>
        )}
        <span className="text-ink3">悬停看每日、点击筛选下方明细</span>
      </div>
      <svg
        width={width}
        height={height}
        viewBox={`0 0 ${width} ${height}`}
        role="group"
        aria-label={ariaLabel}
        className="block w-full select-none overflow-visible"
        onMouseLeave={() => setHover(null)}
      >
        {/* 纵轴刻度 + 水平网格 */}
        {ticks.map((t) => {
          const y = yOf(t);
          return (
            <g key={t}>
              <line
                x1={pad.left}
                y1={y}
                x2={width - pad.right}
                y2={y}
                stroke="var(--line)"
                strokeWidth="1"
                strokeDasharray={t === 0 ? undefined : "3 4"}
              />
              <text x={pad.left - 6} y={y + 4} textAnchor="end" fontSize="12" fill="var(--ink-3)">
                {fmtCompact(t)}
              </text>
            </g>
          );
        })}

        {/* 30 日均线 */}
        {average > 0 && (
          <line
            x1={pad.left}
            y1={yOf(average)}
            x2={width - pad.right}
            y2={yOf(average)}
            stroke="var(--accent)"
            strokeWidth="1.5"
            strokeDasharray="5 4"
            opacity="0.8"
          />
        )}

        {/* 每日柱：零值日也画基线短柱，保证 14 天全在画布上 */}
        {data.map((d, i) => {
          const x = xOf(i);
          const isActive = i === activeIndex;
          const isPicked = i === pickedIndex;
          const h = d.hasValue && d.value > 0 ? Math.max(3, pad.top + plotH - yOf(d.value)) : 2;
          const y = pad.top + plotH - h;
          return (
            <rect
              key={d.date}
              x={x - barW / 2}
              y={y}
              width={barW}
              height={h}
              rx={Math.min(4, barW / 2)}
              fill={isPicked ? "var(--warm)" : d.hasValue && d.value > 0 ? "var(--accent)" : "var(--line-strong)"}
              opacity={d.hasValue && d.value > 0 ? (isActive || isPicked ? 1 : 0.55) : 1}
              stroke={isPicked ? "var(--warm)" : "none"}
            />
          );
        })}

        {/* 横轴日期 */}
        {data.map((d, i) =>
          labelIdx.has(i) ? (
            <text
              key={`x-${d.date}`}
              x={xOf(i)}
              y={height - 8}
              textAnchor={i === 0 ? "start" : i === lastIndex ? "end" : "middle"}
              fontSize="12"
              fill="var(--ink-3)"
            >
              {i === lastIndex ? "今天" : d.date.slice(5)}
            </text>
          ) : null,
        )}

        {/* hover / 点击提示气泡 */}
        {hover !== null && (
          <g pointerEvents="none">
            <rect
              x={tipX}
              y={Math.max(0, yOf(active.value) - 28)}
              width={tipW}
              height={22}
              rx="6"
              fill="var(--surface)"
              stroke="var(--line-strong)"
              strokeWidth="1"
            />
            <text
              x={tipX + tipW / 2}
              y={Math.max(0, yOf(active.value) - 28) + 15}
              textAnchor="middle"
              fontSize="12"
              fill="var(--ink)"
              className="num"
            >
              {tipText}
            </text>
          </g>
        )}

        {/* 交互热区：每列整高可聚焦，支持键盘 Enter/Space 选中、Esc 取消 */}
        {data.map((d, i) => (
          <rect
            key={`hit-${d.date}`}
            x={pad.left + slot * i}
            y={pad.top}
            width={slot}
            height={plotH}
            fill="transparent"
            tabIndex={0}
            role="button"
            aria-label={`${d.date} ${describe(d)}`}
            aria-pressed={i === pickedIndex}
            className="cursor-pointer"
            onMouseEnter={() => setHover(i)}
            onFocus={() => setHover(i)}
            onBlur={() => setHover(null)}
            onClick={() => onPick(i === pickedIndex ? null : d.date)}
            onKeyDown={(e) => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                onPick(i === pickedIndex ? null : d.date);
              }
              if (e.key === "Escape") onPick(null);
            }}
          />
        ))}
      </svg>
    </div>
  );
}
