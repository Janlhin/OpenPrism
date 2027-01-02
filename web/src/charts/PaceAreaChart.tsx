// 累计进度面积图（本期 vs 上期同进度 vs 匀速基准）：支持 hover 十字线与移动端点击选中

import { useId, useMemo, useRef, useState } from "react";
import { hoverIndexFromFraction, paceGeometry } from "./geometry";
import { fmtCompact, fmtValue, useContainerWidth } from "./utils";

export interface PaceAreaPoint {
  label: string;
  current: number | null;
  previous: number;
  ideal: number;
}

export function PaceAreaChart({
  data,
  unit,
  currentLabel = "本期累计",
  previousLabel = "上期累计",
  height = 190,
}: {
  data: PaceAreaPoint[];
  unit?: string;
  currentLabel?: string;
  previousLabel?: string;
  height?: number;
}) {
  const [ref, width] = useContainerWidth(480);
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  // 记录点击取消的槽位：指针停在同一槽位内不再恢复悬停，与逐点 mouseEnter 语义一致
  const suppressed = useRef<number | null>(null);
  const gradId = useId();
  const geom = useMemo(() => paceGeometry(data, width, height), [data, width, height]);

  // 静态层与悬停态解耦：悬停提交跳过全部几何与折线/面积/刻度节点协调
  const staticLayer = useMemo(() => {
    const { pad, ticks, xOf, yOf, idealLine, prevLine, curArea, curLine, labelStep } = geom;
    return (
      <g>
        <defs>
          <linearGradient id={gradId} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="var(--accent)" stopOpacity="0.22" />
            <stop offset="100%" stopColor="var(--accent)" stopOpacity="0.02" />
          </linearGradient>
        </defs>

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

        {idealLine && data[0]!.ideal >= 0 && data[data.length - 1]!.ideal > 0 && (
          <path d={idealLine} fill="none" stroke="var(--warm)" strokeWidth="1" strokeDasharray="3 4" opacity="0.55" />
        )}
        <path d={prevLine} fill="none" stroke="var(--ink-3)" strokeWidth="1.5" strokeDasharray="4 4" opacity="0.85" />
        {curArea && <path d={curArea} fill={`url(#${gradId})`} />}
        {curLine && <path d={curLine} fill="none" stroke="var(--accent)" strokeWidth="2.2" strokeLinecap="round" />}

        {data.map((d, i) => {
          const showLabel = i % labelStep === 0 || i === data.length - 1;
          return showLabel ? (
            <text
              key={`${d.label}-${i}`}
              x={xOf(i)}
              y={height - 8}
              textAnchor="middle"
              fontSize="10"
              fill="var(--ink-3)"
              className="tabular-nums"
            >
              {d.label}
            </text>
          ) : null;
        })}
      </g>
    );
  }, [geom, data, width, height, gradId]);

  if (data.length === 0) {
    return <div className="py-6 text-center text-xs text-[var(--ink-3)]">暂无累计数据</div>;
  }

  const { pad, plotW, plotH, slotW, baseLineY, xOf, yOf, defaultIdx } = geom;
  const activeIdx = hoverIdx !== null && hoverIdx < data.length ? hoverIdx : defaultIdx;
  const active = data[activeIdx]!;

  const hoverIndexAt = (e: React.PointerEvent<SVGRectElement> | React.MouseEvent<SVGRectElement>) => {
    const box = e.currentTarget.getBoundingClientRect();
    return hoverIndexFromFraction((e.clientX - box.left) / box.width, data.length);
  };

  return (
    <div ref={ref} className="min-w-0">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2 text-[11px] tabular-nums">
        <div className="flex flex-wrap items-center gap-3">
          <span className="inline-flex items-center gap-1.5 text-[var(--ink-2)]">
            <span className="inline-block h-2 w-2 rounded-full bg-[var(--accent)]" />
            {currentLabel}：{active.current !== null ? fmtValue(active.current, unit) : "—"}
          </span>
          <span className="inline-flex items-center gap-1.5 text-[var(--ink-3)]">
            <span className="inline-block h-0.5 w-3 border-t border-dashed border-[var(--ink-3)]" />
            {previousLabel}：{fmtValue(active.previous, unit)}
          </span>
        </div>
        <span className="text-[var(--ink-3)]">{active.label}</span>
      </div>
      <svg
        width={width}
        height={height}
        viewBox={`0 0 ${width} ${height}`}
        className="block w-full select-none overflow-visible"
        onMouseLeave={() => {
          setHoverIdx(null);
          suppressed.current = null;
        }}
      >
        {staticLayer}

        {hoverIdx !== null && (
          <line
            x1={xOf(hoverIdx)}
            y1={pad.top}
            x2={xOf(hoverIdx)}
            y2={baseLineY}
            stroke="var(--line)"
            strokeWidth="1"
            strokeDasharray="2 2"
          />
        )}

        {active.current !== null && (
          <circle
            cx={xOf(activeIdx)}
            cy={yOf(active.current)}
            r="4"
            fill="var(--accent)"
            stroke="var(--surface)"
            strokeWidth="2"
          />
        )}
        <circle
          cx={xOf(activeIdx)}
          cy={yOf(active.previous)}
          r="3"
          fill="var(--surface)"
          stroke="var(--ink-3)"
          strokeWidth="1.5"
        />

        <rect
          x={pad.left - slotW / 2}
          y={pad.top}
          width={plotW + slotW}
          height={plotH}
          fill="transparent"
          onPointerMove={(e) => {
            const idx = hoverIndexAt(e);
            if (suppressed.current !== null && suppressed.current !== idx) suppressed.current = null;
            if (suppressed.current !== idx) setHoverIdx(idx);
          }}
          onClick={(e) => {
            const idx = hoverIndexAt(e);
            suppressed.current = hoverIdx === idx ? idx : null;
            setHoverIdx(hoverIdx === idx ? null : idx);
          }}
        />
      </svg>
    </div>
  );
}
