// Telegram 通道（2026-12-06）：Bot API 长轮询（getUpdates），纯出站、无需公网回调。
// 身份是 chat_id / user_id（数字），没有二维码——沿用 QQ 的一次性绑定码把 chat 归到 uid。
// v1 接私聊文本与图片；语音无平台 ASR，给说明不跑回合。主动推送无 QQ 式配额，但用户可拉黑机器人。

import type { DatabaseSync } from "node:sqlite";
import type { ContentBlock, PlatformEnv } from "../../harness/index";
import type { ConversationStore } from "../conversations";
import type { NotificationStore } from "../notify";
import { ATTACHMENT_TOTAL_MAX_BYTES, IMAGE_MAX_BYTES, IMAGE_MAX_COUNT } from "../attachments";
import { sniffImageType } from "../wechat-media";
import type { ImChannelAdapter, ImChannelStatus, ImPushOutcome } from "./types";
import { ImBindingStore } from "./bindings";
import { publicImConfig, readImConfig, writeImConfig } from "./config";
import { splitTextSegments } from "./qq";

export const TELEGRAM_CHANNEL_ID = "telegram";
export const TELEGRAM_FEED_CID = (uid: string): string => `telegram:${uid}`;
const TELEGRAM_FEED_TITLE = "Telegram 对话";
const API = "https://api.telegram.org";
const SEND_SEGMENT_MAX_CHARS = 3500;
const POLL_TIMEOUT_MS = 25_000;

interface FetchResponseLike {
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
  arrayBuffer?(): Promise<ArrayBuffer>;
}

type FetchLike = (
  url: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal },
) => Promise<FetchResponseLike>;

interface TgMessage {
  message_id: number;
  from?: { id: number; first_name?: string };
  chat: { id: number; type: string };
  text?: string;
  caption?: string;
  photo?: Array<{ file_id: string; file_size?: number }>;
  voice?: { file_id: string };
  document?: { file_id: string; file_name?: string };
}

interface TgUpdate {
  update_id: number;
  message?: TgMessage;
}

export interface TelegramChannelDeps {
  env: PlatformEnv;
  db: DatabaseSync;
  masterKey: Buffer;
  conversations: ConversationStore;
  notifications: NotificationStore;
  now?(): number;
  log?(line: string): void;
  /** 测试注入假 fetch；缺省用平台 env.fetch */
  fetcher?: FetchLike;
}

export class TelegramChannel implements ImChannelAdapter {
  readonly id = TELEGRAM_CHANNEL_ID;
  readonly label = "Telegram";
  private bindings: ImBindingStore;
  private stopped = false;
  private polling = false;
  private offset = 0;
  private seen = new Map<number, number>();
  private turnChains = new Map<string, Promise<unknown>>();
  private feedEnsured = new Set<string>();

