// JSCalendar 时间核单测（#221）：契约表面、黄金样本逐字节比对、无反向解析入口。
// 黄金样本的唯一真相源在 Rules_Todo_Cron 仓 contract/golden/fixtures.jsonl（#220）；
// 本仓不复制第二份。fixture 路径取环境变量 RTC_GOLDEN_FIXTURES，缺省找兄弟目录
// ../Rules_Todo_Cron/contract/golden/fixtures.jsonl；干净克隆且未挂主仓时跳过黄金套件。

import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import * as core from "../src/app/rtc/jscalendar-core";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

interface GoldenMeta {
  _meta: true;
  schemaVersion: number;
  tzdb: { source: string; version: string };
  categories: string[];
}

interface GoldenRenderExpected {
  outcome: "render";
  jscalendar: Record<string, unknown>;
  rfc9557: string;
}

interface GoldenRejectExpected {
  outcome: "reject";
  code: string;
}

type GoldenExpected = GoldenRenderExpected | GoldenRejectExpected;

interface GoldenCase {
  id: string;
  category: string;
  input: Record<string, unknown>;
  expected: GoldenExpected;
  why: string;
}

function fixturePath(): string {
  const env = process.env.RTC_GOLDEN_FIXTURES;
  if (env !== undefined && env !== "") return env;
  return resolve(REPO_ROOT, "..", "Rules_Todo_Cron", "contract", "golden", "fixtures.jsonl");
}

function loadFixtures(): { meta: GoldenMeta; cases: GoldenCase[] } | null {
  const path = fixturePath();
  if (!existsSync(path)) return null;
  const lines = readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "");
  let meta: GoldenMeta | null = null;
  const cases: GoldenCase[] = [];
  for (const line of lines) {
    const record = JSON.parse(line) as GoldenMeta | GoldenCase;
    if ("_meta" in record && record._meta) {
      meta = record;
    } else {
      cases.push(record as GoldenCase);
    }
  }
  if (meta === null) return null;
  return { meta, cases };
}

const fixtures = loadFixtures();

describe("契约表面（#221 验收项）", () => {
  it("暴露契约版本与运行时 tzdb 版本", () => {
    expect(typeof core.CONTRACT_VERSION).toBe("string");
    expect(core.CONTRACT_VERSION.length).toBeGreaterThan(0);
    expect(typeof core.runtimeTzdbVersion()).toBe("string");
    expect(core.runtimeTzdbVersion()).not.toBe("");
    expect(core.TZDB_SOURCE).toBe("node-icu");
  });

  it("不导出任何反向解析入口（parse / fromRfc9557 等）", () => {
    const exported = Object.keys(core);
    const forbidden = exported.filter(
      (name) =>
        name.toLowerCase().startsWith("parse") ||
        name.toLowerCase().startsWith("fromrfc") ||
        name.toLowerCase().startsWith("from9557"),
    );
    expect(forbidden).toEqual([]);
    expect(core).not.toHaveProperty("parseRfc9557");
    expect(core).not.toHaveProperty("fromRfc9557");
  });

  it("五个稳定拒绝码词汇齐全", () => {
    expect(core.E_GAP).toBe("E_GAP");
    expect(core.E_OVERLAP).toBe("E_OVERLAP");
    expect(core.E_OFFSET_ZONE_MISMATCH).toBe("E_OFFSET_ZONE_MISMATCH");
    expect(core.E_OFFSET_SECONDS).toBe("E_OFFSET_SECONDS");
    expect(core.E_UNKNOWN_ZONE).toBe("E_UNKNOWN_ZONE");
  });
});

describe.skipIf(fixtures === null)("黄金样本逐字节比对（M1-1，#220）", () => {
  const suite = fixtures as { meta: GoldenMeta; cases: GoldenCase[] };

  it("fixture 来自外部主仓，本仓不带第二份副本", () => {
    const path = fixturePath();
    expect(path.startsWith(resolve(REPO_ROOT, "src"))).toBe(false);
    expect(path.startsWith(resolve(REPO_ROOT, "test"))).toBe(false);
  });

  it.each(suite.cases)("$id ($category)", (golden) => {
    const expected = golden.expected;
    if (expected.outcome === "render") {
      const normalized = core.loadEvent(core.serializeEvent(golden.input));
      expect(normalized).toEqual(expected.jscalendar);
      const first = core.formatRfc9557(normalized);
      expect(first).toBe(expected.rfc9557);
      // 同一对象第二次渲染必须逐字符相同：渲染不读时钟、不做隐式换算。
      expect(core.formatRfc9557(normalized)).toBe(first);
    } else {
      expect(() =>
        core.toJSCalendar({
          uid: String(golden.input.uid),
          start: String(golden.input.start),
          timeZone: String(golden.input.timeZone),
        }),
      ).toThrow(expect.objectContaining({ code: expected.code }));
    }
  });

  it("tzdb 版本偏差只作为建议项报告，不算样本失败", () => {
    const recorded = suite.meta.tzdb.version;
    const runtime = core.runtimeTzdbVersion();
    // 版本号体系不同（pip tzdata 日历版本 vs Node/ICU tz 版本）；不一致仅打印提示。
    console.log(`[meta] fixture tzdb=${recorded} runtime tzdb=${runtime}`);
    expect(typeof recorded).toBe("string");
  });
});
