// WhatsApp 通道（2026-12-06）：Meta Cloud API。入站走 webhook（POST，HMAC-SHA256 验签），
// 出站走 Graph API。与 Telegram/Discord 不同，它是唯一需要公网 HTTPS 回调的通道——本机试用需穿透。
// 平台限制：离开 24 小时客服窗口后主动消息必须用已审核模板；这里如实失败分类并降级站内，不伪装成功。

import { createHmac, timingSafeEqual } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { PlatformEnv } from "../../harness/index";
import type { ConversationStore } from "../conversations";
import type { NotificationStore } from "../notify";
import type { ImChannelAdapter, ImChannelStatus, ImPushOutcome } from "./types";
import { ImBindingStore } from "./bindings";
import { publicImConfig, readImConfig, writeImConfig } from "./config";
import { splitTextSegments } from "./qq";

export const WHATSAPP_CHANNEL_ID = "whatsapp";
export const WHATSAPP_FEED_CID = (uid: string): string => `whatsapp:${uid}`;
const WHATSAPP_FEED_TITLE = "WhatsApp 对话";
const GRAPH = "https://graph.facebook.com";
const SEND_SEGMENT_MAX_CHARS = 3800;

interface FetchResponseLike {
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}
type FetchLike = (
  url: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string },
) => Promise<FetchResponseLike>;

interface WaMessage {
  id: string;
  from: string;
  type?: string;
  text?: { body?: string };
  image?: { id?: string; caption?: string };
}

export interface WhatsAppChannelDeps {
  env: PlatformEnv;
  db: DatabaseSync;
  masterKey: Buffer;
  conversations: ConversationStore;
  notifications: NotificationStore;
  now?(): number;
  log?(line: string): void;
  fetcher?: FetchLike;
}

export class WhatsAppChannel implements ImChannelAdapter {
  readonly id = WHATSAPP_CHANNEL_ID;
  readonly label = "WhatsApp";
  private bindings: ImBindingStore;
  private seen = new Set<string>();
  private turnChains = new Map<string, Promise<unknown>>();
  private feedEnsured = new Set<string>();

  constructor(private deps: WhatsAppChannelDeps) {
    this.bindings = new ImBindingStore({ db: deps.db, now: () => this.now() });
  }

  private now(): number {
    return this.deps.now?.() ?? this.deps.env.now();
  }

  private log(line: string): void {
    if (this.deps.log) this.deps.log(line);
    else process.stdout.write(`${line}\n`);
  }

  private fetcher(): FetchLike {
    return this.deps.fetcher ?? (this.deps.env.fetch as unknown as FetchLike);
  }

  private config(): {
    accessToken: string;
    phoneNumberId: string;
    appSecret: string;
    verifyToken: string;
    apiVersion: string;
  } | null {
    const raw = readImConfig(this.deps.db, this.deps.masterKey, WHATSAPP_CHANNEL_ID);
    if (raw === null) return null;
    const accessToken = raw.accessToken?.trim() ?? "";
    const phoneNumberId = raw.phoneNumberId?.trim() ?? "";
    const appSecret = raw.appSecret?.trim() ?? "";
    const verifyToken = raw.verifyToken?.trim() ?? "";
    if (accessToken === "" || phoneNumberId === "" || appSecret === "" || verifyToken === "") return null;
    return { accessToken, phoneNumberId, appSecret, verifyToken, apiVersion: raw.apiVersion?.trim() || "v21.0" };
  }

  configView(): { configured: boolean; public: Record<string, string>; updatedTs?: number } {
    const raw = readImConfig(this.deps.db, this.deps.masterKey, WHATSAPP_CHANNEL_ID);
    if (raw === null) return { configured: false, public: {} };
    const row = this.deps.db
      .prepare("SELECT updated_ts FROM im_channel_config WHERE channel = ?")
      .get(WHATSAPP_CHANNEL_ID) as unknown as { updated_ts: number } | undefined;
    return { configured: true, public: publicImConfig(raw), ...(row ? { updatedTs: row.updated_ts } : {}) };
  }

