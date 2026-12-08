// Discord 通道（2026-12-06）：官方 Bot Gateway（WebSocket 出站）+ REST 发消息，无需公网回调。
// v1 只接私聊（MESSAGE_CREATE 且无 guild_id）；群聊归属未定义。身份是 user id，绑定沿用一次性码。
// 主动推送需要 channel_id——按 user id 现场开 DM（POST /users/@me/channels），不把 channel 当稳定身份。

import type { DatabaseSync } from "node:sqlite";
import type { PlatformEnv } from "../../harness/index";
import type { ConversationStore } from "../conversations";
import type { NotificationStore } from "../notify";
import type { ImChannelAdapter, ImChannelStatus, ImPushOutcome } from "./types";
import { ImBindingStore } from "./bindings";
import { publicImConfig, readImConfig, writeImConfig } from "./config";
import { splitTextSegments } from "./qq";

export const DISCORD_CHANNEL_ID = "discord";
export const DISCORD_FEED_CID = (uid: string): string => `discord:${uid}`;
const DISCORD_FEED_TITLE = "Discord 对话";
const API = "https://discord.com/api/v10";
const GATEWAY = "wss://gateway.discord.gg/?v=10&encoding=json";
const SEND_SEGMENT_MAX_CHARS = 1900; // Discord 单条正文上限 2000，留余量
const INTENTS = (1 << 12) | (1 << 15); // DIRECT_MESSAGES | MESSAGE_CONTENT

interface FetchResponseLike {
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}
type FetchLike = (
  url: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string },
) => Promise<FetchResponseLike>;

interface DiscordMessage {
  id: string;
  channel_id: string;
  guild_id?: string;
  author: { id: string; username?: string; bot?: boolean };
  content?: string;
  attachments?: Array<{ filename?: string; content_type?: string; url: string }>;
}

interface SocketLike {
  send(data: string): void;
  close(): void;
  onopen: (() => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onerror: ((event: unknown) => void) | null;
  onclose: ((event: unknown) => void) | null;
}

export interface DiscordChannelDeps {
  env: PlatformEnv;
  db: DatabaseSync;
  masterKey: Buffer;
  conversations: ConversationStore;
  notifications: NotificationStore;
  now?(): number;
  log?(line: string): void;
  fetcher?: FetchLike;
  /** 测试注入假 WebSocket；缺省用 Node 全局 WebSocket */
  socketFactory?: (url: string) => SocketLike;
}

export class DiscordChannel implements ImChannelAdapter {
  readonly id = DISCORD_CHANNEL_ID;
  readonly label = "Discord";
  private bindings: ImBindingStore;
  private socket: SocketLike | null = null;
  private heartbeat: ReturnType<typeof setInterval> | null = null;
  private seq: number | null = null;
  private seen = new Set<string>();
  private turnChains = new Map<string, Promise<unknown>>();
  private feedEnsured = new Set<string>();

  constructor(private deps: DiscordChannelDeps) {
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
    const raw = readImConfig(this.deps.db, this.deps.masterKey, DISCORD_CHANNEL_ID);
    if (raw === null || raw.botToken === undefined || raw.botToken.trim() === "") return null;
    return { botToken: raw.botToken.trim() };
  }

  configView(): { configured: boolean; public: Record<string, string>; updatedTs?: number } {
    const raw = readImConfig(this.deps.db, this.deps.masterKey, DISCORD_CHANNEL_ID);
    if (raw === null) return { configured: false, public: {} };
    const row = this.deps.db
      .prepare("SELECT updated_ts FROM im_channel_config WHERE channel = ?")
      .get(DISCORD_CHANNEL_ID) as unknown as { updated_ts: number } | undefined;
    return { configured: true, public: publicImConfig(raw), ...(row ? { updatedTs: row.updated_ts } : {}) };
  }

  async configure(input: { botToken: string }): Promise<void> {
    const botToken = input.botToken.trim();
    if (botToken === "") throw new Error("Bot Token 不能为空");
    writeImConfig(this.deps.db, this.deps.masterKey, DISCORD_CHANNEL_ID, { botToken }, this.now());
    await this.stop();
    await this.start();
  }

