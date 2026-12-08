// IM 通道抽象 + QQ 适配层（2026-12-06）：绑定码认领、去重、主动推送分类、分段。
// 用假 bot 驱动，零网络零凭证——真机行为（网关重连、平台配额）不在单测范围。

import { describe, expect, it } from "vitest";
import { nodeEnv } from "../src/app/env";
import { testDb } from "./helpers-db";
import { sleep } from "./helpers";
import { extractBindCode, ImBindingStore } from "../src/app/im/bindings";
import { QQChannel, splitTextSegments } from "../src/app/im/qq";
import type { ConversationStore } from "../src/app/conversations";
import type { NotificationStore } from "../src/app/notify";

const KEY = Buffer.alloc(32, 7);

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Handler = (...args: any[]) => unknown;

/** 假机器人：只实现桥用到的五个方法，事件由测试手动触发 */
class FakeBot {
  readonly handlers = new Map<string, Handler[]>();
  readonly sent: Array<{ target: { scope: "c2c"; targetId: string; msgId?: string }; content: string }> = [];
  started = false;
  stopped = false;
  failSend: Error | null = null;

  on(event: string, handler: Handler): this {
    const list = this.handlers.get(event) ?? [];
    list.push(handler);
    this.handlers.set(event, list);
    return this;
  }

  async start(): Promise<void> {
    this.started = true;
  }

  stop(): void {
    this.stopped = true;
  }

  async sendText(target: { scope: "c2c"; targetId: string; msgId?: string }, content: string): Promise<unknown> {
    if (this.failSend !== null) throw this.failSend;
    this.sent.push({ target, content });
    return { id: `m-${this.sent.length}` };
  }

  /** 模拟平台推送一条入站消息 */
  emitMessage(msg: {
    kind?: "c2c" | "group";
    authorId: string;
    content: string;
    messageId: string;
    asr?: string;
  }): void {
    for (const handler of this.handlers.get("message") ?? []) {
      void handler(
        {},
        {
          kind: msg.kind ?? "c2c",
          author: { id: msg.authorId },
          content: msg.content,
          messageId: msg.messageId,
          replyTarget: { scope: msg.kind ?? "c2c", targetId: msg.authorId, msgId: msg.messageId },
          ...(msg.asr !== undefined
            ? {
                attachments: [{ content_type: "voice", url: "https://example.invalid/v.wav", asr_refer_text: msg.asr }],
              }
            : {}),
        },
      );
    }
  }
}

function makeChannel(options?: { bot?: FakeBot; now?: () => number }) {
  const db = testDb();
  const bot = options?.bot ?? new FakeBot();
  const notifications: Array<{ kind: string; text: string }> = [];
  const channel = new QQChannel({
    env: nodeEnv,
    db,
    masterKey: KEY,
    // handle 的「绑定码 / 未绑定」两条路径在进会话之前就返回，不需要真实会话池
    conversations: {} as ConversationStore,
    notifications: {
      push: async (_uid: string, payload: { kind: string; text: string }) => notifications.push(payload),
    } as unknown as NotificationStore,
    now: options?.now ?? (() => 1_700_000_000_000),
    log: () => {},
    botFactory: () => bot,
  });
  return { db, bot, channel, notifications };
}

describe("绑定码", () => {
  it("抽取：六位数字，前后可有文字；五位/七位不匹配", () => {
    expect(extractBindCode("123456")).toBe("123456");
    expect(extractBindCode("绑定 123456")).toBe("123456");
    expect(extractBindCode("/bind 987654 谢谢")).toBe("987654");
    expect(extractBindCode("12345")).toBeNull();
    expect(extractBindCode("1234567")).toBeNull();
    expect(extractBindCode("没有数字")).toBeNull();
  });

  it("一次性：首次认领落绑定，重复认领返回 null；换通道不认", () => {
    const store = new ImBindingStore({ db: testDb(), now: () => 1000 });
    const { code } = store.issueCode("qq", "u1");
    expect(store.consumeCode("wechat", "openid-1", code)).toBeNull(); // 通道隔离
    expect(store.consumeCode("qq", "openid-1", code)).toBe("u1");
    expect(store.consumeCode("qq", "openid-2", code)).toBeNull(); // 已被消费
    expect(store.byExternal("qq", "openid-1")?.uid).toBe("u1");
  });

  it("过期码不认领；重新生成会让旧码作废；同 uid 改绑覆盖旧身份", () => {
    let now = 0;
    const store = new ImBindingStore({ db: testDb(), now: () => now });
    const first = store.issueCode("qq", "u1", { ttlMs: 1000 });
    now = 2000;
    expect(store.consumeCode("qq", "openid-1", first.code)).toBeNull(); // 过期
    const second = store.issueCode("qq", "u1");
    expect(store.consumeCode("qq", "openid-1", first.code)).toBeNull();
    expect(store.consumeCode("qq", "openid-1", second.code)).toBe("u1");
    // 同 uid 换身份：旧身份解绑，新身份生效（一用户一身份，防分叉）
    store.bind("qq", "openid-2", "u1");
    expect(store.byExternal("qq", "openid-1")).toBeNull();
    expect(store.byExternal("qq", "openid-2")?.uid).toBe("u1");
  });
});

