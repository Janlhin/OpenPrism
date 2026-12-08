// QQ 通道（2026-12-06）：官方 QQ 开放平台机器人（API v2）。
// 为什么走官方而不是 OneBot：官方是 WebSocket 出站长连接（与 iLink 同构、不需要公网回调），
// 不依赖常驻 QQ 客户端，也不违反平台协议；代价是身份只有 openid（没有 QQ 号），且需资质审核。
//
// 三条平台约束决定了这里的写法：
// 1. 消息身份是 openid，不同 AppID 之间互不相通 → 绑定关系存 im_bindings，靠绑定码把 openid 归到 uid；
// 2. 主动消息有配额且用户可关闭 → 任务通知走主动消息，失败按时分类并让调用方降级到站内通知；
// 3. 发送接口要求 WebSocket 在线，掉线期间必失败 → 只如实上报，不在桥里重试堆积。
//
// v1 只接单聊（C2C）：群聊需要先定义「一个群归哪个用户」，那是产品决策，不是通道问题。

import type { DatabaseSync } from "node:sqlite";
import type { ContentBlock, PlatformEnv } from "../../harness/index";
import type { ConversationStore } from "../conversations";
import type { NotificationStore } from "../notify";
import { open, seal } from "../secretbox";
import { ATTACHMENT_TOTAL_MAX_BYTES, IMAGE_MAX_BYTES, IMAGE_MAX_COUNT } from "../attachments";
import { sniffImageType } from "../wechat-media";
import { ImBindingStore } from "./bindings";
import type { ImChannelAdapter, ImChannelStatus, ImPushOutcome } from "./types";

export const QQ_CHANNEL_ID = "qq";
export const QQ_FEED_CID = (uid: string): string => `qq:${uid}`;
const QQ_FEED_TITLE = "QQ 对话";

/** 单条文本上限（QQ 侧无公开文档；1500 码点按聊天场景保守取值，超长分段连发、永不裁剪） */
const SEND_SEGMENT_MAX_CHARS = 1500;
/** 入站去重窗口：平台可能重复推送同一 msg_id，重复即跳过 */
const DEDUPE_MAX = 512;

interface QqConfig {
  appId: string;
  appSecret: string;
}

/** SDK 的最小面（只依赖用到的四个方法；避免把 SDK 全量类型拖进编译面） */
interface QqTarget {
  scope: "c2c";
  targetId: string;
  msgId?: string;
}

interface QqBotLike {
  on(event: "ready" | "resumed" | "error" | "disconnected", handler: (payload: unknown) => void): unknown;
  on(event: "message", handler: (ctx: unknown, msg: QqInboundLike) => void | Promise<void>): unknown;
  start(signal?: AbortSignal): Promise<void>;
  stop(): void;
  sendText(target: QqTarget, content: string): Promise<unknown>;
  connectionState?: string;
}

interface QqInboundLike {
  kind: "c2c" | "group" | "guild" | "dm";
  author: { id: string; name?: string };
  content: string;
  messageId: string;
  attachments?: Array<{ content_type: string; url: string; filename?: string; size?: number; asr_refer_text?: string }>;
  replyTarget?: QqReplyTarget;
}

/** 回复目标：单聊/群聊是两个分支（判别式联合），供 handle 里收窄 */
type QqReplyTarget =
  { scope: "c2c"; targetId: string; msgId?: string } | { scope: "group"; targetId: string; msgId?: string };

export interface QQChannelDeps {
  env: PlatformEnv;
  db: DatabaseSync;
  masterKey: Buffer;
  conversations: ConversationStore;
  notifications: NotificationStore;
  now?(): number;
  /** 日志出口（测试可静音） */
  log?(line: string): void;
  /** 机器人构造注入（测试用假 bot；缺省 = 动态 import 官方 SDK） */
  botFactory?(config: { appId: string; appSecret: string }): QqBotLike;
}

