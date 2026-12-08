// rtc_events 只追加守护（D5）：扫描 rtc 目录源码，
// ① 不存在 UPDATE / DELETE rtc_events；② rtc_events 的 INSERT 只出现在 events.ts（唯一写入入口）。

import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const rtcDir = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "app", "rtc");

const sources = readdirSync(rtcDir)
  .filter((f) => f.endsWith(".ts"))
  .map((f) => ({ file: f, text: readFileSync(join(rtcDir, f), "utf8") }));

describe("rtc_events 只追加", () => {
  it("源码中不存在 UPDATE / DELETE rtc_events（大小写不敏感）", () => {
    for (const { file, text } of sources) {
      const lower = text.toLowerCase();
      expect(lower.includes("update rtc_events"), `${file}: 不应有 UPDATE rtc_events`).toBe(false);
      expect(lower.includes("delete from rtc_events"), `${file}: 不应有 DELETE FROM rtc_events`).toBe(false);
    }
  });

  it("rtc_events 的 INSERT 只出现在 events.ts，其它模块只能走 appendEvent", () => {
    for (const { file, text } of sources) {
      const inserts = text.match(/insert\s+into\s+rtc_events/gi) ?? [];
      if (file === "events.ts") {
        expect(inserts.length).toBeGreaterThan(0);
      } else {
        expect(inserts, `${file}: 不应直接 INSERT rtc_events`).toEqual([]);
      }
    }
  });
});