describe("QQ 通道（假 bot）", () => {
  it("未配置凭证：status.configured=false，push 报 unconfigured", async () => {
    const { channel } = makeChannel();
    expect(channel.status("u1")).toMatchObject({ channel: "qq", configured: false, bound: false });
    expect(await channel.push("u1", "hi")).toMatchObject({ delivered: false, reason: "unconfigured" });
  });

  it("配置后启动：发绑定码完成绑定，随后可主动推送", async () => {
    const { channel, bot } = makeChannel();
    await channel.configure({ appId: "app-1", appSecret: "secret-1" });
    expect(bot.started).toBe(true);
    expect(channel.config()).toMatchObject({ configured: true, appId: "app-1" }); // Secret 不回传

    const { code } = channel.bindCode("u1");
    bot.emitMessage({ authorId: "openid-a", content: code, messageId: "m1" });
    await sleep(5);
    expect(bot.sent[0]?.content).toContain("绑定成功");
    expect(channel.status("u1")).toMatchObject({ bound: true, state: "active" });

    const outcome = await channel.push("u1", "喝水时间到了");
    expect(outcome).toEqual({ delivered: true });
    // 主动消息不带 msg_id（不占用被动回复窗口）
    expect(bot.sent.at(-1)).toMatchObject({ target: { scope: "c2c", targetId: "openid-a" }, content: "喝水时间到了" });
    expect(bot.sent.at(-1)?.target.msgId).toBeUndefined();
  });

  it("未绑定的 QQ 消息：回引导，不落绑定", async () => {
    const { channel, bot } = makeChannel();
    await channel.configure({ appId: "app-1", appSecret: "secret-1" });
    bot.emitMessage({ authorId: "openid-x", content: "在吗", messageId: "m9" });
    await sleep(5);
    expect(bot.sent[0]?.content).toContain("绑定码");
    expect(channel.status("u1").bound).toBe(false);
  });

  it("同一 msg_id 重复推送只处理一次（平台会重复投递）", async () => {
    const { channel, bot } = makeChannel();
    await channel.configure({ appId: "app-1", appSecret: "secret-1" });
    const { code } = channel.bindCode("u1");
    bot.emitMessage({ authorId: "openid-a", content: code, messageId: "dup-1" });
    await sleep(5);
    bot.emitMessage({ authorId: "openid-a", content: code, messageId: "dup-1" });
    await sleep(5);
    expect(bot.sent.length).toBe(1);
  });

  it("群聊消息不进单聊路径（v1 只接 C2C）", async () => {
    const { channel, bot } = makeChannel();
    await channel.configure({ appId: "app-1", appSecret: "secret-1" });
    bot.emitMessage({ authorId: "group-member", content: "@机器人 123456", messageId: "g1", kind: "group" });
    await sleep(5);
    expect(bot.sent.length).toBe(0);
  });

  it("推送失败分类：平台拒绝主动消息 → blocked（装配层据此降级站内）", async () => {
    const { channel, bot } = makeChannel();
    await channel.configure({ appId: "app-1", appSecret: "secret-1" });
    const { code } = channel.bindCode("u1");
    bot.emitMessage({ authorId: "openid-a", content: code, messageId: "m2" });
    await sleep(5);
    bot.failSend = new Error("主动消息已被用户关闭");
    expect(await channel.push("u1", "x")).toMatchObject({ delivered: false, reason: "blocked" });
    bot.failSend = new Error("网络抖动");
    expect(await channel.push("u1", "x")).toMatchObject({ delivered: false, reason: "error" });
  });

  it("解绑后 status.bound=false 且 push 报 unbound", async () => {
    const { channel, bot } = makeChannel();
    await channel.configure({ appId: "app-1", appSecret: "secret-1" });
    const { code } = channel.bindCode("u1");
    bot.emitMessage({ authorId: "openid-a", content: code, messageId: "m3" });
    await sleep(5);
    await channel.unbind("u1");
    expect(channel.status("u1").bound).toBe(false);
    expect(await channel.push("u1", "x")).toMatchObject({ delivered: false, reason: "unbound" });
  });
});

describe("出站分段", () => {
  it("超长按码点切分，优先落在换行，拼接严格等于原文", () => {
    const text = `${"a".repeat(10)}\n${"b".repeat(40)}`;
    const segments = splitTextSegments(text, 20);
    expect(segments.join("")).toBe(text);
    expect(segments[0]).toBe(`${"a".repeat(10)}\n`); // 换行归前段
    expect(segments.every((s) => [...s].length <= 20)).toBe(true);
  });

  it("短文本不分段；emoji 不被撕裂", () => {
    expect(splitTextSegments("短文本", 1500)).toEqual(["短文本"]);
    const emoji = "🙂".repeat(30);
    const segments = splitTextSegments(emoji, 7);
    expect(segments.join("")).toBe(emoji);
    expect(segments.every((s) => [...s].length <= 7)).toBe(true);
  });
});