/** 文本分段（与微信出站同口径：码点安全、段界优先落换行、各段拼接严格等于原文） */
export function splitTextSegments(text: string, max: number): string[] {
  if (max < 1) throw new Error(`分段上限必须 ≥ 1：${max}`);
  const runes = [...text];
  if (runes.length <= max) return [text];
  const segments: string[] = [];
  let start = 0;
  while (start < runes.length) {
    if (runes.length - start <= max) {
      segments.push(runes.slice(start).join(""));
      break;
    }
    const window = runes.slice(start, start + max);
    let cut = max;
    for (let i = max - 1; i > 0; i--) {
      if (window[i] === "\n") {
        cut = i + 1;
        break;
      }
    }
    segments.push(window.slice(0, cut).join(""));
    start += cut;
  }
  return segments;
}

export class QQChannel implements ImChannelAdapter {
  readonly id = QQ_CHANNEL_ID;
  readonly label = "QQ";
  private bot: QqBotLike | null = null;
  private abort: AbortController | null = null;
  private bindings: ImBindingStore;
  private seen = new Map<string, number>();
  private turnChains = new Map<string, Promise<unknown>>();
  private feedEnsured = new Set<string>();

  constructor(private deps: QQChannelDeps) {
    this.bindings = new ImBindingStore({ db: deps.db, now: () => this.now() });
  }

  private now(): number {
    return this.deps.now?.() ?? this.deps.env.now();
  }

  private log(line: string): void {
    if (this.deps.log) this.deps.log(line);
    else process.stdout.write(`${line}\n`);
  }

  // ── 部署级配置（AppID / AppSecret，密文落库） ─────────────

  private readConfig(): QqConfig | null {
    const row = this.deps.db
      .prepare("SELECT config_enc FROM im_channel_config WHERE channel = ?")
      .get(QQ_CHANNEL_ID) as unknown as { config_enc: string } | undefined;
    if (!row) return null;
    try {
      const parsed = JSON.parse(open(this.deps.masterKey, row.config_enc)) as Partial<QqConfig>;
      if (typeof parsed.appId !== "string" || typeof parsed.appSecret !== "string") return null;
      if (parsed.appId === "" || parsed.appSecret === "") return null;
      return { appId: parsed.appId, appSecret: parsed.appSecret };
    } catch {
      return null; // 主密钥换过或内容损坏：视为未配置，让用户重填
    }
  }

  /** 配置（或替换）机器人凭证并重启连接；返回是否已具备启动条件 */
  async configure(input: { appId: string; appSecret: string }): Promise<void> {
    const appId = input.appId.trim();
    const appSecret = input.appSecret.trim();
    if (appId === "" || appSecret === "") throw new Error("AppID 与 AppSecret 均不能为空");
    this.deps.db
      .prepare(
        "INSERT INTO im_channel_config (channel, config_enc, updated_ts) VALUES (?, ?, ?) ON CONFLICT(channel) DO UPDATE SET config_enc = excluded.config_enc, updated_ts = excluded.updated_ts",
      )
      .run(QQ_CHANNEL_ID, seal(this.deps.masterKey, JSON.stringify({ appId, appSecret })), this.now());
    await this.restart();
  }

  /** 只回显 AppID（Secret 永不回传，与模型 Key 同策略） */
  config(): { configured: boolean; appId?: string; updatedTs?: number } {
    const row = this.deps.db
      .prepare("SELECT config_enc, updated_ts FROM im_channel_config WHERE channel = ?")
      .get(QQ_CHANNEL_ID) as unknown as { config_enc: string; updated_ts: number } | undefined;
    const config = this.readConfig();
    if (!config) return { configured: false };
    return { configured: true, appId: config.appId, ...(row ? { updatedTs: row.updated_ts } : {}) };
  }

  // ── 连接生命周期 ────────────────────────────────────────

  /** 启动（无凭证则静默跳过；重复调用幂等） */
  async start(): Promise<void> {
    if (this.bot !== null) return;
    const config = this.readConfig();
    if (config === null) return;
    const bot = this.deps.botFactory?.(config) ?? (await this.createBot(config));
    this.attach(bot);
  }

