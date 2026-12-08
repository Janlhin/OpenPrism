// IM 通道注册表（2026-12-06）：把具体通道适配器装进一张表，供 HTTP 路由与任务通知按 id 取用。
// 微信不重写：既有 WechatBridge 是被多处依赖的具体类，这里用一层薄适配器接进统一契约，
// 老路由（/api/wechat/*）保持原样，新路由（/api/im/*）只读状态与解绑——两套共存，不做兼容分支。

import type { WechatBridge } from "../wechat-bridge";
import type { QQChannel } from "./qq";
import type { ImChannelAdapter, ImChannelStatus, ImPushOutcome } from "./types";

/** 微信通道适配器（包一层，语义仍是 iLink 桥） */
export function wechatAdapter(bridge: WechatBridge): ImChannelAdapter {
  return {
    id: "wechat",
    label: "微信",
    status(uid: string): ImChannelStatus {
      const status = bridge.status(uid);
      return {
        channel: "wechat",
        label: "微信",
        configured: true, // 用户自带扫码，无部署级凭证
        bound: status.bound,
        ...(status.bound ? { state: status.state } : {}),
        ...(status.ilinkBotId !== undefined ? { detail: status.ilinkBotId.slice(-6) } : {}),
        ...(status.lastMsgTs !== undefined ? { lastMsgTs: status.lastMsgTs } : {}),
      };
    },
    async push(uid: string, text: string): Promise<ImPushOutcome> {
      const outcome = await bridge.pushToWechat(uid, text);
      if (outcome.delivered) return { delivered: true };
      return {
        delivered: false,
        reason: outcome.reason,
        ...(outcome.message !== undefined ? { message: outcome.message } : {}),
      };
    },
    async unbind(uid: string): Promise<void> {
      await bridge.unbind(uid);
    },
  };
}

export class ImChannelRegistry {
  private adapters = new Map<string, ImChannelAdapter>();

  register(adapter: ImChannelAdapter): void {
    this.adapters.set(adapter.id, adapter);
  }

  get(id: string): ImChannelAdapter | undefined {
    return this.adapters.get(id);
  }

  ids(): string[] {
    return [...this.adapters.keys()];
  }

  status(uid: string): ImChannelStatus[] {
    return [...this.adapters.values()].map((adapter) => adapter.status(uid));
  }
}

/** 装配期便利构造：微信 + QQ，外加后续通道（Telegram / Discord / WhatsApp） */
export function createImRegistry(deps: {
  wechat: WechatBridge;
  qq: QQChannel;
  extras?: ImChannelAdapter[];
}): ImChannelRegistry {
  const registry = new ImChannelRegistry();
  registry.register(wechatAdapter(deps.wechat));
  registry.register(deps.qq);
  for (const adapter of deps.extras ?? []) registry.register(adapter);
  return registry;
}
