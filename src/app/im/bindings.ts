// 通用 IM 绑定账本（2026-12-06）：外部身份 ↔ 本站 uid 的唯一真相源。
// 为什么单独一张表：微信靠扫码把 (botToken, ilinkUserId) 写进 uid 维度；QQ 只有 openid，
// 且不同 AppID 的 openid 互不相同——绑定关系必须显式存 (channel, external_id) → uid，
// 否则多用户部署下无法判断「这条消息属于谁」。
//
// 绑定有两步：网页生成一次性码（issueCode）→ 用户在 IM 里把码发出来（consumeCode）→ 落绑定。
// 没有二维码可扫的通道都走这条路；微信保留自己的扫码流程，不受影响。

import type { DatabaseSync } from "node:sqlite";

export interface ImBindingRow {
  channel: string;
  externalId: string;
  uid: string;
  boundTs: number;
  lastMsgId?: string;
  lastMsgTs?: number;
}

interface RawRow {
  channel: string;
  external_id: string;
  uid: string;
  bound_ts: number;
  last_msg_id: string | null;
  last_msg_ts: number | null;
}

/** 绑定码：6 位数字（避开 0/O、1/I 的歧义问题不适用于纯数字，保留前导零的定长更易读） */
const CODE_LENGTH = 6;
const CODE_TTL_MS = 10 * 60_000;

function toRow(raw: RawRow): ImBindingRow {
  return {
    channel: raw.channel,
    externalId: raw.external_id,
    uid: raw.uid,
    boundTs: raw.bound_ts,
    ...(raw.last_msg_id !== null ? { lastMsgId: raw.last_msg_id } : {}),
    ...(raw.last_msg_ts !== null ? { lastMsgTs: raw.last_msg_ts } : {}),
  };
}

/** 从入站文本里抽取绑定码（容忍「绑定 123456」「/bind 123456」这类写法） */
export function extractBindCode(text: string): string | null {
  const hit = /(?:^|\D)(\d{6})(?!\d)/.exec(text.trim());
  return hit ? hit[1]! : null;
}

export class ImBindingStore {
  constructor(private deps: { db: DatabaseSync; now(): number }) {}

  byExternal(channel: string, externalId: string): ImBindingRow | null {
    const raw = this.deps.db
      .prepare("SELECT * FROM im_bindings WHERE channel = ? AND external_id = ?")
      .get(channel, externalId) as unknown as RawRow | undefined;
    return raw ? toRow(raw) : null;
  }

  byUid(uid: string, channel: string): ImBindingRow | null {
    const raw = this.deps.db
      .prepare("SELECT * FROM im_bindings WHERE uid = ? AND channel = ? ORDER BY bound_ts DESC LIMIT 1")
      .get(uid, channel) as unknown as RawRow | undefined;
    return raw ? toRow(raw) : null;
  }

  /** 绑定：同通道同身份改绑到新 uid 会覆盖（转移归属）；同 uid 在同通道已绑其他身份则先清旧（一用户一身份，防分叉） */
  bind(channel: string, externalId: string, uid: string): void {
    const now = this.deps.now();
    this.deps.db.prepare("DELETE FROM im_bindings WHERE channel = ? AND uid = ?").run(channel, uid);
    this.deps.db
      .prepare(
        "INSERT INTO im_bindings (channel, external_id, uid, bound_ts) VALUES (?, ?, ?, ?) ON CONFLICT(channel, external_id) DO UPDATE SET uid = excluded.uid, bound_ts = excluded.bound_ts, last_msg_id = NULL, last_msg_ts = NULL",
      )
      .run(channel, externalId, uid, now);
  }

  /** 记录最近一次入站（被动回复锚 + 管理页展示） */
  touch(channel: string, externalId: string, msgId: string, ts: number): void {
    this.deps.db
      .prepare("UPDATE im_bindings SET last_msg_id = ?, last_msg_ts = ? WHERE channel = ? AND external_id = ?")
      .run(msgId, ts, channel, externalId);
  }

  unbindUid(uid: string, channel: string): void {
    this.deps.db.prepare("DELETE FROM im_bindings WHERE uid = ? AND channel = ?").run(uid, channel);
  }

  /** 生成一次性绑定码（同通道同用户的旧码作废——只保留最新一张，防多码并存被同事领走） */
  issueCode(channel: string, uid: string, opts?: { ttlMs?: number }): { code: string; expiresTs: number } {
    const now = this.deps.now();
    const ttl = opts?.ttlMs ?? CODE_TTL_MS;
    this.deps.db
      .prepare("DELETE FROM im_bind_codes WHERE uid = ? AND channel = ? AND consumed_ts IS NULL")
      .run(uid, channel);
    // 定长 6 位；碰撞时重试（活跃码总量极小，撞上概率可忽略，但不静默覆盖别人的码）
    for (let attempt = 0; attempt < 8; attempt++) {
      const code = String(Math.floor(Math.random() * 10 ** CODE_LENGTH)).padStart(CODE_LENGTH, "0");
      const taken = this.deps.db
        .prepare("SELECT 1 FROM im_bind_codes WHERE code = ? AND consumed_ts IS NULL")
        .get(code);
      if (taken) continue;
      this.deps.db
        .prepare("INSERT INTO im_bind_codes (code, channel, uid, created_ts, expires_ts) VALUES (?, ?, ?, ?, ?)")
        .run(code, channel, uid, now, now + ttl);
      return { code, expiresTs: now + ttl };
    }
    throw new Error("绑定码生成失败（连续碰撞），稍后重试");
  }

  /** 消费绑定码：命中并落绑定返回 uid；未命中/过期/已被用返回 null（调用方按普通消息处理） */
  consumeCode(channel: string, externalId: string, text: string): string | null {
    const code = extractBindCode(text);
    if (code === null) return null;
    const now = this.deps.now();
    const row = this.deps.db
      .prepare("SELECT uid, expires_ts FROM im_bind_codes WHERE code = ? AND channel = ? AND consumed_ts IS NULL")
      .get(code, channel) as unknown as { uid: string; expires_ts: number } | undefined;
    if (!row) return null;
    if (row.expires_ts < now) return null;
    this.deps.db.prepare("UPDATE im_bind_codes SET consumed_ts = ? WHERE code = ?").run(now, code);
    this.bind(channel, externalId, row.uid);
    return row.uid;
  }
}
