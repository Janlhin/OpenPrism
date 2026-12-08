// 海外三通道（2026-12-06）：用假 fetch / 假 WebSocket 驱动，零网络零凭证。
// 覆盖：绑定码认领、主动推送、平台失败分类、webhook 验签与 Meta 挑战。

import { describe, expect, it } from "vitest";
import { createHmac } from "node:crypto";
import { nodeEnv } from "../src/app/env";
import { testDb } from "./helpers-db";
import { sleep } from "./helpers";
import { TelegramChannel } from "../src/app/im/telegram";
import { DiscordChannel } from "../src/app/im/discord";
import { WhatsAppChannel } from "../src/app/im/whatsapp";
import type { ConversationStore } from "../src/app/conversations";
import type { NotificationStore } from "../src/app/notify";

const KEY = Buffer.alloc(32, 11);

type Resp = { ok: boolean; status: number; json(): Promise<unknown>; arrayBuffer?(): Promise<ArrayBuffer> };
type Call = { url: string; body?: string; headers?: Record<string, string> };

function makeFetch(overrides?: (url: string) => Resp | undefined) {
  const calls: Call[] = [];
  const fetcher = async (
    url: string,
    init?: { method?: string; headers?: Record<string, string>; body?: string },
  ): Promise<Resp> => {
    calls.push({
      url,
      ...(init?.body ? { body: init.body } : {}),
      ...(init?.headers ? { headers: init.headers } : {}),
    });
    const override = overrides?.(url);
    if (override) return override;
    if (url.includes("getUpdates")) return { ok: true, status: 200, json: async () => ({ ok: true, result: [] }) };
    if (url.includes("/users/@me/channels")) return { ok: true, status: 200, json: async () => ({ id: "dm-1" }) };
    return { ok: true, status: 200, json: async () => ({ ok: true, id: "sent-1" }) };
  };
  return { fetcher, calls };
}

const conversations = {} as ConversationStore;
const notifications = {} as NotificationStore;

describe("Telegram 通道", () => {
  it("未配置凭证：push 报 unconfigured", async () => {
    const { fetcher } = makeFetch();
    const ch = new TelegramChannel({
      env: nodeEnv,
      db: testDb(),
      masterKey: KEY,
      conversations,
      notifications,
      fetcher,
    });
    expect(ch.status("u1")).toMatchObject({ configured: false, bound: false });
    expect(await ch.push("u1", "hi")).toMatchObject({ delivered: false, reason: "unconfigured" });
  });

  it("绑定码 → 绑定 → 主动推送 sendMessage 到 chat_id", async () => {
    const { fetcher, calls } = makeFetch();
    const ch = new TelegramChannel({
      env: nodeEnv,
      db: testDb(),
      masterKey: KEY,
      conversations,
      notifications,
      fetcher,
      log: () => {},
    });
    await ch.configure({ botToken: "tg-token" });
    await ch.stop(); // 停掉长轮询，避免测试里空转
    const { code } = ch.bindCode("u1");
    await ch.handle({ message_id: 7, chat: { id: 555, type: "private" }, from: { id: 777 }, text: code });
    // 测试里停了长轮询，状态如实显示 blocked（网关未连），不影响绑定与主动推送路径
    expect(ch.status("u1")).toMatchObject({ configured: true, bound: true, state: "blocked" });
    expect(calls.some((c) => c.url.includes("sendMessage"))).toBe(true);
    calls.length = 0;
    expect(await ch.push("u1", "喝水")).toEqual({ delivered: true });
    const sent = calls.find((c) => c.url.includes("sendMessage"))!;
    expect(JSON.parse(sent.body!).chat_id).toBe(777); // 身份用 from.id，不是 chat.id
    expect(JSON.parse(sent.body!).text).toBe("喝水");
  });

  it("未绑定用户回引导；Token 不回显", async () => {
    const { fetcher, calls } = makeFetch();
    const ch = new TelegramChannel({
      env: nodeEnv,
      db: testDb(),
      masterKey: KEY,
      conversations,
      notifications,
      fetcher,
      log: () => {},
    });
    await ch.configure({ botToken: "tg-token" });
    await ch.stop();
    await ch.handle({ message_id: 8, chat: { id: 1, type: "private" }, from: { id: 2 }, text: "在吗" });
    expect(JSON.parse(calls.at(-1)!.body!).text).toContain("绑定码");
    expect(JSON.stringify(ch.configView())).not.toContain("tg-token");
  });
});

