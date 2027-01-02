// 信号趋势图（日粒度柱/点 + 7 日均线 MA7 + 异常峰值标注）

import { useMemo, useRef, useState } from "react";
import { hoverIndexFromFraction, signalGeometry } from "./geometry";
import { fmtCompact, fmtValue, useContainerWidth } from "./utils";

export interface SignalChartPoint {
  date: string;
  value: number;
  count: number;
  ma7: number | null;
  isOutlier: boolean;
  topNote?: string;
}

export function SignalTrendChart({
  data,
  mode,
  unit,
  height = 190,
}: {
  data: SignalChartPoint[];
  mode: "cumulative" | "gauge" | "count";
  unit?: string;
  height?: number;
}) {
  const [ref, width] = useContainerWidth(480);
  const [selected, setSelected] = useState<number | null>(null);
  // 记录点击取消的槽位：指针停在同一槽位内不再恢复悬停，与逐点 mouseEnter 语义一致
  const suppressed = useRef<number | null>(null);
  const geom = useMemo(() => signalGeometry(data, mode, width, height), [data, mode, width, height]);

  // 静态层与悬停态解耦：悬停提交跳过全部几何与柱/线/刻度节点协调
  const staticLayer = useMemo(() => {
    const { pad, plotH, ticks, barW, xOf, yOf, maPath, labelStep } = geom;
    return (
      <g>
        {ticks.map((t) => {
          const y = yOf(t);
          return (
            <g key={t}>
              <line x1={pad.left} y1={y} x2={width - pad.right} y2={y} stroke="var(--line)" strokeWidth="1" />
              <text
                x={pad.left - 6}
                y={y + 3}
                textAnchor="end"
                fontSize="10"
                fill="var(--ink-3)"
                className="tabular-nums"
              >
                {fmtCompact(t)}
              </text>
            </g>
          );
        })}

        {mode !== "gauge" &&
          data.map((d, i) => {
            if (d.value <= 0) return null;
            const x = xOf(i);
            const y = yOf(d.value);
            const h = Math.max(1, pad.top + plotH - y);
            return (
              <rect
                key={d.date}
                x={x - barW / 2}
                y={y}
                width={barW}
                height={h}
                rx={Math.min(3, barW / 2)}
                fill={d.isOutlier ? "var(--warm)" : "var(--accent-3)"}
                stroke="none"
                strokeWidth="1"
              />
            );
          })}

        {maPath && (
          <path
            d={maPath}
            fill="none"
            stroke="var(--accent)"
            strokeWidth="2"
            strokeLinecap="round"
            opacity={mode === "gauge" ? 1 : 0.9}
          />
        )}

        {data.map((d, i) => {
          const x = xOf(i);
          const showDot = mode === "gauge" ? d.count > 0 : d.isOutlier;
          const showLabel = i % labelStep === 0 || i === data.length - 1;
          return (
            <g key={`pt-${d.date}`}>
              {showDot && (
                <circle
                  cx={x}
                  cy={yOf(d.value)}
                  r={d.isOutlier ? 4.5 : 3}
                  fill={d.isOutlier ? "var(--warm)" : "var(--surface)"}
                  stroke={d.isOutlier ? "var(--surface)" : "var(--accent)"}
                  strokeWidth="1.8"
                />
              )}
              {showLabel && (
                <text
                  x={x}
                  y={height - 8}
                  textAnchor="middle"
                  fontSize="10"
                  fill="var(--ink-3)"
                  className="tabular-nums"
                >
                  {d.date.slice(5)}
                </text>
              )}
            </g>
          );
        })}
      </g>
    );
  }, [geom, data, mode, width, height]);

  if (data.length === 0) {
    return <div className="py-8 text-center text-xs text-[var(--ink-3)]">暂无趋势数据</div>;
  }

  const { pad, plotW, plotH, barW, xOf, yOf } = geom;
  const activeIdx = selected !== null && selected < data.length ? selected : data.length - 1;
  const active = data[activeIdx]!;
  const u = mode === "count" ? "笔" : unit;
  const activeY = yOf(active.value);

  const hoverIndexAt = (e: React.PointerEvent<SVGRectElement> | React.MouseEvent<SVGRectElement>) => {
    const box = e.currentTarget.getBoundingClientRect();
    return hoverIndexFromFraction((e.clientX - box.left) / box.width, data.length);
  };

  return (
    <div ref={ref} className="min-w-0">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2 text-[11px] tabular-nums">
        <div className="flex flex-wrap items-center gap-3">
          <span className="font-medium text-[var(--ink)]">{active.date}</span>
          <span className="text-[var(--ink-2)]">{active.count === 0 ? "无记录" : fmtValue(active.value, u)}</span>
          {active.ma7 !== null && (
            <span className="inline-flex items-center gap-1 text-[var(--accent)]">
              <span className="inline-block h-0.5 w-3 bg-[var(--accent)]" />
              7日均：{fmtValue(active.ma7, u)}
            </span>
          )}
          {active.isOutlier && (
            <span className="rounded-full bg-[var(--warm-2)] px-2 py-0.5 text-[10px] font-medium text-[var(--warm)]">
              峰值异常
            </span>
          )}
        </div>
        {active.topNote && (
          <span className="max-w-[200px] truncate text-[var(--ink-3)]" title={active.topNote}>
            “{active.topNote}”
          </span>
        )}
      </div>

      <svg
        width={width}
        height={height}
        viewBox={`0 0 ${width} ${height}`}
        className="block w-full select-none overflow-visible"
      >
        {staticLayer}

        {mode !== "gauge" && active.value > 0 && (
          <rect
            x={xOf(activeIdx) - barW / 2}
            y={activeY}
            width={barW}
            height={Math.max(1, pad.top + plotH - activeY)}
            rx={Math.min(3, barW / 2)}
            fill={active.isOutlier ? "var(--warm)" : "var(--accent)"}
            stroke={active.isOutlier ? "none" : "var(--accent)"}
            strokeWidth="1"
          />
        )}
        {mode === "gauge" && active.count > 0 && !active.isOutlier && (
          <circle
            cx={xOf(activeIdx)}
            cy={activeY}
            r={4}
            fill="var(--surface)"
            stroke="var(--accent)"
            strokeWidth="1.8"
          />
        )}

        <rect
          x={pad.left}
          y={pad.top}
          width={plotW}
          height={plotH}
          fill="transparent"
          onPointerMove={(e) => {
            const idx = hoverIndexAt(e);
            if (suppressed.current !== null && suppressed.current !== idx) suppressed.current = null;
            if (suppressed.current !== idx) setSelected(idx);
          }}
          onClick={(e) => {
            const idx = hoverIndexAt(e);
            suppressed.current = selected === idx ? idx : null;
            setSelected(selected === idx ? null : idx);
          }}
        />
      </svg>
    </div>
  );
}
