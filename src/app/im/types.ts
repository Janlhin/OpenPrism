// IM 渠道抽象（2026-12-06）：把「外接即时通讯通道」收敛成一条统一契约。
// 背景：微信 iLink 桥是写死的具体实现（WechatBridge + /api/wechat/*），加第二个通道要么复制它，
// 要么先抽出这条缝。这里只定义契约，具体协议在各自适配层（qq.ts 等），路由与任务通知不感知协议细节。
//
// 三条边界（刻意写死，避免抽象膨胀）：
// 1. 状态与推送都是「按 uid」的——本站数据按用户隔离，通道只是投递面；
// 2. 推送结局必须分类（unbound / rebind / blocked / error），调用方据此决定降级到站内或提示用户；
// 3. 绑定动作不在契约里——有的通道要扫码（微信），有的要发绑定码（QQ），形态天然不同。

/** 推送结局（与微信桥 WechatPushOutcome 同源语义，便于装配层统一降级） */
export type ImPushOutcome =
  | { delivered: true }
    | {
      delivered: false;
      /** unbound=从未绑定（静默）；rebind=绑定失效需重绑；stale-context=平台侧对话窗口过期；
       * blocked=平台侧关闭了主动消息；unconfigured=部署凭证未填；error=其他 */
      reason: "unbound" | "rebind" | "stale-context" | "blocked" | "unconfigured" | "error";
      message?: string;
    };

/** 通道状态（管理页展示用；unconfigured = 部署级凭证未填） */
export interface ImChannelStatus {
  channel: string;
  label: string;
  /** 部署侧是否具备接入凭证（QQ 需要 AppID/AppSecret；微信不需要，用户自带扫码） */
  configured: boolean;
  /** 该用户是否已绑定 */
  bound: boolean;
  /** 绑定细分状态；无绑定 = undefined */
  state?: "active" | "expired" | "blocked";
  /** 给人看的一行补充（如绑定身份后缀、最近互动时间） */
  detail?: string;
  /** 最近一次入站时间（毫秒）；无 = 从未互动 */
  lastMsgTs?: number;
}

/** 一个外接通道必须实现的三件事（绑定动作由通道自己的路由承载） */
export interface ImChannelAdapter {
  readonly id: string;
  readonly label: string;
  status(uid: string): ImChannelStatus;
  /** 主动推送（任务通知）；未绑定/失效要如实分类，不要静默 */
  push(uid: string, text: string): Promise<ImPushOutcome>;
  /** 解绑（同时清理该用户在该通道的所有外部身份） */
  unbind(uid: string): Promise<void>;
}