  async start(): Promise<void> {
    if (this.socket !== null || this.config() === null) return;
    const factory = this.deps.socketFactory ?? ((url: string) => new WebSocket(url) as unknown as SocketLike);
    const ws = factory(GATEWAY);
    this.socket = ws;
    ws.onopen = () => this.log("[discord] 网关已连接");
    ws.onmessage = (event) => {
      try {
        this.dispatch(JSON.parse(String(event.data)) as { op: number; d?: unknown; s?: number; t?: string });
      } catch (error) {
        this.log(`[discord] 事件解析失败：${error instanceof Error ? error.message : String(error)}`);
      }
    };
    ws.onerror = (error) => this.log(`[discord] 网关错误：${String(error)}`);
    ws.onclose = () => {
      if (this.socket === ws) {
        this.socket = null;
        this.clearHeartbeat();
      }
    };
  }

  async stop(): Promise<void> {
    const ws = this.socket;
    this.socket = null;
    this.clearHeartbeat();
    ws?.close();
  }

  private clearHeartbeat(): void {
    if (this.heartbeat !== null) clearInterval(this.heartbeat);
    this.heartbeat = null;
  }

  private dispatch(frame: { op: number; d?: unknown; s?: number; t?: string }): void {
    if (frame.s !== undefined) this.seq = frame.s;
    if (frame.op === 10) {
      const hello = frame.d as { heartbeat_interval?: number } | undefined;
      this.socket?.send(
        JSON.stringify({
          op: 2,
          d: {
            token: this.config()?.botToken ?? "",
            intents: INTENTS,
            properties: { os: "linux", browser: "openprism", device: "openprism" },
          },
        }),
      );
      if (hello?.heartbeat_interval !== undefined) {
        this.clearHeartbeat();
        this.heartbeat = setInterval(
          () => this.socket?.send(JSON.stringify({ op: 1, d: this.seq })),
          hello.heartbeat_interval,
        );
      }
      return;
    }
    if (frame.op === 1) {
      this.socket?.send(JSON.stringify({ op: 1, d: this.seq }));
      return;
    }
    if (frame.op === 7 || frame.op === 9) {
      this.log("[discord] 网关要求重连");
      void this.stop();
      void this.start();
      return;
    }
    if (frame.op === 0 && frame.t === "MESSAGE_CREATE") {
      const message = frame.d as DiscordMessage | undefined;
      if (message)
        void this.handleMessage(message).catch((error) =>
          this.log(`[discord] 入站处理失败：${error instanceof Error ? error.message : String(error)}`),
        );
    }
  }

  bindCode(uid: string): { code: string; expiresTs: number } {
    return this.bindings.issueCode(DISCORD_CHANNEL_ID, uid);
  }

  async unbind(uid: string): Promise<void> {
    this.bindings.unbindUid(uid, DISCORD_CHANNEL_ID);
    this.feedEnsured.delete(uid);
  }

  status(uid: string): ImChannelStatus {
    const configured = this.config() !== null;
    const bind = this.bindings.byUid(uid, DISCORD_CHANNEL_ID);
    const base = { channel: this.id, label: this.label, configured, bound: bind !== null };
    if (bind === null) return base;
    return {
      ...base,
      state: this.socket !== null ? "active" : "blocked",
      detail: bind.externalId.slice(-6),
      ...(bind.lastMsgTs !== undefined ? { lastMsgTs: bind.lastMsgTs } : {}),
    };
  }