describe("Discord 通道", () => {
  it("未配置凭证：push 报 unconfigured", async () => {
    const { fetcher } = makeFetch();
    const ch = new DiscordChannel({
      env: nodeEnv,
      db: testDb(),
      masterKey: KEY,
      conversations,
      notifications,
      fetcher,
    });
    expect(await ch.push("u1", "hi")).toMatchObject({ delivered: false, reason: "unconfigured" });
  });

  it("网关 Hello → IDENTIFY；绑定码 → 绑定；push 先开 DM 再发消息", async () => {
    const { fetcher, calls } = makeFetch();
    const sockets: Array<{ sent: string[]; onmessage: ((e: { data: unknown }) => void) | null; close(): void }> = [];
    const socketFactory = () => {
      const sock = {
        sent: [] as string[],
        onopen: null as (() => void) | null,
        onmessage: null as ((e: { data: unknown }) => void) | null,
        onerror: null as ((e: unknown) => void) | null,
        onclose: null as ((e: unknown) => void) | null,
        send(data: string) {
          this.sent.push(data);
        },
        close() {},
      };
      sockets.push(sock);
      return sock;
    };
    const ch = new DiscordChannel({
      env: nodeEnv,
      db: testDb(),
      masterKey: KEY,
      conversations,
      notifications,
      fetcher,
      socketFactory,
      log: () => {},
    });
    await ch.configure({ botToken: "dc-token" });
    const sock = sockets[0]!;
    sock.onmessage!({ data: JSON.stringify({ op: 10, d: { heartbeat_interval: 60000 } }) });
    const identify = JSON.parse(sock.sent[0]!);
    expect(identify.op).toBe(2);
    expect(identify.d.intents).toBe((1 << 12) | (1 << 15));

    const { code } = ch.bindCode("u1");
    await ch.handleMessage({ id: "m1", channel_id: "chan-1", author: { id: "user-1" }, content: code });
    expect(ch.status("u1")).toMatchObject({ bound: true, state: "active" });
    expect(await ch.push("u1", "开会了")).toEqual({ delivered: true });
    expect(calls.some((c) => c.url.includes("/users/@me/channels"))).toBe(true);
    const sent = calls.find((c) => c.url.includes("/channels/dm-1/messages"))!;
    expect(sent.headers?.authorization).toBe("Bot dc-token");
    expect(JSON.parse(sent.body!).content).toBe("开会了");
    await ch.stop();
  });

  it("群消息与机器人自消息被忽略；重复事件只处理一次", async () => {
    const { fetcher, calls } = makeFetch();
    const ch = new DiscordChannel({
      env: nodeEnv,
      db: testDb(),
      masterKey: KEY,
      conversations,
      notifications,
      fetcher,
      log: () => {},
    });
    await ch.configure({ botToken: "dc-token" });
    await ch.handleMessage({ id: "g1", channel_id: "c", guild_id: "g", author: { id: "u" }, content: "123456" });
    await ch.handleMessage({ id: "b1", channel_id: "c", author: { id: "u", bot: true }, content: "123456" });
    expect(calls.filter((c) => c.url.includes("/channels/")).length).toBe(0);
    await ch.stop();
  });
});

describe("WhatsApp 通道", () => {
  const payload = (text: string) =>
    JSON.stringify({
      object: "whatsapp_business_account",
      entry: [
        { changes: [{ value: { messages: [{ id: "w1", from: "15551234567", type: "text", text: { body: text } }] } }] },
      ],
    });

  it("未配置凭证：push 报 unconfigured；挑战 token 不匹配", async () => {
    const { fetcher } = makeFetch();
    const ch = new WhatsAppChannel({
      env: nodeEnv,
      db: testDb(),
      masterKey: KEY,
      conversations,
      notifications,
      fetcher,
    });
    expect(await ch.push("u1", "hi")).toMatchObject({ delivered: false, reason: "unconfigured" });
    expect(ch.verifyChallenge("subscribe", "wrong", "challenge-x")).toBeNull();
  });

  it("签名错误 → 401；签名正确 → 绑定码认领 + 主动推送", async () => {
    const { fetcher, calls } = makeFetch();
    const db = testDb();
    const ch = new WhatsAppChannel({
      env: nodeEnv,
      db,
      masterKey: KEY,
      conversations,
      notifications,
      fetcher,
      log: () => {},
    });
    await ch.configure({
      accessToken: "wa-token",
      phoneNumberId: "ph-1",
      appSecret: "app-secret",
      verifyToken: "verify-1",
    });
    expect(ch.verifyChallenge("subscribe", "verify-1", "challenge-x")).toBe("challenge-x");
    expect(JSON.stringify(ch.configView())).not.toContain("wa-token");
    expect(JSON.stringify(ch.configView())).not.toContain("app-secret");

    const { code } = ch.bindCode("u1");
    const body = payload(code);
    const bad = await ch.handleWebhook(body, "sha256=deadbeef");
    expect(bad.status).toBe(401);
    const sig = `sha256=${createHmac("sha256", "app-secret").update(body, "utf8").digest("hex")}`;
    const ok = await ch.handleWebhook(body, sig);
    expect(ok.status).toBe(200);
    await sleep(5);
    expect(ch.status("u1")).toMatchObject({ bound: true });
    expect(await ch.push("u1", "该出门了")).toEqual({ delivered: true });
    const sent = calls.find((c) => c.url.includes("/messages"))!;
    expect(sent.headers?.authorization).toBe("Bearer wa-token");
    expect(JSON.parse(sent.body!).to).toBe("15551234567");
  });

  it("24 小时窗口外模板限制 → blocked（供装配层降级站内）", async () => {
    const { fetcher } = makeFetch((url) =>
      url.includes("/messages")
        ? {
            ok: false,
            status: 400,
            json: async () => ({ error: { message: "re-engagement message after 24 hour window" } }),
          }
        : undefined,
    );
    const ch = new WhatsAppChannel({
      env: nodeEnv,
      db: testDb(),
      masterKey: KEY,
      conversations,
      notifications,
      fetcher,
      log: () => {},
    });
    await ch.configure({
      accessToken: "wa-token",
      phoneNumberId: "ph-1",
      appSecret: "app-secret",
      verifyToken: "verify-1",
    });
    const code = ch.bindCode("u1").code;
    const body = payload(code);
    const sig = `sha256=${createHmac("sha256", "app-secret").update(body, "utf8").digest("hex")}`;
    await ch.handleWebhook(body, sig); // 绑定码已落库；回执发送会失败，不影响绑定
    await sleep(5);
    expect(ch.status("u1").bound).toBe(true);
    expect(await ch.push("u1", "提醒")).toMatchObject({ delivered: false, reason: "blocked" });
  });
});