  async configure(input: {
    accessToken: string;
    phoneNumberId: string;
    appSecret: string;
    verifyToken: string;
    apiVersion?: string;
  }): Promise<void> {
    for (const [key, value] of Object.entries(input)) {
      if (typeof value !== "string" || value.trim() === "") throw new Error(`${key} 不能为空`);
    }
    writeImConfig(
      this.deps.db,
      this.deps.masterKey,
      WHATSAPP_CHANNEL_ID,
      { ...input, apiVersion: input.apiVersion?.trim() || "v21.0" },
      this.now(),
    );
  }

  async start(): Promise<void> {
    // Webhook 通道没有常驻连接；配置落库即生效，路由在 server.ts 常驻。
  }

  async stop(): Promise<void> {
    // 同上，无连接可断。
  }

  /** Meta 的 GET 校验挑战；verify_token 不匹配返回 null（路由回 403） */
  verifyChallenge(mode: string | undefined, token: string | undefined, challenge: string | undefined): string | null {
    const cfg = this.config();
    if (cfg === null || mode !== "subscribe" || token !== cfg.verifyToken || challenge === undefined) return null;
    return challenge;
  }

  /** HMAC-SHA256 验签（对原始 body 字节，不是 JSON.stringify 后的串） */
  private validSignature(rawBody: string, header: string | undefined): boolean {
    const cfg = this.config();
    if (cfg === null || header === undefined || !header.startsWith("sha256=")) return false;
    const expected = createHmac("sha256", cfg.appSecret).update(rawBody, "utf8").digest("hex");
    const got = header.slice(7);
    if (expected.length !== got.length) return false;
    return timingSafeEqual(Buffer.from(expected, "utf8"), Buffer.from(got, "utf8"));
  }

