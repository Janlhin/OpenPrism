// RTC 时区模块单测：IANA 跟随 DST、旧固定偏移回退、非法/缺失降级、墙钟往返。零网络。

import { describe, expect, it } from "vitest";
import { resolveZone, offsetAt, tsToWallClock, wallClockToTs, dateKey, formatOffset } from "../src/app/rtc/tz";

const T = (s: string): number => Date.parse(s);
// 盛夏参考时刻：纽约 EDT -240，上海 +480
const REF = T("2026-07-01T12:00:00Z");

describe("resolveZone：IANA 优先与降级回退", () => {
  it("正常 IANA：IANA 优先于旧偏移，notice 为 null，偏移取上海 +480", () => {
    const sh = resolveZone({ timezone: "Asia/Shanghai", tzOffsetMinutes: 0 }, REF);
    expect(sh.kind).toBe("iana");
    expect(sh.iana).toBe("Asia/Shanghai");
    expect(sh.notice).toBeNull();
    expect(sh.reason).toBeNull();
    expect(sh.offsetMinutes).toBe(480);
  });

  it("非法名：退到旧固定偏移 -210，reason=invalid_name，提示含原名与 -03:30", () => {
    const bad = resolveZone({ timezone: "Mars/Phobos", tzOffsetMinutes: -210 }, REF);
    expect(bad.kind).toBe("fixed");
    expect(bad.iana).toBeNull();
    expect(bad.offsetMinutes).toBe(-210);
    expect(bad.reason).toBe("invalid_name");
    expect(bad.notice).not.toBeNull();
    expect(bad.notice).toContain("Mars/Phobos");
    expect(bad.notice).toContain("-03:30");
  });

  it("两者都缺：降级默认 +08:00，reason=missing，提示非空且写明 +08:00", () => {
    const missing = resolveZone({}, REF);
    expect(missing.kind).toBe("fixed");
    expect(missing.offsetMinutes).toBe(480);
    expect(missing.reason).toBe("missing");
    expect(missing.notice).not.toBeNull();
    expect(missing.notice).toContain("+08:00");
  });

  it("只有旧偏移：fixed 330，reason=missing，旧数据照常跑通", () => {
    const legacy = resolveZone({ tzOffsetMinutes: 330 }, REF);
    expect(legacy.kind).toBe("fixed");
    expect(legacy.offsetMinutes).toBe(330);
    expect(legacy.reason).toBe("missing");
  });
});

describe("纽约 DST 切换（America/New_York，2026）", () => {
  const ny = resolveZone({ timezone: "America/New_York" }, REF);

  it("春切 2026-03-08：切换前 EST -300、切换后 EDT -240；不存在的 02:30 落在 03:30", () => {
    expect(offsetAt(ny, T("2026-03-08T06:59:00Z"))).toBe(-300);
    expect(offsetAt(ny, T("2026-03-08T07:01:00Z"))).toBe(-240);

    const springTs = wallClockToTs(ny, { y: 2026, m: 3, d: 8, hh: 2, mm: 30 });
    const springWall = tsToWallClock(ny, springTs);
    // 被跳过的 02:30 落到切换后一侧：03:30 EDT
    expect(springWall.hh).toBe(3);
    expect(springWall.mm).toBe(30);
    expect(offsetAt(ny, springTs)).toBe(-240);
    expect(springWall.weekday).toBe(0); // 周日
  });

  it("秋切 2026-11-01：重复的 01:30 取较早一次（EDT -240），日期键与秒级往返一致", () => {
    const fallTs = wallClockToTs(ny, { y: 2026, m: 11, d: 1, hh: 1, mm: 30 });
    expect(offsetAt(ny, fallTs)).toBe(-240);
    expect(dateKey(ny, fallTs)).toBe("2026-11-01");
    expect(tsToWallClock(ny, fallTs).weekday).toBe(0); // 周日

    const back = wallClockToTs(ny, tsToWallClock(ny, fallTs));
    expect(back).toBe(fallTs);
  });
});

describe("跨日边界与星期", () => {
  it("同一 ts 在上海与纽约下 dateKey 不同，weekday 与真实星期一致", () => {
    const sh = resolveZone({ timezone: "Asia/Shanghai" }, REF);
    const ny = resolveZone({ timezone: "America/New_York" }, REF);
    // 2026-12-09 04:30Z：上海 12-09 12:30 周三；纽约 12-08 23:30 周二
    const anchor = T("2026-12-09T04:30:00Z");
    expect(dateKey(sh, anchor)).toBe("2026-12-09");
    expect(dateKey(ny, anchor)).toBe("2026-12-08");
    expect(tsToWallClock(sh, anchor).weekday).toBe(3);
    expect(tsToWallClock(ny, anchor).weekday).toBe(2);
  });
});

describe("formatOffset：正负号与半点时区", () => {
  it("480 → +08:00，330 → +05:30，-210 → -03:30，0 → +00:00", () => {
    expect(formatOffset(480)).toBe("+08:00");
    expect(formatOffset(330)).toBe("+05:30");
    expect(formatOffset(-210)).toBe("-03:30");
    expect(formatOffset(0)).toBe("+00:00");
  });
});
