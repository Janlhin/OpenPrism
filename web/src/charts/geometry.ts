// 图表几何计算（#373）：与悬停态解耦，仅在 (data, width, height, mode) 变化时重算

import { niceTicks, smoothLinePath } from "./utils";

/** 命中层内水平比例 [0,1] 换算为数据槽索引，与逐点命中层等价 */
export function hoverIndexFromFraction(fraction: number, count: number): number {
  return Math.max(0, Math.min(count - 1, Math.floor(fraction * count)));
}

export interface SignalGeometry {
  pad: { top: number; right: number; bottom: number; left: number };
  plotW: number;
  plotH: number;
  slotW: number;
  barW: number;
  ticks: number[];
  xOf: (i: number) => number;
  yOf: (v: number) => number;
  maPath: string;
  labelStep: number;
}

export function signalGeometry(
  data: Array<{ value: number; count: number; ma7: number | null }>,
  mode: "cumulative" | "gauge" | "count",
  width: number,
  height: number,
): SignalGeometry {
  const pad = { top: 18, right: 14, bottom: 26, left: 42 };
  const plotW = Math.max(80, width - pad.left - pad.right);
  const plotH = Math.max(60, height - pad.top - pad.bottom);
  const vals = data.filter((d) => d.count > 0 || mode !== "gauge").map((d) => d.value);
  const rawMax = Math.max(1, ...vals, ...data.map((d) => d.ma7 ?? 0));
  const rawMin = mode === "gauge" && vals.length > 0 ? Math.min(...vals) : Math.min(0, ...vals);
  const minY =
    mode === "gauge" ? (rawMin > 0 ? Math.max(0, Math.floor(rawMin * 0.96)) : Math.floor(rawMin * 1.05)) : rawMin;
  const span = Math.max(1, rawMax - minY);
  const ticks = niceTicks(span, 3).map((t) => Math.round((t + minY) * 100) / 100);
  const maxY = ticks[ticks.length - 1] ?? minY + span;
  const xOf = (i: number) => pad.left + ((i + 0.5) / Math.max(1, data.length)) * plotW;
  const yOf = (v: number) =>
    pad.top + plotH - (Math.max(0, Math.min(maxY - minY, v - minY)) / Math.max(0.001, maxY - minY)) * plotH;
  const barW = Math.max(2, Math.min(18, (plotW / Math.max(1, data.length)) * 0.62));
  const maPts = data
    .map((d, i) => (d.ma7 !== null ? { x: xOf(i), y: yOf(d.ma7) } : null))
    .filter((p): p is { x: number; y: number } => p !== null);
  return {
    pad,
    plotW,
    plotH,
    slotW: plotW / Math.max(1, data.length),
    barW,
    ticks,
    xOf,
    yOf,
    maPath: smoothLinePath(maPts),
    labelStep: Math.max(1, Math.ceil(data.length / 6)),
  };
}

export interface PaceGeometry {
  pad: { top: number; right: number; bottom: number; left: number };
  plotW: number;
  plotH: number;
  slotW: number;
  baseLineY: number;
  ticks: number[];
  xOf: (i: number) => number;
  yOf: (v: number) => number;
  idealLine: string;
  prevLine: string;
  curArea: string;
  curLine: string;
  defaultIdx: number;
  labelStep: number;
}

export function paceGeometry(
  data: Array<{ current: number | null; previous: number; ideal: number }>,
  width: number,
  height: number,
): PaceGeometry {
  const pad = { top: 16, right: 14, bottom: 26, left: 42 };
  const plotW = Math.max(80, width - pad.left - pad.right);
  const plotH = Math.max(60, height - pad.top - pad.bottom);
  const allVals = data.flatMap((d) => [d.current ?? 0, d.previous, d.ideal]);
  const rawMin = Math.min(0, ...allVals);
  const rawMax = Math.max(rawMin + 1, ...allVals);
  const span = Math.max(1, rawMax - rawMin);
  const ticks = niceTicks(span, 3).map((t) => Math.round((t + rawMin) * 100) / 100);
  const maxY = ticks[ticks.length - 1] ?? rawMax;
  const xOf = (i: number) => pad.left + (data.length === 1 ? plotW / 2 : (i / (data.length - 1)) * plotW);
  const yOf = (v: number) => pad.top + plotH - ((v - rawMin) / Math.max(0.001, maxY - rawMin)) * plotH;
  const curPts = data
    .map((d, i) => (d.current !== null ? { x: xOf(i), y: yOf(d.current) } : null))
    .filter((p): p is { x: number; y: number } => p !== null);
  const prevPts = data.map((d, i) => ({ x: xOf(i), y: yOf(d.previous) }));
  const idealPts = data.map((d, i) => ({ x: xOf(i), y: yOf(d.ideal) }));
  const curLine = smoothLinePath(curPts);
  const prevLine = smoothLinePath(prevPts);
  const idealLine =
    idealPts.length >= 2
      ? `M ${idealPts[0]!.x.toFixed(1)} ${idealPts[0]!.y.toFixed(1)} L ${idealPts[idealPts.length - 1]!.x.toFixed(1)} ${idealPts[idealPts.length - 1]!.y.toFixed(1)}`
      : "";
  const baseLineY = pad.top + plotH;
  const curArea =
    curPts.length >= 2
      ? `${curLine} L ${curPts[curPts.length - 1]!.x.toFixed(1)} ${baseLineY.toFixed(1)} L ${curPts[0]!.x.toFixed(1)} ${baseLineY.toFixed(1)} Z`
      : "";
  return {
    pad,
    plotW,
    plotH,
    slotW: data.length === 1 ? plotW : plotW / (data.length - 1),
    baseLineY,
    ticks,
    xOf,
    yOf,
    idealLine,
    prevLine,
    curArea,
    curLine,
    defaultIdx: curPts.length > 0 ? curPts.length - 1 : 0,
    labelStep: Math.max(1, Math.ceil(data.length / 7)),
  };
}
