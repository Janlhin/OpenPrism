// #373 图表悬停确定性验证：几何只随数据/尺寸变化，50 次悬停扫过不触发 niceTicks/smoothLinePath。
import { describe, expect, it, vi } from "vitest";

const spies = vi.hoisted(() => ({ niceTicks: vi.fn(), smoothLinePath: vi.fn() }));
vi.mock("./utils", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./utils")>();
  spies.niceTicks.mockImplementation(actual.niceTicks);
  spies.smoothLinePath.mockImplementation(actual.smoothLinePath);
  return { ...actual, niceTicks: spies.niceTicks, smoothLinePath: spies.smoothLinePath };
});

import { hoverIndexFromFraction, paceGeometry, signalGeometry } from "./geometry";

const signal365 = Array.from({ length: 365 }, (_, i) => ({
  date: `2026-${String(Math.floor(i / 31) + 1).padStart(2, "0")}-${String((i % 31) + 1).padStart(2, "0")}`,
  value: 100 + ((i * 37) % 900),
  count: i % 7 === 0 ? 0 : 1 + (i % 5),
  ma7: i < 6 ? null : 100 + (i % 89) * 7,
  isOutlier: i % 53 === 0,
}));

const pace365 = Array.from({ length: 365 }, (_, i) => ({
  label: `D${i + 1}`,
  current: i % 11 === 0 ? null : i * 3,
  previous: i * 2.5,
  ideal: i * 3.2,
}));

describe("图表悬停零几何重算", () => {
  it("365 点信号趋势图扫过 50 个日期，niceTicks/smoothLinePath 零新增调用", () => {
    spies.niceTicks.mockClear();
    spies.smoothLinePath.mockClear();
    const geom = signalGeometry(signal365, "gauge", 800, 190);
    expect(spies.niceTicks.mock.calls.length).toBeGreaterThan(0);
    expect(spies.smoothLinePath.mock.calls.length).toBeGreaterThan(0);
    expect(geom.ticks.length).toBeGreaterThan(1);
    expect(geom.maPath.startsWith("M ")).toBe(true);
    const ticksCalls = spies.niceTicks.mock.calls.length;
    const smoothCalls = spies.smoothLinePath.mock.calls.length;

    for (let step = 0; step < 50; step += 1) {
      const idx = 7 * step;
      const fraction = (idx + 0.5) / signal365.length;
      expect(hoverIndexFromFraction(fraction, signal365.length)).toBe(idx);
      expect(signal365[hoverIndexFromFraction(fraction, signal365.length)]!.date).toBe(signal365[idx]!.date);
    }
    expect(spies.niceTicks.mock.calls.length).toBe(ticksCalls);
    expect(spies.smoothLinePath.mock.calls.length).toBe(smoothCalls);
  });

  it("365 点累计面积图扫过 50 个日期，niceTicks/smoothLinePath 零新增调用", () => {
    spies.niceTicks.mockClear();
    spies.smoothLinePath.mockClear();
    const geom = paceGeometry(pace365, 800, 190);
    expect(spies.niceTicks.mock.calls.length).toBeGreaterThan(0);
    expect(spies.smoothLinePath.mock.calls.length).toBe(2);
    expect(geom.curLine.startsWith("M ")).toBe(true);
    expect(geom.prevLine.startsWith("M ")).toBe(true);
    expect(geom.defaultIdx).toBe(pace365.filter((d) => d.current !== null).length - 1);
    const ticksCalls = spies.niceTicks.mock.calls.length;
    const smoothCalls = spies.smoothLinePath.mock.calls.length;

    for (let step = 0; step < 50; step += 1) {
      const idx = 7 * step;
      const fraction = (idx + 0.5) / pace365.length;
      expect(hoverIndexFromFraction(fraction, pace365.length)).toBe(idx);
      expect(pace365[hoverIndexFromFraction(fraction, pace365.length)]!.label).toBe(pace365[idx]!.label);
    }
    expect(spies.niceTicks.mock.calls.length).toBe(ticksCalls);
    expect(spies.smoothLinePath.mock.calls.length).toBe(smoothCalls);
  });

  it("槽位边界与越界比例落到正确且被夹取的索引", () => {
    expect(hoverIndexFromFraction(0, 365)).toBe(0);
    expect(hoverIndexFromFraction(1 / 365, 365)).toBe(1);
    expect(hoverIndexFromFraction(0.999, 365)).toBe(364);
    expect(hoverIndexFromFraction(-0.2, 365)).toBe(0);
    expect(hoverIndexFromFraction(1.5, 365)).toBe(364);
    expect(hoverIndexFromFraction(0.5, 1)).toBe(0);
  });
});