  /** 公开供测试驱动（真实流量由 MESSAGE_CREATE 事件进来） */
  async handleMessage(msg: DiscordMessage): Promise<void> {
    if (msg.guild_id !== undefined || msg.author.bot === true) return; // v1 只接私聊、忽略机器人
    if (this.seen.has(msg.id)) return;
    this.seen.add(msg.id);
    if (this.seen.size > 512) this.seen.clear();
    const externalId = msg.author.id;
    const text = msg.content ?? "";

    const boundUid = this.bindings.consumeCode(DISCORD_CHANNEL_ID, externalId, text);
    if (boundUid !== null) {
      this.bindings.touch(DISCORD_CHANNEL_ID, externalId, msg.id, this.now());
      await this.sendToChannel(
        msg.channel_id,
        "绑定成功！以后直接在这里跟我说话就行；建定时任务时把通知渠道选成 Discord。",
      );
      return;
    }
    const bind = this.bindings.byExternal(DISCORD_CHANNEL_ID, externalId);
    if (bind === null) {
      await this.sendToChannel(
        msg.channel_id,
        "这个 Discord 账号还没绑定——到网页端「IM 通道」页生成一个 6 位绑定码，发给我就行。",
      );
      return;
    }
    this.bindings.touch(DISCORD_CHANNEL_ID, externalId, msg.id, this.now());
    if (text.trim() === "" && (msg.attachments?.length ?? 0) > 0) {
      await this.sendToChannel(msg.channel_id, "Discord 通道目前只接文字；图片/文件请到网页端上传。");
      return;
    }
    if (text.trim() === "") return;
    const prev = this.turnChains.get(bind.uid) ?? Promise.resolve();
    const next = prev.then(
      () => this.runTurn(bind.uid, msg.channel_id, text),
      () => this.runTurn(bind.uid, msg.channel_id, text),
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

  private async runTurn(uid: string, channelId: string, text: string): Promise<void> {
    await this.ensureFeed(uid);
    const cid = DISCORD_FEED_CID(uid);
    const agent = await this.deps.conversations.agent(uid, cid);
    const before = agent.sessionLog.readAll().length;
    try {
      await this.deps.conversations.send(uid, cid, text, []);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (/multimodal|多模态/i.test(message)) {
        await this.sendToChannel(channelId, "当前模型不支持看图——到网页端「设置」换成多模态模型。");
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
      await this.sendToChannel(channelId, reply);
    } catch (error) {
      this.log(`[discord] 回复推送失败（uid=${uid}）：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private async ensureFeed(uid: string): Promise<void> {
    if (this.feedEnsured.has(uid)) return;
    this.deps.db
      .prepare("INSERT OR IGNORE INTO conversations (cid, uid, title, pinned, created_ts) VALUES (?, ?, ?, 1, ?)")
      .run(DISCORD_FEED_CID(uid), uid, DISCORD_FEED_TITLE, this.now());
    this.feedEnsured.add(uid);
  }

  private async sendToChannel(channelId: string, text: string): Promise<void> {
    const cfg = this.config();
    if (cfg === null) throw new Error("Discord 通道未配置");
    for (const segment of splitTextSegments(text, SEND_SEGMENT_MAX_CHARS)) {
      const response = await this.fetcher()(`${API}/channels/${channelId}/messages`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bot ${cfg.botToken}` },
        body: JSON.stringify({ content: segment }),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
    }
  }

  /** 按 user id 开 DM（Discord 的 channel 不是稳定身份） */
  private async openDm(userId: string): Promise<string> {
    const cfg = this.config();
    if (cfg === null) throw new Error("Discord 通道未配置");
    const response = await this.fetcher()(`${API}/users/@me/channels`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bot ${cfg.botToken}` },
      body: JSON.stringify({ recipient_id: userId }),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const body = (await response.json()) as { id?: string };
    if (body.id === undefined) throw new Error("创建 DM 失败");
    return body.id;
  }

  async push(uid: string, text: string): Promise<ImPushOutcome> {
    if (this.config() === null) return { delivered: false, reason: "unconfigured" };
    const bind = this.bindings.byUid(uid, DISCORD_CHANNEL_ID);
    if (bind === null) return { delivered: false, reason: "unbound" };
    try {
      const channelId = await this.openDm(bind.externalId);
      await this.sendToChannel(channelId, text);
      return { delivered: true };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.log(`[discord] 任务通知推送失败：${message}`);
      if (/403|forbidden|cannot send|blocked/i.test(message)) return { delivered: false, reason: "blocked", message };
      return { delivered: false, reason: "error", message };
    }
  }
}
