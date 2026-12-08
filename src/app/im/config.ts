// IM 通道凭证（2026-12-06）：部署级配置的加密落盘/读取，Telegram / Discord / WhatsApp 共用。
// 与 QQ 通道的 im_channel_config 同表，只是换成通用 JSON 封装；AppSecret / Bot Token 永不回传明文。

import type { DatabaseSync } from "node:sqlite";
import { open, seal } from "../secretbox";

export type ImConfig = Record<string, string>;

export function readImConfig(db: DatabaseSync, masterKey: Buffer, channel: string): ImConfig | null {
  const row = db.prepare("SELECT config_enc FROM im_channel_config WHERE channel = ?").get(channel) as unknown as
    { config_enc: string } | undefined;
  if (!row) return null;
  try {
    const parsed = JSON.parse(open(masterKey, row.config_enc)) as ImConfig;
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed;
  } catch {
    return null; // 主密钥换过或内容损坏：视为未配置
  }
}

export function writeImConfig(
  db: DatabaseSync,
  masterKey: Buffer,
  channel: string,
  config: ImConfig,
  now: number,
): void {
  db.prepare(
    "INSERT INTO im_channel_config (channel, config_enc, updated_ts) VALUES (?, ?, ?) ON CONFLICT(channel) DO UPDATE SET config_enc = excluded.config_enc, updated_ts = excluded.updated_ts",
  ).run(channel, seal(masterKey, JSON.stringify(config)), now);
}

/** 回显时剔除敏感字段；key 名统一以 Secret / Token 结尾（大小写不敏感） */
export function publicImConfig(config: ImConfig): ImConfig {
  const out: ImConfig = {};
  for (const [key, value] of Object.entries(config)) {
    if (/secret|token|password/i.test(key)) continue;
    out[key] = value;
  }
  return out;
}