  constructor(private deps: TelegramChannelDeps) {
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

  private config(): { botToken: string } | null {
    const raw = readImConfig(this.deps.db, this.deps.masterKey, TELEGRAM_CHANNEL_ID);
    if (raw === null || raw.botToken === undefined || raw.botToken.trim() === "") return null;
    return { botToken: raw.botToken.trim() };
  }

  /** 回显（Token 永不回传） */
  configView(): { configured: boolean; public: Record<string, string>; updatedTs?: number } {
    const raw = readImConfig(this.deps.db, this.deps.masterKey, TELEGRAM_CHANNEL_ID);
    if (raw === null) return { configured: false, public: {} };
    const row = this.deps.db
      .prepare("SELECT updated_ts FROM im_channel_config WHERE channel = ?")
      .get(TELEGRAM_CHANNEL_ID) as unknown as { updated_ts: number } | undefined;
    return { configured: true, public: publicImConfig(raw), ...(row ? { updatedTs: row.updated_ts } : {}) };
  }

  async configure(input: { botToken: string }): Promise<void> {
    const botToken = input.botToken.trim();
    if (botToken === "") throw new Error("Bot Token 不能为空");
    writeImConfig(this.deps.db, this.deps.masterKey, TELEGRAM_CHANNEL_ID, { botToken }, this.now());
    await this.restart();
  }

  async start(): Promise<void> {
    if (this.polling || this.config() === null) return;
    this.stopped = false;
    this.polling = true;
    void this.pollLoop().catch((error) =>
      this.log(`[telegram] 轮询终止：${error instanceof Error ? error.message : String(error)}`),
    );
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.polling = false;
  }

  private async restart(): Promise<void> {
    await this.stop();
    await this.start();
  }

  private async pollLoop(): Promise<void> {
    let failures = 0;
    while (!this.stopped && this.config() !== null) {
      const cfg = this.config();
      if (cfg === null) break;
      try {
        const response = await this.fetcher()(
          `${API}/bot${cfg.botToken}/getUpdates?offset=${this.offset}&timeout=${POLL_TIMEOUT_MS / 1000}&allowed_updates=%5B%22message%22%5D`,
          { method: "GET" },
        );
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const body = (await response.json()) as { ok?: boolean; result?: TgUpdate[] };
        if (body.ok !== true || !Array.isArray(body.result)) throw new Error("getUpdates 返回异常");
        failures = 0;
        for (const update of body.result) {
          this.offset = Math.max(this.offset, update.update_id + 1);
          if (this.seen.has(update.update_id)) continue;
          this.seen.set(update.update_id, this.now());
          if (this.seen.size > 512) this.seen.clear();
          if (update.message) await this.handle(update.message);
        }
      } catch (error) {
        if (this.stopped) break;
        failures += 1;
        this.log(`[telegram] 轮询出错（第 ${failures} 次）：${error instanceof Error ? error.message : String(error)}`);
        await new Promise<void>((resolve) => setTimeout(resolve, Math.min(1000 * 2 ** (failures - 1), 30_000)));
      }
    }
    this.polling = false;
  }

  bindCode(uid: string): { code: string; expiresTs: number } {
    return this.bindings.issueCode(TELEGRAM_CHANNEL_ID, uid);
  }

  async unbind(uid: string): Promise<void> {
    this.bindings.unbindUid(uid, TELEGRAM_CHANNEL_ID);
    this.feedEnsured.delete(uid);
  }

  status(uid: string): ImChannelStatus {
    const configured = this.config() !== null;
    const bind = this.bindings.byUid(uid, TELEGRAM_CHANNEL_ID);
    const base = { channel: this.id, label: this.label, configured, bound: bind !== null };
    if (bind === null) return base;
    return {
      ...base,
      state: this.polling ? "active" : "blocked",
      detail: bind.externalId.slice(-6),
      ...(bind.lastMsgTs !== undefined ? { lastMsgTs: bind.lastMsgTs } : {}),
    };
  }

  /** 公开供测试驱动（真实流量由 getUpdates 进来） */
  async handle(msg: TgMessage): Promise<void> {
    const chatId = msg.chat.id;
    const externalId = String(msg.from?.id ?? chatId);
    if (msg.chat.type !== "private") return; // v1 只接私聊
    const text = [msg.text, msg.caption]
      .filter((part): part is string => typeof part === "string" && part.trim() !== "")
      .join("\n");

    const boundUid = this.bindings.consumeCode(TELEGRAM_CHANNEL_ID, externalId, text);
    if (boundUid !== null) {
      this.bindings.touch(TELEGRAM_CHANNEL_ID, externalId, String(msg.message_id), this.now());
      await this.send(chatId, "绑定成功！以后直接在这里跟我说话就行；建定时任务时把通知渠道选成 Telegram。");
      return;
    }
    const bind = this.bindings.byExternal(TELEGRAM_CHANNEL_ID, externalId);
    if (bind === null) {
      await this.send(chatId, "这个 Telegram 账号还没绑定——到网页端「IM 通道」页生成一个 6 位绑定码，发给我就行。");
      return;
    }
    this.bindings.touch(TELEGRAM_CHANNEL_ID, externalId, String(msg.message_id), this.now());
    if (msg.voice !== undefined || msg.document !== undefined) {
      await this.send(chatId, "Telegram 通道目前只接文字和图片；语音/文件请到网页端上传。");
      return;
    }
    const attachments = await this.photosToAttachments(msg);
    if ("failure" in attachments) {
      await this.send(chatId, attachments.failure);
      return;
    }
    if (text === "" && attachments.blocks.length === 0) {
      await this.send(chatId, "这条消息里没有可读的文字或图片——打字发我，或者发张图。");
      return;
    }
    const prev = this.turnChains.get(bind.uid) ?? Promise.resolve();
    const next = prev.then(
      () => this.runTurn(bind.uid, chatId, text, attachments.blocks),
      () => this.runTurn(bind.uid, chatId, text, attachments.blocks),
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

  private async photosToAttachments(msg: TgMessage): Promise<{ blocks: ContentBlock[] } | { failure: string }> {
    const blocks: ContentBlock[] = [];
    let total = 0;
    for (const photo of (msg.photo ?? []).slice(-IMAGE_MAX_COUNT)) {
      if ((photo.file_size ?? 0) > IMAGE_MAX_BYTES)
        return { failure: `图片超过 ${Math.round(IMAGE_MAX_BYTES / 1024 / 1024)}MB 上限，压缩后再发` };
      const cfg = this.config();
      if (cfg === null) return { failure: "通道未配置" };
      try {
        const fileInfo = (await (
          await this.fetcher()(`${API}/bot${cfg.botToken}/getFile?file_id=${encodeURIComponent(photo.file_id)}`, {
            method: "GET",
          })
        ).json()) as {
          ok?: boolean;
          result?: { file_path?: string };
        };
        if (fileInfo.ok !== true || fileInfo.result?.file_path === undefined) throw new Error("getFile 失败");
        const blob = await this.fetcher()(`${API}/file/bot${cfg.botToken}/${fileInfo.result.file_path}`, {
          method: "GET",
        });
        if (!blob.ok || blob.arrayBuffer === undefined) throw new Error(`HTTP ${blob.status}`);
        const bytes = Buffer.from(await blob.arrayBuffer());
        if (bytes.length > IMAGE_MAX_BYTES)
          return { failure: `图片超过 ${Math.round(IMAGE_MAX_BYTES / 1024 / 1024)}MB 上限，压缩后再发` };
        const mediaType = sniffImageType(bytes);
        if (mediaType === null) return { failure: "收到不支持的图片格式（支持 PNG / JPEG / WebP / GIF）" };
        total += bytes.length;
        if (total > ATTACHMENT_TOTAL_MAX_BYTES) return { failure: "这条消息的附件合计过大，分开发吧" };
        blocks.push({ type: "image", mediaType, data: bytes.toString("base64") });
      } catch (error) {
        this.log(`[telegram] 图片下载失败：${error instanceof Error ? error.message : String(error)}`);
        return { failure: "图片下载失败，稍后重发一次试试" };
      }
    }
    return { blocks };
  }

  private async runTurn(uid: string, chatId: number, text: string, attachments: ContentBlock[]): Promise<void> {
    await this.ensureFeed(uid);
    const cid = TELEGRAM_FEED_CID(uid);
    const agent = await this.deps.conversations.agent(uid, cid);
    const before = agent.sessionLog.readAll().length;
    try {
      await this.deps.conversations.send(uid, cid, text, attachments);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (/multimodal|多模态/i.test(message)) {
        await this.send(chatId, "当前模型不支持看图——到网页端「设置」换成多模态模型，或直接在网页端发图。");
        return;
      }
      throw error;
    }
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
      await this.send(chatId, reply);
    } catch (error) {
      this.log(`[telegram] 回复推送失败（uid=${uid}）：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private async ensureFeed(uid: string): Promise<void> {
    if (this.feedEnsured.has(uid)) return;
    this.deps.db
      .prepare("INSERT OR IGNORE INTO conversations (cid, uid, title, pinned, created_ts) VALUES (?, ?, ?, 1, ?)")
      .run(TELEGRAM_FEED_CID(uid), uid, TELEGRAM_FEED_TITLE, this.now());
    this.feedEnsured.add(uid);
  }

  private async send(chatId: number, text: string): Promise<void> {
    const cfg = this.config();
    if (cfg === null) throw new Error("Telegram 通道未配置");
    for (const segment of splitTextSegments(text, SEND_SEGMENT_MAX_CHARS)) {
      const response = await this.fetcher()(`${API}/bot${cfg.botToken}/sendMessage`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ chat_id: chatId, text: segment, disable_web_page_preview: true }),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
    }
  }

  async push(uid: string, text: string): Promise<ImPushOutcome> {
    if (this.config() === null) return { delivered: false, reason: "unconfigured" };
    const bind = this.bindings.byUid(uid, TELEGRAM_CHANNEL_ID);
    if (bind === null) return { delivered: false, reason: "unbound" };
    try {
      await this.send(Number(bind.externalId), text);
      return { delivered: true };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.log(`[telegram] 任务通知推送失败：${message}`);
      if (/blocked|bot was blocked|user is deactivated|chat not found/i.test(message))
        return { delivered: false, reason: "blocked", message };
      return { delivered: false, reason: "error", message };
    }
  }
}