  /** 官方 SDK 走动态 import：没装或平台不支持时只是通道起不来，不拖累进程启动 */
  private async createBot(config: QqConfig): Promise<QqBotLike> {
    const mod = (await import("@tencent-connect/qqbot-nodejs")) as unknown as {
      QQBot: new (options: { appId: string; appSecret: string; logger?: unknown }) => QqBotLike;
    };
    return new mod.QQBot({
      appId: config.appId,
      appSecret: config.appSecret,
      logger: {
        info: (m: string) => this.log(`[qq] ${m}`),
        warn: (m: string) => this.log(`[qq] ${m}`),
        error: (m: string) => this.log(`[qq] ${m}`),
      },
    });
  }

  /** 建立连接并挂事件（start 与 restart 共用） */
  private attach(bot: QqBotLike): void {
    bot.on("ready", () => this.log("[qq] 网关已连接"));
    bot.on("resumed", () => this.log("[qq] 网关已恢复"));
    bot.on("disconnected", (payload) => this.log(`[qq] 连接断开：${JSON.stringify(payload)}`));
    bot.on("error", (error) => this.log(`[qq] 可恢复错误：${error instanceof Error ? error.message : String(error)}`));
    bot.on("message", (_ctx, msg) => {
      void this.handle(msg).catch((error) =>
        this.log(`[qq] 入站处理失败：${error instanceof Error ? error.message : String(error)}`),
      );
    });
    this.bot = bot;
    this.abort = new AbortController();
    // start() 自跑到 stop()/abort；失败只影响投递面，不能让进程崩
    void bot.start(this.abort.signal).catch((error) => {
      this.log(`[qq] 网关启动失败（凭证或平台侧问题）：${error instanceof Error ? error.message : String(error)}`);
      this.bot = null;
    });
  }

  async stop(): Promise<void> {
    const bot = this.bot;
    this.bot = null;
    this.abort?.abort();
    this.abort = null;
    bot?.stop();
  }

  private async restart(): Promise<void> {
    await this.stop();
    await this.start();
  }

  // ── 绑定 ────────────────────────────────────────────────

  /** 生成一次性绑定码（用户在 QQ 里把码发给机器人即完成绑定） */
  bindCode(uid: string): { code: string; expiresTs: number } {
    return this.bindings.issueCode(QQ_CHANNEL_ID, uid);
  }

  async unbind(uid: string): Promise<void> {
    this.bindings.unbindUid(uid, QQ_CHANNEL_ID);
    this.feedEnsured.delete(uid);
  }

  status(uid: string): ImChannelStatus {
    const config = this.readConfig();
    const bind = this.bindings.byUid(uid, QQ_CHANNEL_ID);
    const base = { channel: QQ_CHANNEL_ID, label: this.label, configured: config !== null, bound: bind !== null };
    if (bind === null) return base;
    return {
      ...base,
      state: this.bot === null ? "blocked" : "active",
      detail: bind.externalId.slice(-6),
      ...(bind.lastMsgTs !== undefined ? { lastMsgTs: bind.lastMsgTs } : {}),
    };
  }

  // ── 入站 ────────────────────────────────────────────────

  private async handle(msg: QqInboundLike): Promise<void> {
    if (msg.kind !== "c2c") return; // v1 只接单聊：群聊归属未定义（见文件头）
    const externalId = msg.author.id;
    if (externalId === "") return;
    if (this.isDuplicate(msg.messageId)) return;
    const anchor = msg.replyTarget;
    if (anchor === undefined || anchor.scope !== "c2c") return;

    // 绑定码优先：命中即落绑定并回执，不进会话（避免绑定消息污染对话）
    const boundUid = this.bindings.consumeCode(QQ_CHANNEL_ID, externalId, msg.content);
    if (boundUid !== null) {
      this.bindings.touch(QQ_CHANNEL_ID, externalId, msg.messageId, this.now());
      await this.replyTo(
        anchor,
        "绑定成功！以后直接在这里跟我说话就行；定时任务在「IM 通道」页把通知渠道选成「QQ」即可。",
      );
      return;
    }

    const bind = this.bindings.byExternal(QQ_CHANNEL_ID, externalId);
    if (bind === null) {
      await this.replyTo(anchor, "这个 QQ 还没绑定账号——到网页端「IM 通道」页生成一个 6 位绑定码，发给我就行。");
      return;
    }
    this.bindings.touch(QQ_CHANNEL_ID, externalId, msg.messageId, this.now());

    const text = this.inboundText(msg);
    const attachments = await this.inboundAttachments(msg);
    if ("failure" in attachments) {
      await this.replyTo(anchor, attachments.failure);
      return;
    }
    if (text === "" && attachments.blocks.length === 0) {
      await this.replyTo(anchor, "这条消息里没有可读的文字或图片——打字发我，或者发张图。");
      return;
    }
    await this.enqueueTurn(bind.uid, () => this.runTurn(bind.uid, anchor, text, attachments.blocks));
  }

