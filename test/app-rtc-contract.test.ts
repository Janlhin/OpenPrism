// RTC 契约层单测：expectFires 算术、非法间隔 / 起止倒挂、窗口重叠、dateTypes 为空、正常 routine 通过。

import { describe, expect, it } from "vitest";
import {
  expectedFires,
  validateAlarmWindow,
  validateRoutine,
  type AlarmWindow,
  type RtcRoutine,
} from "../src/app/rtc/contract";

function makeRoutine(over: Partial<RtcRoutine> = {}): RtcRoutine {
  return {
    id: "r1",
    uid: "u1",
    title: "测试时刻表",
    tzOffsetMinutes: 480,
    dateTypes: ["workday"],
    alarmWindows: [{ label: "早起", start: "08:00", end: "08:30", everyMinutes: 15, expectFires: 2 }],
    skipDates: [],
    disabled: false,
    deliverMode: "deterministic",
    channel: "inapp",
    enabled: true,
    ...over,
  };
}

function makeWindow(over: Partial<AlarmWindow> = {}): AlarmWindow {
  return { label: "窗口", start: "08:00", end: "08:30", everyMinutes: 15, expectFires: 2, ...over };
}

describe("expectedFires 算术", () => {
  it("ceil((end-start)/every)，最小 1", () => {
    expect(expectedFires("08:00", "08:30", 15)).toBe(2); // 30 分钟 / 15 = 2
    expect(expectedFires("08:00", "08:20", 15)).toBe(2); // 20/15 向上取整 = 2
    expect(expectedFires("08:00", "08:05", 15)).toBe(1); // 不足一个间隔按 1 次
    expect(expectedFires("08:00", "09:00", 30)).toBe(2);
  });
});

describe("validateAlarmWindow 单窗口校验", () => {
  it("expectFires 与算术不符时拒绝，并在 fix 里给出正确值", () => {
    const issues = validateAlarmWindow(makeWindow({ expectFires: 99 }));
    const mismatch = issues.find((i) => i.code === "expect_fires_mismatch");
    expect(mismatch).toBeTruthy();
    expect(mismatch?.fix).toBe("应为 2 次");
  });

  it("everyMinutes 小于 1 拒绝", () => {
    const issues = validateAlarmWindow(makeWindow({ everyMinutes: 0 }));
    expect(issues.some((i) => i.code === "every_minutes_too_small")).toBe(true);
  });

  it("start >= end 拒绝（本片不支持跨午夜）", () => {
    const issues = validateAlarmWindow(makeWindow({ start: "23:30", end: "00:30" }));
    expect(issues.some((i) => i.code === "start_after_end")).toBe(true);
  });
});

describe("validateRoutine 整条校验", () => {
  it("同一 routine 内窗口重叠：message 指出哪两个 label 重叠", () => {
    const routine = makeRoutine({
      alarmWindows: [
        { label: "早起", start: "08:00", end: "08:30", everyMinutes: 15, expectFires: 2 },
        { label: "晨间", start: "08:20", end: "09:00", everyMinutes: 20, expectFires: 3 },
      ],
    });
    const { ok, issues } = validateRoutine(routine);
    expect(ok).toBe(false);
    const overlap = issues.find((i) => i.code === "overlap");
    expect(overlap?.message).toContain("早起");
    expect(overlap?.message).toContain("晨间");
  });

  it("dateTypes 为空拒绝", () => {
    const { ok, issues } = validateRoutine(makeRoutine({ dateTypes: [] }));
    expect(ok).toBe(false);
    expect(issues.some((i) => i.code === "date_types_empty")).toBe(true);
  });

  it("正常 routine 通过", () => {
    const { ok, issues } = validateRoutine(makeRoutine());
    expect(ok).toBe(true);
    expect(issues).toEqual([]);
  });
});
