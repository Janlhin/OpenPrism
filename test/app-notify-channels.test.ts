// 通知渠道抽象（issue #8）：注册表派发、结局分类、渠道边界隔离。零网络，时钟注入固定值。

import { describe, expect, it } from "vitest";
import {
  imNotifyChannel,
  inAppNotifyChannel,
  NotifyChannelRegistry,
  RETRYABLE,
  sendSafely,
  type NotifyChannel,
  type NotifyStatus,
} from "../src/app/notify-channels";
import type { ImChannelAdapter, ImChannelStatus, ImPushOutcome } from "../src/app/im/types";
import { WECHAT_CONTEXT_THRESHOLDS } from "../src/app/wechat-bridge";
import { NotificationStore } from "../src/app/notify";
import { testDb } from "./helpers-db";

function fakeImAdapter(
  id: string,
  push: (uid: string, text: string) => Promise<ImPushOutcome>,
  status?: Partial<ImChannelStatus>,
): ImChannelAdapter {
  return {
    id,
    label: id,
    status: () => ({ channel: id, label: id, configured: true, bound: true, ...status }),
    push,
    unbind: async () => {},
  };
}

function fakeChannel(id: string, send: (uid: string, payload: { text: string }) => Promise<void>): NotifyChannel {
  return {
    id,
    label: id,
    async send(uid, payload) {
      await send(uid, payload);
      return { status: "delivered" as const };
    },
  };
}

describe("NotifyChannelRegistry 派发与边界隔离", () => {
  it("一个渠道抛异常不影响另一个照常送达；失败归 other 并带上原始消息", async () => {
    const registry = new NotifyChannelRegistry();
    const delivered: string[] = [];
    registry.register(
      fakeChannel("ok", async (_uid, payload) => {
        delivered.push(payload.text);
      }),
    );
    registry.register(
      fakeChannel("boom", async () => {
        throw new Error("boom 炸了");
      }),
    );

    const outcomes = new Map<string, Awaited<ReturnType<typeof sendSafely>>>();
    for (const id of registry.ids()) {
      const channel = registry.get(id)!;
      outcomes.set(id, await sendSafely(channel, "u1", { kind: "task_message", text: "提醒" }));
    }

    expect(delivered).toEqual(["提醒"]);
    expect(outcomes.get("ok")!.status).toBe("delivered");
    const failed = outcomes.get("boom")!;
    expect(failed.status).toBe("other");
    expect(failed.message).toBe("boom 炸了");
  });

  it("注册表按 id 取用；未登记渠道返回 undefined（装配层静默退站内）", () => {
    const registry = new NotifyChannelRegistry();
    registry.register(inAppNotifyChannel(new NotificationStore({ db: testDb(), now: () => 1 })));
    expect(registry.ids()).toEqual(["inapp"]);
    expect(registry.get("inapp")?.label).toBe("站内");
    expect(registry.get("wechat")).toBeUndefined();
  });
});

describe("IM 适配器结局归类", () => {
  type FailureReason = Extract<ImPushOutcome, { delivered: false }>["reason"];
  const CASES: Array<[FailureReason, NotifyStatus]> = [
    ["unbound", "not-found"],
    ["rebind", "auth-failed"],
    ["stale-context", "other"],
    ["blocked", "rate-limited"],
    ["unconfigured", "auth-failed"],
    ["error", "unreachable"],
  ];

  for (const [reason, status] of CASES) {
    it(`reason=${reason} → ${status}`, async () => {
      const adapter = fakeImAdapter("qq", async () => ({
        delivered: false,
        reason,
        message: "细节",
      }));
      const channel = imNotifyChannel(adapter, { now: () => 0 });
      const outcome = await channel.send("u1", { kind: "task_message", text: "hi" });
      expect(outcome.status).toBe(status);
      // 窗口过期要把自救办法带进消息，其余失败原样透传适配器给的细节
      expect(outcome.message).toBe(
        reason === "stale-context" ? "对话窗口过期：在qq里给机器人随便回一句话即可恢复" : "细节",
      );
    });
  }

  it("delivered 原样回 delivered，不挂 message", async () => {
    const adapter = fakeImAdapter("qq", async () => ({ delivered: true }));
    const channel = imNotifyChannel(adapter, { now: () => 0 });
    const outcome = await channel.send("u1", { kind: "task_message", text: "hi" });
    expect(outcome).toEqual({ status: "delivered" });
  });

  it("适配器内部抛错：边界归 other，不外抛打断派发", async () => {
    const adapter = fakeImAdapter("qq", async () => {
      throw new Error("网关断了");
    });
    const channel = imNotifyChannel(adapter, { now: () => 0 });
    const outcome = await sendSafely(channel, "u1", { kind: "task_message", text: "hi" });
    expect(outcome.status).toBe("other");
    expect(outcome.message).toBe("网关断了");
  });
});

describe("微信适配层保活引导", () => {
  it("上下文临近过期时正文内嵌回复引导；其他渠道不加", async () => {
    const now = 10_000_000;
    const stale = now - WECHAT_CONTEXT_THRESHOLDS.warnMs - 1;
    const wechatSent: string[] = [];
    const wechat = imNotifyChannel(
      fakeImAdapter(
        "wechat",
        async (_uid, text) => {
          wechatSent.push(text);
          return { delivered: true };
        },
        { lastMsgTs: stale },
      ),
      { now: () => now },
    );
    await wechat.send("u1", { kind: "task_message", text: "该睡觉了" });
    expect(wechatSent[0]).toContain("随手回一个字");

    const qqSent: string[] = [];
    const qq = imNotifyChannel(
      fakeImAdapter(
        "qq",
        async (_uid, text) => {
          qqSent.push(text);
          return { delivered: true };
        },
        { lastMsgTs: stale },
      ),
      { now: () => now },
    );
    await qq.send("u1", { kind: "task_message", text: "该睡觉了" });
    expect(qqSent[0]).toBe("该睡觉了");
  });
});

describe("RETRYABLE 直映射", () => {
  it("只有限流与连不上可重试；凭证/身份、目标不存在、其他不重试", () => {
    expect(RETRYABLE["rate-limited"]).toBe(true);
    expect(RETRYABLE.unreachable).toBe(true);
    expect(RETRYABLE["auth-failed"]).toBe(false);
    expect(RETRYABLE["not-found"]).toBe(false);
    expect(RETRYABLE.other).toBe(false);
  });
});