  private isDuplicate(messageId: string): boolean {
    const now = this.now();
    const hit = this.seen.get(messageId);
    if (hit !== undefined) return true;
    this.seen.set(messageId, now);
    if (this.seen.size > DEDUPE_MAX) {
      for (const [id, ts] of this.seen) if (now - ts > 600_000) this.seen.delete(id);
    }
    return false;
  }

  /** 入站文本：正文 + 语音转写（QQ 平台自带 ASR，字段 asr_refer_text） */
  private inboundText(msg: QqInboundLike): string {
    const parts = [msg.content];
    for (const item of msg.attachments ?? []) {
      const asr = item.asr_refer_text ?? "";
      if (asr !== "") parts.push(asr);
    }
    return parts
      .filter((part) => part.trim() !== "")
      .join("\n")
      .trim();
  }

  /** 入站图片 → 附件块（超限/格式不支持给面向用户的说明，不跑回合） */
  private async inboundAttachments(msg: QqInboundLike): Promise<{ blocks: ContentBlock[] } | { failure: string }> {
    const blocks: ContentBlock[] = [];
    let images = 0;
    let total = 0;
    for (const item of msg.attachments ?? []) {
      if (!item.content_type.startsWith("image/")) continue; // 文件/视频 v1 不接（说明见下）
      images += 1;
      if (images > IMAGE_MAX_COUNT) return { failure: `一条消息最多处理 ${IMAGE_MAX_COUNT} 张图片，分开发吧` };
      if ((item.size ?? 0) > IMAGE_MAX_BYTES)
        return { failure: `图片超过 ${Math.round(IMAGE_MAX_BYTES / 1024 / 1024)}MB 上限，压缩后再发` };
      let bytes: Uint8Array;
      try {
        const response = await this.deps.env.fetch(item.url, { method: "GET" });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        if (response.arrayBuffer === undefined) throw new Error("响应不支持二进制读取");
        bytes = new Uint8Array(await response.arrayBuffer());
      } catch (error) {
        this.log(
          `[qq] 图片下载失败（messageId=${msg.messageId}）：${error instanceof Error ? error.message : String(error)}`,
        );
        return { failure: "图片下载失败，稍后重发一次试试" };
      }
      if (bytes.length > IMAGE_MAX_BYTES)
        return { failure: `图片超过 ${Math.round(IMAGE_MAX_BYTES / 1024 / 1024)}MB 上限，压缩后再发` };
      const mediaType = sniffImageType(Buffer.from(bytes));
      if (mediaType === null) return { failure: "收到不支持的图片格式（目前支持 PNG / JPEG / WebP / GIF）" };
      total += bytes.length;
      if (total > ATTACHMENT_TOTAL_MAX_BYTES) return { failure: "这条消息的附件合计过大，分开发吧" };
      blocks.push({ type: "image", mediaType, data: Buffer.from(bytes).toString("base64") });
    }
    const files = (msg.attachments ?? []).filter(
      (item) => !item.content_type.startsWith("image/") && (item.asr_refer_text ?? "") === "",
    );
    if (files.length > 0 && blocks.length === 0) {
      return { failure: "QQ 通道目前只接文字、语音和图片；文件请到网页端上传。" };
    }
    return { blocks };
  }