  /** server.ts 的 webhook 路由调用：验签 → 解析 → 逐条入站；返回 HTTP 状态与响应体 */
  async handleWebhook(rawBody: string, signature: string | undefined): Promise<{ status: number; body: string }> {
    if (!this.validSignature(rawBody, signature)) return { status: 401, body: "invalid signature" };
    let payload: unknown;
    try {
      payload = JSON.parse(rawBody);
    } catch {
      return { status: 400, body: "invalid json" };
    }
    const messages = this.extractMessages(payload);
    for (const msg of messages) {
      if (this.seen.has(msg.id)) continue;
      this.seen.add(msg.id);
      if (this.seen.size > 512) this.seen.clear();
      try {
        await this.handleMessage(msg);
      } catch (error) {
        this.log(`[whatsapp] 入站处理失败：${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return { status: 200, body: "OK" }; // Meta 要求 5 秒内 ACK，否则重投
  }

  private extractMessages(payload: unknown): WaMessage[] {
    const out: WaMessage[] = [];
    const entries =
      (payload as { entry?: Array<{ changes?: Array<{ value?: { messages?: WaMessage[] } }> }> }).entry ?? [];
    for (const entry of entries) {
      for (const change of entry.changes ?? []) {
        for (const msg of change.value?.messages ?? []) {
          if (typeof msg?.from === "string" && typeof msg?.id === "string") out.push(msg);
        }
      }
    }
    return out;
  }

  private async handleMessage(msg: WaMessage): Promise<void> {
    const externalId = msg.from;
    const text = msg.text?.body ?? msg.image?.caption ?? "";
    const boundUid = this.bindings.consumeCode(WHATSAPP_CHANNEL_ID, externalId, text);
    if (boundUid !== null) {
      this.bindings.touch(WHATSAPP_CHANNEL_ID, externalId, msg.id, this.now());
      await this.send(externalId, "绑定成功！以后直接在这里跟我说话就行；建定时任务时把通知渠道选成 WhatsApp。");
      return;
    }
    const bind = this.bindings.byExternal(WHATSAPP_CHANNEL_ID, externalId);
    if (bind === null) {
      await this.send(externalId, "这个 WhatsApp 账号还没绑定——到网页端「IM 通道」页生成一个 6 位绑定码，发给我就行。");
      return;
    }
    this.bindings.touch(WHATSAPP_CHANNEL_ID, externalId, msg.id, this.now());
    if (text.trim() === "" && msg.image !== undefined) {
      await this.send(externalId, "WhatsApp 通道目前只接文字；图片/文件请到网页端上传。");
      return;
    }
    if (text.trim() === "") return;
    const prev = this.turnChains.get(bind.uid) ?? Promise.resolve();
    const next = prev.then(
      () => this.runTurn(bind.uid, externalId, text),
      () => this.runTurn(bind.uid, externalId, text),
    );
    this.turnChains.set(
      bind.uid,
      next.then(
        () => undefined,
        () => undefined,
      ),
    );
    await next;
  }

  private async runTurn(uid: string, to: string, text: string): Promise<void> {
    await this.ensureFeed(uid);
    const cid = WHATSAPP_FEED_CID(uid);
    const agent = await this.deps.conversations.agent(uid, cid);
    const before = agent.sessionLog.readAll().length;
    await this.deps.conversations.send(uid, cid, text, []);
    await agent.whenIdle();
    const reply = agent.sessionLog
      .readAll()
      .slice(before)
      .filter((event) => event.type === "assistant/message")
      .map((event) =>
        event.type === "assistant/message"
          ? event.message.content
              .filter((b) => b.type === "text")
              .map((b) => (b as { text?: string }).text ?? "")
              .join("")
          : "",
      )
      .filter((part) => part !== "")
      .join("\n\n");
    if (reply === "") return;
    try {
      await this.send(to, reply);
    } catch (error) {
      this.log(`[whatsapp] 回复推送失败（uid=${uid}）：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private async ensureFeed(uid: string): Promise<void> {
    if (this.feedEnsured.has(uid)) return;
    this.deps.db
      .prepare("INSERT OR IGNORE INTO conversations (cid, uid, title, pinned, created_ts) VALUES (?, ?, ?, 1, ?)")
      .run(WHATSAPP_FEED_CID(uid), uid, WHATSAPP_FEED_TITLE, this.now());
    this.feedEnsured.add(uid);
  }

  private async send(to: string, text: string): Promise<void> {
    const cfg = this.config();
    if (cfg === null) throw new Error("WhatsApp 通道未配置");
    for (const segment of splitTextSegments(text, SEND_SEGMENT_MAX_CHARS)) {
      const response = await this.fetcher()(`${GRAPH}/${cfg.apiVersion}/${cfg.phoneNumberId}/messages`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${cfg.accessToken}` },
        body: JSON.stringify({
          messaging_product: "whatsapp",
          recipient_type: "individual",
          to,
          type: "text",
          text: { body: segment },
        }),
      });
      if (!response.ok) {
        let detail = "";
        try {
          detail = JSON.stringify(await response.json());
        } catch {
          // 响应体不是 JSON：只保留状态码
        }
        throw new Error(`HTTP ${response.status} ${detail}`);
      }
    }
  }

  bindCode(uid: string): { code: string; expiresTs: number } {
    return this.bindings.issueCode(WHATSAPP_CHANNEL_ID, uid);
  }

  async unbind(uid: string): Promise<void> {
    this.bindings.unbindUid(uid, WHATSAPP_CHANNEL_ID);
    this.feedEnsured.delete(uid);
  }

  status(uid: string): ImChannelStatus {
    const configured = this.config() !== null;
    const bind = this.bindings.byUid(uid, WHATSAPP_CHANNEL_ID);
    const base = { channel: this.id, label: this.label, configured, bound: bind !== null };
    if (bind === null) return base;
    return {
      ...base,
      state: "active",
      detail: bind.externalId.slice(-6),
      ...(bind.lastMsgTs !== undefined ? { lastMsgTs: bind.lastMsgTs } : {}),
    };
  }

  async push(uid: string, text: string): Promise<ImPushOutcome> {
    if (this.config() === null) return { delivered: false, reason: "unconfigured" };
    const bind = this.bindings.byUid(uid, WHATSAPP_CHANNEL_ID);
    if (bind === null) return { delivered: false, reason: "unbound" };
    try {
      await this.send(bind.externalId, text);
      return { delivered: true };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.log(`[whatsapp] 任务通知推送失败：${message}`);
      // 24 小时窗口外必须模板消息；未认证模板同样报 400
      if (/re-engagement|template|24.?hour|131047|131026|403/i.test(message))
        return { delivered: false, reason: "blocked", message };
      return { delivered: false, reason: "error", message };
    }
  }
}
