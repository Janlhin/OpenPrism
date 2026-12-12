// 通知渠道抽象（issue #8）：一个渠道一个实现，任务推送路径只按 id 从注册表取渠道派发，
// 业务代码里不再写 if/else 认渠道。推送结局按「要不要重试」分类；新增渠道只需补一个实现文件，业务侧不改。

import type { NotificationStore, NotifyPayload } from "./notify";
import type { ImChannelAdapter, ImPushOutcome } from "./im/types";
import { withContextNudge } from "./wechat-bridge";

/** 推送结局分类：delivered 成功；其余五类失败各对应一条明确处置口径（见 RETRYABLE）。
 * auth-failed=凭证/身份失效（要人工重绑或填凭证）；not-found=未绑定或目标对话不存在；
 * rate-limited=平台限流/暂不接受主动消息；unreachable=通道连不上（网络/网关抖动）；other=其他不明原因。 */
export type NotifyStatus = "delivered" | "auth-failed" | "not-found" | "rate-limited" | "unreachable" | "other";

export interface NotifyOutcome {
  status: NotifyStatus;
  /** 渠道给的原始错误消息（落站内提示时给人看） */
  message?: string;
}

/** 分类到「要不要重试」的直映射：限流与连不上是瞬时抖动，退避后可重试；其余重试无用，先走人工处置。 */
export const RETRYABLE: Readonly<Record<Exclude<NotifyStatus, "delivered">, boolean>> = {
  "auth-failed": false,
  "not-found": false,
  "rate-limited": true,
  unreachable: true,
  other: false,
};

/** 一个通知渠道必须实现的唯一方法：按 uid 投一条 payload，结局分类返回，不许只报布尔。 */
export interface NotifyChannel {
  readonly id: string;
  readonly label: string;
  send(uid: string, payload: NotifyPayload): Promise<NotifyOutcome>;
}

/** 站内渠道（永远在线的兜底）：落 notifications 表。 */
export function inAppNotifyChannel(store: NotificationStore): NotifyChannel {
  return {
    id: "inapp",
    label: "站内",
    async send(uid, payload) {
      await store.push(uid, payload);
      return { status: "delivered" };
    },
  };
}

type ImFailureReason = Extract<ImPushOutcome, { delivered: false }>["reason"];

/** IM 适配器 reason → 通知分类的归并表：协议细节在适配层收掉，业务路径只看通知分类。
 *  stale-context 特意归 other 而不是 not-found：not-found 在装配层被当作「用户本无期待」静默处理，
 *  而对话窗口过期是已知、能自己救回来的情形——静默会让用户永远不知道这条提醒为什么没到。 */
const IM_REASON_STATUS: Record<ImFailureReason, NotifyStatus> = {
  unbound: "not-found",
  rebind: "auth-failed",
  "stale-context": "other",
  blocked: "rate-limited",
  unconfigured: "auth-failed",
  error: "unreachable",
};

/** IM 适配器 → 通知渠道的薄适配：复用既有 ImChannelAdapter，不重写投递协议；
 *  协议差异（如微信上下文保活引导）留在适配层，任务推送路径不感知。 */
export function imNotifyChannel(adapter: ImChannelAdapter, deps: { now(): number }): NotifyChannel {
  return {
    id: adapter.id,
    label: adapter.label,
    async send(uid, payload) {
      const status = adapter.status(uid);
      const text =
        adapter.id === "wechat" ? withContextNudge(payload.text, status.lastMsgTs, deps.now()) : payload.text;
      const outcome = await adapter.push(uid, text);
      if (outcome.delivered) return { status: "delivered" };
      // 窗口过期：把自救办法带进消息，装配层原样拼进站内提示，用户照着做就能恢复
      const message =
        outcome.reason === "stale-context"
          ? `对话窗口过期：在${adapter.label}里给机器人随便回一句话即可恢复`
          : outcome.message;
      return {
        status: IM_REASON_STATUS[outcome.reason],
        ...(message !== undefined ? { message } : {}),
      };
    },
  };
}

/** 渠道注册表：装配期把各实现装进来，派发按 id 取用；新增渠道不改业务路径。 */
export class NotifyChannelRegistry {
  private channels = new Map<string, NotifyChannel>();

  register(channel: NotifyChannel): void {
    this.channels.set(channel.id, channel);
  }

  get(id: string): NotifyChannel | undefined {
    return this.channels.get(id);
  }

  ids(): string[] {
    return [...this.channels.keys()];
  }
}

/** 渠道边界隔离：实现内部抛错不收口成静默成功，归到 other 并把原始消息带出来——
 *  一个渠道挂了不影响其他渠道继续投，失败也如实上报分类。 */
export async function sendSafely(channel: NotifyChannel, uid: string, payload: NotifyPayload): Promise<NotifyOutcome> {
  try {
    return await channel.send(uid, payload);
  } catch (error) {
    return { status: "other", message: error instanceof Error ? error.message : String(error) };
  }
}
