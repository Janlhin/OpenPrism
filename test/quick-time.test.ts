// issue #9 · 快速添加中文时间表达解析：固定表达对拍。
// 时钟与时区全部注入：NOW 钉死 2026-12-12（周六）12:00 Asia/Shanghai，用例期望日期写死，不靠真实时钟。

import { describe, expect, it } from "vitest";
import { parseQuickTime, quickTimeFields, type QuickTimeMatch } from "../src/app/quick-time";

/** 钉死的参考时刻：2026-12-12 04:00 UTC = 上海 12:00，周六 */
const NOW = Date.UTC(2026, 11, 12, 4, 0, 0);
const SHANGHAI = { userTimezone: "Asia/Shanghai", userOffsetMinutes: null };

function parse(title: string, now: number = NOW, ctx = SHANGHAI): QuickTimeMatch | null {
  return parseQuickTime(title, now, ctx);
}

describe("日期锚点（2026-12-12 周六）", () => {
  it("明天下午三点开会 → 计划做 2026-12-13 15:00", () => {
    const m = parse("明天下午三点开会");
    expect(m).not.toBeNull();
    expect(m!.field).toBe("scheduled");
    expect(m!.date).toBe("2026-12-13");
    expect(m!.time).toBe("15:00");
    expect(m!.fragment).toContain("明天");
    expect(m!.fragment).toContain("下午三点");
    expect(m!.reason).toContain("计划做");
  });

  it("下周三交报告 → 计划做 2026-12-16（周六已过本周三，下周三即下周周三），无钟点", () => {
    const m = parse("下周三交报告");
    expect(m!.field).toBe("scheduled");
    expect(m!.date).toBe("2026-12-16");
    expect(m!.time).toBeUndefined();
  });

  it("周五晚上八点半 → 计划做 2026-12-18 20:30", () => {
    const m = parse("周五晚上八点半");
    expect(m!.field).toBe("scheduled");
    expect(m!.date).toBe("2026-12-18");
    expect(m!.time).toBe("20:30");
  });

  it("3 天后截止 → 截止 2026-12-15", () => {
    const m = parse("3 天后截止");
    expect(m!.field).toBe("due");
    expect(m!.date).toBe("2026-12-15");
  });

  it("月底前写完 → 截止 2026-12-31", () => {
    const m = parse("月底前写完");
    expect(m!.field).toBe("due");
    expect(m!.date).toBe("2026-12-31");
  });

  it("周五前交报告 → 截止 2026-12-18（「前」判截止语气）", () => {
    const m = parse("周五前交报告");
    expect(m!.field).toBe("due");
    expect(m!.date).toBe("2026-12-18");
  });

  it("周一开始做 → 可开始 2026-12-14（「开始」判开始字段）", () => {
    const m = parse("周一开始做");
    expect(m!.field).toBe("start");
    expect(m!.date).toBe("2026-12-14");
  });

  it("后天复诊 → 计划做 2026-12-14", () => {
    const m = parse("后天复诊");
    expect(m!.date).toBe("2026-12-14");
  });

  it("明天 18:30 开会 → 24 小时制直读 2026-12-13 18:30", () => {
    const m = parse("明天 18:30 开会");
    expect(m!.date).toBe("2026-12-13");
    expect(m!.time).toBe("18:30");
  });

  it("晚上八点半提醒我 → 只有钟点，锚当天 2026-12-12 20:30", () => {
    const m = parse("晚上八点半提醒我");
    expect(m!.date).toBe("2026-12-12");
    expect(m!.time).toBe("20:30");
  });
});

describe("跨天/跨月边界", () => {
  // 2026-12-31 20:00 上海；明天进入 2027 年
  const NOW_YEAR_END = Date.UTC(2026, 11, 31, 12, 0, 0);

  it("年末最后一天说「明天下午三点」→ 2027-01-01 15:00", () => {
    const m = parse("明天下午三点", NOW_YEAR_END);
    expect(m!.date).toBe("2027-01-01");
    expect(m!.time).toBe("15:00");
  });

  it("UTC 时区：23:30 说「明天」按 UTC 当地日推算", () => {
    const utc = { userTimezone: "UTC", userOffsetMinutes: null };
    const m = parse("明天开会", Date.UTC(2026, 11, 12, 23, 30), utc);
    expect(m!.date).toBe("2026-12-13");
  });

  it("周一说「下周三」→ 下一周的周三 2026-12-23", () => {
    const nowMon = Date.UTC(2026, 11, 14, 4, 0, 0); // 2026-12-14 周一 12:00 上海
    const m = parse("下周三开会", nowMon);
    expect(m!.date).toBe("2026-12-23");
  });
});

describe("歧义与认不出的表达", () => {
  it("明天三点开会 → 日期照落 2026-12-13，上下午存疑不带钟点，理由写明存疑", () => {
    const m = parse("明天三点开会");
    expect(m!.date).toBe("2026-12-13");
    expect(m!.time).toBeUndefined();
    expect(m!.reason).toContain("存疑");
  });

  it("纯文本「背单词」→ null，不落任何字段", () => {
    expect(parse("背单词")).toBeNull();
  });

  it("过去日期「昨天买牛奶」→ null（不猜、不回写）", () => {
    expect(parse("昨天买牛奶")).toBeNull();
  });

  it("无时间语义的「给妈妈打电话」→ null", () => {
    expect(parse("给妈妈打电话")).toBeNull();
  });
});

describe("quickTimeFields 字段映射（解析结果 → 写账本条目录）", () => {
  it("计划做命中 → scheduledDate/scheduledTime，不写 due、不出 legacyDue", () => {
    const out = quickTimeFields(parse("明天下午三点开会")!, SHANGHAI);
    expect(out).not.toBeNull();
    expect(out!.fields.scheduledDate).toBe("2026-12-13");
    expect(out!.fields.scheduledTime).toBe("15:00");
    expect(out!.fields.dueDate).toBeUndefined();
    expect(out!.legacyDue).toBeUndefined();
    expect(out!.fields.tz).toBe("Asia/Shanghai");
  });

  it("截止命中 → dueDate/dueTime，并回折叠层 legacyDue", () => {
    const out = quickTimeFields(parse("周五晚上八点半前交")!, SHANGHAI);
    expect(out!.fields.dueDate).toBe("2026-12-18");
    expect(out!.fields.dueTime).toBe("20:30");
    expect(out!.legacyDue).toBe("2026-12-18");
  });

  it("可开始命中 → startDate/startTime", () => {
    const out = quickTimeFields(parse("周一开始做")!, SHANGHAI);
    expect(out!.fields.startDate).toBe("2026-12-14");
    expect(out!.fields.scheduledDate).toBeUndefined();
    expect(out!.fields.dueDate).toBeUndefined();
  });

  it("缺时区上下文 → null，调用方不改任何时间字段", () => {
    const out = quickTimeFields(parse("明天下午三点开会")!, {
      userTimezone: null,
      userOffsetMinutes: null,
    });
    expect(out).toBeNull();
  });
});
