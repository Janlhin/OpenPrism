// RTC 灰度开关（D8）：meta 表键 rtc_mode ∈ off | shadow | on。
// 缺行 / 坏值一律回落 off（最保守：不 plan、不投递）。

import type { DatabaseSync } from "node:sqlite";

export type RtcMode = "off" | "shadow" | "on";

const VALID_MODES: readonly RtcMode[] = ["off", "shadow", "on"];

/** 读当前模式；缺行或值非法时返回 "off" */
export function rtcMode(db: DatabaseSync): RtcMode {
  const row = db.prepare("SELECT value FROM meta WHERE key = 'rtc_mode'").get() as { value: string } | undefined;
  const value = row?.value;
  return (VALID_MODES as readonly string[]).includes(value ?? "") ? (value as RtcMode) : "off";
}

/** 写当前模式（仅供测试与后续片的装配入口使用；本片不加 HTTP 写口子） */
export function setRtcMode(db: DatabaseSync, mode: RtcMode): void {
  db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('rtc_mode', ?)").run(mode);
}