  // ── 回合 ────────────────────────────────────────────────

  private enqueueTurn<T>(uid: string, run: () => Promise<T>): Promise<T> {
    const prev = this.turnChains.get(uid) ?? Promise.resolve();
    const next = prev.then(run, run);
    this.turnChains.set(
      uid,
      next.then(
        () => undefined,
        () => undefined,
      ),
    );
    return next;
  }

  /** 等该用户回合链排空（测试与关停前用） */
  async idle(uid: string): Promise<void> {
    const chain = this.turnChains.get(uid);
    if (chain !== undefined)
      await chain.then(
        () => undefined,
        () => undefined,
      );
  }

  private async runTurn(
    uid: string,
    anchor: { scope: "c2c"; targetId: string; msgId?: string },
    text: string,
    attachments: ContentBlock[],
  ): Promise<void> {
    await this.ensureFeed(uid);
    const cid = QQ_FEED_CID(uid);
    const agent = await this.deps.conversations.agent(uid, cid);
    const before = agent.sessionLog.readAll().length;
    try {
      await this.deps.conversations.send(uid, cid, text, attachments);
    } catch (error) {
      // 模型不支持看图等配置类错误：给指引，不上抛（重试无意义）
      const message = error instanceof Error ? error.message : String(error);
      if (/multimodal|多模态/i.test(message)) {
        await this.replyTo(anchor, "当前模型不支持看图——到网页端「设置」里换成多模态模型，或直接在网页端发图。");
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
      .filter((segment) => segment !== "")
      .join("\n\n");
    if (reply === "") {
      this.log(`[qq] 回复提取为空，未推送（uid=${uid} cid=${cid}）`);
      return;
    }
    try {
      await this.replyTo(anchor, reply);
    } catch (error) {
      this.log(`[qq] 回复推送失败（uid=${uid} cid=${cid}）：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private async replyTo(anchor: { scope: "c2c"; targetId: string; msgId?: string }, text: string): Promise<void> {
    const bot = this.bot;
    if (bot === null) throw new Error("QQ 通道未启动（凭证未配置或网关未连上）");
    for (const segment of splitTextSegments(text, SEND_SEGMENT_MAX_CHARS)) {
      await bot.sendText(anchor, segment);
    }
  }

  private async ensureFeed(uid: string): Promise<void> {
    if (this.feedEnsured.has(uid)) return;
    this.deps.db
      .prepare("INSERT OR IGNORE INTO conversations (cid, uid, title, pinned, created_ts) VALUES (?, ?, ?, 1, ?)")
      .run(QQ_FEED_CID(uid), uid, QQ_FEED_TITLE, this.now());
    this.feedEnsured.add(uid);
  }

  // ── 主动推送（任务通知） ────────────────────────────────

  /** 推文本到绑定 QQ：主动消息（不带 msg_id）；失败按时分类，调用方据此降级站内。
   * 不用被动消息推送：被动回复必须挂在 5–60 分钟内的入站消息上且有次数上限，提醒场景不可靠。 */
  async push(uid: string, text: string): Promise<ImPushOutcome> {
    if (this.readConfig() === null) return { delivered: false, reason: "unconfigured" };
    const bind = this.bindings.byUid(uid, QQ_CHANNEL_ID);
    if (bind === null) return { delivered: false, reason: "unbound" };
    const bot = this.bot;
    if (bot === null) return { delivered: false, reason: "error", message: "QQ 网关未连接" };
    try {
      for (const segment of splitTextSegments(text, SEND_SEGMENT_MAX_CHARS)) {
        await bot.sendText({ scope: "c2c", targetId: bind.externalId }, segment);
      }
      return { delivered: true };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.log(`[qq] 任务通知推送失败（降级站内）：${message}`);
      // 平台侧关闭「主动消息」/额度用尽时无法区分具体错误码：按文案归类，供装配层给用户可操作指引
      if (/主动|proactive|quota|limit|11244|40054/i.test(message))
        return { delivered: false, reason: "blocked", message };
      return { delivered: false, reason: "error", message };
    }
  }
}
