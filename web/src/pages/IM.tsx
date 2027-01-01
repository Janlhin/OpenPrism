// IM 通道页（2026-09-27 微信桥）：微信机器人（iLink）扫码绑定。
// 绑定后：微信里直接对话（进「微信对话」会话，web 同步可见）；图片/文本文件/语音（转写）可发（2026-10-11）；定时任务通知渠道可选「微信机器人」。

import { useCallback, useEffect, useRef, useState } from "react";
import { QRCodeSVG } from "qrcode.react";
import { api2, apiIm, type AgentLoose, type ImChannelStatus, type WechatBindState } from "../api";
import { useDialogA11y } from "../dialogA11y";
import { CloseIcon } from "../icons";
import { useI18n, type MsgKey } from "../i18n";

type ScanPhase = "idle" | "waiting" | "scaned" | "expired";

/** 海外通道规格（2026-12-06）：三通道共用一套配置/绑定交互，差异只在字段与文案 key */
interface ChannelSpec {
  id: "telegram" | "discord" | "whatsapp";
  badge: string;
  descKey: MsgKey;
  fields: Array<{ key: string; label: string; password?: boolean }>;
}
const OVERSEAS_CHANNELS: ChannelSpec[] = [
  {
    id: "telegram",
    badge: "TG",
    descKey: "im.telegram.desc",
    fields: [{ key: "botToken", label: "Bot Token", password: true }],
  },
  {
    id: "discord",
    badge: "DC",
    descKey: "im.discord.desc",
    fields: [{ key: "botToken", label: "Bot Token", password: true }],
  },
  {
    id: "whatsapp",
    badge: "WA",
    descKey: "im.whatsapp.desc",
    fields: [
      { key: "phoneNumberId", label: "Phone Number ID" },
      { key: "accessToken", label: "Access Token", password: true },
      { key: "appSecret", label: "App Secret", password: true },
      { key: "verifyToken", label: "Verify Token" },
      { key: "apiVersion", label: "Graph API Version" },
    ],
  },
];

function OverseasChannelCard({
  spec,
  status,
  initial,
  onChanged,
}: {
  spec: ChannelSpec;
  status: ImChannelStatus | undefined;
  initial: { configured: boolean; public: Record<string, string> };
  onChanged: () => void;
}) {
  const { t } = useI18n();
  const [configured, setConfigured] = useState(initial.configured);
  const [visible, setVisible] = useState(initial.public);
  const [draft, setDraft] = useState<Record<string, string>>({});
  const [code, setCode] = useState<{ code: string; expiresTs: number } | null>(null);
  const [busy, setBusy] = useState(false);

  const save = async () => {
    setBusy(true);
    try {
      await apiIm.imConfigure(spec.id, draft);
      setConfigured(true);
      setVisible((await apiIm.imConfig(spec.id)).public);
      setDraft({});
      onChanged();
    } catch (e) {
      window.alert(String((e as Error).message));
    } finally {
      setBusy(false);
    }
  };
  const genCode = async () => {
    setBusy(true);
    try {
      setCode(await apiIm.imBindCode(spec.id));
    } catch (e) {
      window.alert(String((e as Error).message));
    } finally {
      setBusy(false);
    }
  };
  const unbind = async () => {
    setBusy(true);
    try {
      await apiIm.unbindChannel(spec.id);
      setCode(null);
      onChanged();
    } catch (e) {
      window.alert(String((e as Error).message));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="mt-4 rounded-xl border border-line bg-surface p-4">
      <div className="flex items-center gap-3">
        <div className="flex h-10 w-10 items-center justify-center rounded-lg bg-surface2 text-xs font-semibold text-ink2">
          {spec.badge}
        </div>
        <div className="min-w-0 flex-1">
          <div className="text-[15px] font-semibold text-ink">
            {spec.id === "whatsapp" ? "WhatsApp" : spec.id === "telegram" ? "Telegram" : "Discord"}
          </div>
          <div className="text-xs text-ink3">{t(spec.descKey)}</div>
        </div>
        {status?.bound ? (
          <span className="rounded-full bg-accent3 px-2.5 py-1 text-xs text-accent">{t("im.wechat.bound")}</span>
        ) : configured ? (
          <span className="rounded-full bg-surface2 px-2.5 py-1 text-xs text-ink3">{t("im.wechat.unbound")}</span>
        ) : (
          <span className="rounded-full bg-warm2 px-2.5 py-1 text-xs text-warm">{t("im.qq.unconfigured")}</span>
        )}
      </div>

      <div className="mt-3 space-y-2 border-t border-line pt-3">
        {!configured ? (
          <>
            {spec.fields.map((field) => (
              <input
                key={field.key}
                className="w-full rounded-lg border border-line bg-surface px-3 py-2 text-sm text-ink placeholder:text-ink3"
                placeholder={field.label}
                type={field.password === true ? "password" : "text"}
                value={draft[field.key] ?? ""}
                onChange={(e) => setDraft((prev) => ({ ...prev, [field.key]: e.target.value }))}
              />
            ))}
            <div className="flex justify-end">
              <button
                className="rounded-lg bg-accent2 px-3.5 py-2 text-sm font-semibold text-white transition hover:opacity-90 disabled:opacity-50"
                disabled={busy || spec.fields.some((f) => (draft[f.key] ?? "").trim() === "")}
                onClick={() => void save()}
              >
                {t("im.overseas.save")}
              </button>
            </div>
          </>
        ) : (
          <>
            {Object.entries(visible).length > 0 && (
              <div className="text-xs text-ink3">
                {Object.entries(visible).map(([key, value]) => (
                  <span key={key} className="mr-3">
                    {key}: <span className="font-mono text-ink2">{value}</span>
                  </span>
                ))}
              </div>
            )}
            {spec.id === "whatsapp" && (
              <div className="text-xs leading-relaxed text-ink3">
                {t("im.whatsapp.webhookHint", { url: `${window.location.origin}/api/im/whatsapp/webhook` })}
              </div>
            )}
            {code !== null && (
              <div className="rounded-lg bg-surface2/60 px-3 py-3 text-center">
                <div className="font-mono text-2xl tracking-[0.3em] text-ink">{code.code}</div>
                <div className="mt-1 text-xs leading-relaxed text-ink3">
                  {t("im.overseas.codeHint", {
                    app: spec.id === "whatsapp" ? "WhatsApp" : spec.id === "telegram" ? "Telegram" : "Discord",
                  })}
                </div>
              </div>
            )}
            {status?.bound ? (
              <>
                <div className="text-xs leading-relaxed text-ink3">
                  {t("im.overseas.boundHint", {
                    tail: status.detail ?? "—",
                    app: spec.id === "whatsapp" ? "WhatsApp" : spec.id === "telegram" ? "Telegram" : "Discord",
                  })}
                </div>
                <div className="flex items-center justify-between">
                  <button
                    className="rounded-lg border border-line bg-surface px-3.5 py-2 text-sm font-medium text-ink2 transition hover:bg-surface2 disabled:opacity-50"
                    disabled={busy}
                    onClick={() => void genCode()}
                  >
                    {t("im.overseas.regenCode")}
                  </button>
                  <button
                    className="rounded-lg border border-line bg-surface px-3.5 py-2 text-sm font-medium text-ink2 transition hover:bg-surface2 disabled:opacity-50"
                    disabled={busy}
                    onClick={() => void unbind()}
                  >
                    {t("common.unbind")}
                  </button>
                </div>
              </>
            ) : (
              <div className="flex items-center justify-between">
                <span className="text-sm text-ink2">{t("im.overseas.unboundCta")}</span>
                <button
                  className="rounded-lg bg-accent2 px-3.5 py-2 text-sm font-semibold text-white transition hover:opacity-90 disabled:opacity-50"
                  disabled={busy}
                  onClick={() => void genCode()}
                >
                  {t("im.overseas.genCode")}
                </button>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}

// 上下文窗口阈值（2026-10-06）：与服务端 WECHAT_CONTEXT_THRESHOLDS 同口径（社区逆向实测 12–14h 取中）
const CONTEXT_WARN_MS = 11 * 3600_000;
const CONTEXT_STALE_MS = 13 * 3600_000;

/** 推送通道健康度四态：微信要求主动推送挂在你最近的回复上，约 12 小时无回复会暂停（回一句话即恢复） */
function contextHealth(
  lastMsgTs: number | undefined,
  now: number,
): { kind: "never" | "fresh" | "soon" | "stale"; label: string; chip: string; hint: string } {
  if (lastMsgTs === undefined) {
    return {
      kind: "never",
      label: "未对话",
      chip: "bg-surface2 text-ink3",
      hint: "你还没在微信里给机器人发过消息——主动推送需要挂在你的消息上，先发一条，定时任务才推得到。",
    };
  }
  const age = now - lastMsgTs;
  if (age < CONTEXT_WARN_MS) {
    const h = Math.floor(age / 3600_000);
    return {
      kind: "fresh",
      label: "通道新鲜",
      chip: "bg-accent3 text-accent",
      hint: `上次你的消息在 ${h} 小时前，推送正常。收到提醒时随手回一个字，通道就不会断。`,
    };
  }
  if (age < CONTEXT_STALE_MS) {
    const h = Math.floor(age / 3600_000);
    return {
      kind: "soon",
      label: "窗口将过期",
      chip: "bg-warm2 text-warm",
      hint: `距你上次回复已 ${h} 小时（微信窗口约 12–14 小时）——现在回一句话，到点的提醒才不会断。`,
    };
  }
  const h = Math.floor(age / 3600_000);
  return {
    kind: "stale",
    label: "已过期",
    chip: "bg-warm2 text-warm",
    hint: `已约 ${h} 小时没有你的回复，机器人暂时推不出消息——在微信里随便回一句，推送立即恢复。`,
  };
}

export function IM() {
  const [state, setState] = useState<WechatBindState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [qr, setQr] = useState<{ qrcode: string; content: string } | null>(null);
  // 对话伙伴（2026-09-28 增补）：null = 默认助手；切换对 web/微信同步生效（同一「微信对话」会话）
  const [agents, setAgents] = useState<AgentLoose[]>([]);
  const [agentId, setAgentId] = useState<string | null>(null);
  const [agentBusy, setAgentBusy] = useState(false);
  const [phase, setPhase] = useState<ScanPhase>("idle");
  // QQ 通道（2026-12-06）：部署级凭证 + 一次性绑定码（QQ 没有二维码可扫，绑定靠用户把码发给机器人）
  const [qq, setQq] = useState<ImChannelStatus | null>(null);
  const [qqConfig, setQqConfig] = useState<{ configured: boolean; appId?: string } | null>(null);
  const [qqAppId, setQqAppId] = useState("");
  const [qqSecret, setQqSecret] = useState("");
  const [qqCode, setQqCode] = useState<{ code: string; expiresTs: number } | null>(null);
  const [qqBusy, setQqBusy] = useState(false);
  const [imStatuses, setImStatuses] = useState<ImChannelStatus[]>([]);
  const [overseas, setOverseas] = useState<Record<string, { configured: boolean; public: Record<string, string> }>>({});
  // 扫码状态轮询代数、在途请求中止器与挂载标记：关闭弹层/过期/卸载时旧循环退场
  const pollGenRef = useRef(0);
  const pollAbortRef = useRef<AbortController | null>(null);
  const bindAbortRef = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);

  const refresh = useCallback(async () => {
    try {
      setState(await apiIm.bindState());
      setError(null);
    } catch (e) {
      setError(`读取绑定状态失败：${(e as Error).message}`);
    }
  }, []);

  /** QQ 通道状态与凭证（缺省/未装配时整块静默隐藏，不影响微信主流程） */
  const refreshQq = useCallback(async () => {
    try {
      const [channels, config] = await Promise.all([apiIm.channels(), apiIm.qqConfig()]);
      setImStatuses(channels.channels);
      setQq(channels.channels.find((c) => c.channel === "qq") ?? null);
      setQqConfig(config);
      if (config.appId !== undefined) setQqAppId((prev) => (prev === "" ? config.appId! : prev));
      const overseasConfigs = await Promise.all(OVERSEAS_CHANNELS.map((c) => apiIm.imConfig(c.id)));
      const next: Record<string, { configured: boolean; public: Record<string, string> }> = {};
      OVERSEAS_CHANNELS.forEach((spec, i) => {
        const cfg = overseasConfigs[i];
        if (cfg) next[spec.id] = { configured: cfg.configured, public: cfg.public };
      });
      setOverseas(next);
    } catch {
      setQq(null);
      setQqConfig(null);
    }
  }, []);

  const saveQqConfig = async () => {
    setQqBusy(true);
    setError(null);
    try {
      await apiIm.qqConfigure(qqAppId.trim(), qqSecret.trim());
      setQqSecret("");
      await refreshQq();
    } catch (e) {
      setError(`保存 QQ 凭证失败：${(e as Error).message}`);
    } finally {
      setQqBusy(false);
    }
  };

  const genQqCode = async () => {
    setQqBusy(true);
    setError(null);
    try {
      setQqCode(await apiIm.qqBindCode());
    } catch (e) {
      setError(`生成绑定码失败：${(e as Error).message}`);
    } finally {
      setQqBusy(false);
    }
  };

  const unbindQq = async () => {
    setQqBusy(true);
    try {
      await apiIm.unbindChannel("qq");
      setQqCode(null);
      await refreshQq();
    } catch (e) {
      setError(`解绑失败：${(e as Error).message}`);
    } finally {
      setQqBusy(false);
    }
  };

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      pollGenRef.current += 1;
      pollAbortRef.current?.abort();
      pollAbortRef.current = null;
      bindAbortRef.current?.abort();
      bindAbortRef.current = null;
    };
  }, []);

  useEffect(() => {
    void refresh();
    void refreshQq();
    void api2
      .listAgents()
      .then(setAgents)
      .catch(() => undefined);
    void apiIm
      .bindAgentState()
      .then((r) => setAgentId(r.agentId))
      .catch(() => undefined);
  }, [refresh, refreshQq]);

  const pickAgent = async (id: string | null) => {
    if (id === agentId || agentBusy) return;
    setAgentBusy(true);
    try {
      await apiIm.bindAgent(id);
      setAgentId(id);
    } catch (e) {
      setError(`切换伙伴失败：${(e as Error).message}`);
    } finally {
      setAgentBusy(false);
    }
  };

  /** 扫码状态长轮询循环（每轮 ~35s 由服务端保持；confirmed 即绑定完成） */
  const pollStatus = useCallback(
    async (qrcode: string, gen: number) => {
      const abort = new AbortController();
      pollAbortRef.current = abort;
      try {
        for (;;) {
          if (pollGenRef.current !== gen) return;
          let round: { status: "wait" | "scaned" | "confirmed" | "expired" };
          try {
            round = await apiIm.bindStatus(qrcode, abort.signal);
          } catch (e) {
            if (!mountedRef.current || pollGenRef.current !== gen) return;
            setError(`查询扫码状态失败：${(e as Error).message}`);
            return;
          }
          if (!mountedRef.current || pollGenRef.current !== gen) return;
          if (round.status === "confirmed") {
            pollGenRef.current += 1; // 停轮询
            setQr(null);
            setPhase("idle");
            if (mountedRef.current) await refresh();
            return;
          }
          if (round.status === "expired") {
            setPhase("expired");
            return;
          }
          if (round.status === "scaned") setPhase("scaned");
        }
      } finally {
        if (pollAbortRef.current === abort) pollAbortRef.current = null;
      }
    },
    [refresh],
  );

  const startBind = useCallback(async () => {
    const bindAbort = new AbortController();
    bindAbortRef.current = bindAbort;
    setBusy(true);
    setError(null);
    try {
      const next = await apiIm.bindQRCode(bindAbort.signal);
      // 组件可能已在 await 期间卸载：此时 pollGenRef 自增已被卸载 cleanup 执行，再自增会碰撞旧代数
      if (!mountedRef.current) return;
      pollAbortRef.current?.abort();
      pollGenRef.current += 1;
      const gen = pollGenRef.current;
      setQr(next);
      setPhase("waiting");
      void pollStatus(next.qrcode, gen);
    } catch (e) {
      if (!mountedRef.current) return;
      setError(`获取登录二维码失败：${(e as Error).message}`);
    } finally {
      if (bindAbortRef.current === bindAbort) bindAbortRef.current = null;
      if (mountedRef.current) setBusy(false);
    }
  }, [pollStatus]);

  const closeQr = () => {
    pollGenRef.current += 1; // 旧轮询退场
    pollAbortRef.current?.abort();
    pollAbortRef.current = null;
    setQr(null);
    setPhase("idle");
  };
  // #163：扫码弹层补 dialog 语义、Esc 关闭与焦点管理
  const qrA11y = useDialogA11y(qr !== null, closeQr);

  const unbind = useCallback(async () => {
    setBusy(true);
    try {
      await apiIm.unbind();
      await refresh();
    } catch (e) {
      setError(`解绑失败：${(e as Error).message}`);
    } finally {
      setBusy(false);
    }
  }, [refresh]);

  const bound = state?.bound === true && state.state === "active";
  const expired = state?.bound === true && state.state === "expired";
  // eslint-disable-next-line no-restricted-syntax -- 非日期语义：会话健康度的相对时长（距今多久没消息），today/日差仍来自服务端
  const health = bound && state !== null ? contextHealth(state.lastMsgTs, Date.now()) : null;

  return (
    <div className="mx-auto max-w-2xl px-4 py-6">
      <header className="mb-5">
        <div className="text-xs text-ink3">通道可插拔 · 收发对称</div>
        <h1 className="text-2xl font-semibold tracking-tight text-ink">IM 通道</h1>
      </header>

      {error && (
        <p className="mb-4 rounded-lg border border-warm/40 bg-warm2/50 px-3 py-2 text-xs leading-relaxed text-warm">
          {error}
        </p>
      )}

      {/* 微信机器人（iLink）：扫码绑定 */}
      <div className="rounded-xl border border-line bg-surface p-4">
        <div className="flex items-center gap-3">
          <div className="flex h-10 w-10 items-center justify-center rounded-lg bg-accent3 text-accent">微</div>
          <div className="min-w-0 flex-1">
            <div className="text-[15px] font-semibold text-ink">微信机器人</div>
            <div className="text-xs text-ink3">微信里直接对话 · 定时任务通知可选推送到微信</div>
          </div>
          {state === null ? (
            <span className="text-xs text-ink3">读取中…</span>
          ) : bound ? (
            <span className="rounded-full bg-accent3 px-2.5 py-1 text-xs text-accent">已绑定</span>
          ) : expired ? (
            <span className="rounded-full bg-warm2 px-2.5 py-1 text-xs text-warm">已过期</span>
          ) : (
            <span className="rounded-full bg-surface2 px-2.5 py-1 text-xs text-ink3">未绑定</span>
          )}
        </div>

        {state !== null && (
          <div className="mt-3 space-y-2 border-t border-line pt-3">
            {bound && (
              <>
                <div className="text-sm text-ink2">
                  机器人 ID：<span className="font-mono text-xs text-ink3">{state.ilinkBotId}</span>
                </div>
                {/* 推送通道健康度（2026-10-06）：微信主动推送挂在用户最近回复上，约 12h 无回复会断 */}
                {health !== null && (
                  <div className="rounded-lg bg-surface2/60 px-3 py-2">
                    <div className="flex items-center gap-2">
                      <span className="text-xs text-ink2">推送通道</span>
                      <span className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${health.chip}`}>
                        {health.label}
                      </span>
                    </div>
                    <div className="mt-1 text-xs leading-relaxed text-ink3">{health.hint}</div>
                  </div>
                )}
                <div className="flex items-center justify-between gap-3">
                  <span className="shrink-0 text-sm text-ink2">对话伙伴</span>
                  <select
                    className="min-w-0 flex-1 rounded-lg border border-line bg-surface px-2.5 py-1.5 text-sm text-ink"
                    value={agentId ?? ""}
                    disabled={agentBusy}
                    onChange={(e) => void pickAgent(e.target.value === "" ? null : e.target.value)}
                  >
                    <option value="">默认助手</option>
                    {agents.map((a) => (
                      <option key={a.id} value={a.id}>
                        {a.name}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="text-xs leading-relaxed text-ink3">
                  在微信里给这个机器人发消息即可对话——内容进「微信对话」会话（web
                  端同步可见）；只有你本人的微信消息会被响应。 图片（需多模态模型）、文本文件（txt / md /
                  代码等）、语音（自动转文字）也可以直接发。 切换「对话伙伴」后，微信里的下一回合就以新伙伴的身份回答。
                  建定时任务时把「通知渠道」选成「微信机器人」，到点提醒就会推到这里。
                </div>
                <div className="flex justify-end">
                  <button
                    className="rounded-lg border border-line bg-surface px-3.5 py-2 text-sm font-medium text-ink2 transition hover:bg-surface2 disabled:opacity-50"
                    disabled={busy}
                    onClick={() => void unbind()}
                  >
                    解绑
                  </button>
                </div>
              </>
            )}
            {expired && (
              <>
                <div className="text-sm text-warm">
                  绑定已过期（登录凭证失效）——重新扫码即可恢复，历史对话不受影响。
                </div>
                <div className="flex justify-end">
                  <button
                    className="rounded-lg bg-accent2 px-3.5 py-2 text-sm font-semibold text-white transition hover:opacity-90 disabled:opacity-50"
                    disabled={busy}
                    onClick={() => void startBind()}
                  >
                    重新扫码绑定
                  </button>
                </div>
              </>
            )}
            {!state.bound && (
              <div className="flex items-center justify-between">
                <span className="text-sm text-ink2">用微信扫码，把你的微信连到 OpenPrism</span>
                <button
                  className="rounded-lg bg-accent2 px-3.5 py-2 text-sm font-semibold text-white transition hover:opacity-90 disabled:opacity-50"
                  disabled={busy}
                  onClick={() => void startBind()}
                >
                  扫码绑定
                </button>
              </div>
            )}
          </div>
        )}
      </div>

      {/* QQ 机器人（官方开放平台，2026-12-06）：部署级凭证 + 绑定码（QQ 只有 openid，没有二维码可扫） */}
      {qqConfig !== null && (
        <div className="mt-4 rounded-xl border border-line bg-surface p-4">
          <div className="flex items-center gap-3">
            <div className="flex h-10 w-10 items-center justify-center rounded-lg bg-accent3 text-accent">Q</div>
            <div className="min-w-0 flex-1">
              <div className="text-[15px] font-semibold text-ink">QQ 机器人</div>
              <div className="text-xs text-ink3">官方开放平台 · 纯出站连接 · 定时任务可推送到 QQ</div>
            </div>
            {qq?.bound ? (
              <span
                className={`rounded-full px-2.5 py-1 text-xs ${qq.state === "blocked" ? "bg-warm2 text-warm" : "bg-accent3 text-accent"}`}
              >
                {qq.state === "blocked" ? "网关未连" : "已绑定"}
              </span>
            ) : qqConfig.configured ? (
              <span className="rounded-full bg-surface2 px-2.5 py-1 text-xs text-ink3">未绑定</span>
            ) : (
              <span className="rounded-full bg-warm2 px-2.5 py-1 text-xs text-warm">未配置</span>
            )}
          </div>

          <div className="mt-3 space-y-2 border-t border-line pt-3">
            {!qqConfig.configured ? (
              <>
                <div className="text-xs leading-relaxed text-ink3">
                  到 <span className="font-mono text-ink2">q.qq.com</span> 创建机器人并申请「单聊消息」权限，把 AppID /
                  AppSecret 填在这里。 凭证只以密文存在本机，接口不回传 Secret。
                </div>
                <input
                  className="w-full rounded-lg border border-line bg-surface px-3 py-2 text-sm text-ink placeholder:text-ink3"
                  placeholder="AppID"
                  value={qqAppId}
                  onChange={(e) => setQqAppId(e.target.value)}
                />
                <input
                  className="w-full rounded-lg border border-line bg-surface px-3 py-2 text-sm text-ink placeholder:text-ink3"
                  placeholder="AppSecret"
                  type="password"
                  value={qqSecret}
                  onChange={(e) => setQqSecret(e.target.value)}
                />
                <div className="flex justify-end">
                  <button
                    className="rounded-lg bg-accent2 px-3.5 py-2 text-sm font-semibold text-white transition hover:opacity-90 disabled:opacity-50"
                    disabled={qqBusy || qqAppId.trim() === "" || qqSecret.trim() === ""}
                    onClick={() => void saveQqConfig()}
                  >
                    保存并连接
                  </button>
                </div>
              </>
            ) : (
              <>
                <div className="text-sm text-ink2">
                  AppID：<span className="font-mono text-xs text-ink3">{qqConfig.appId}</span>
                </div>
                {qqCode !== null && (
                  <div className="rounded-lg bg-surface2/60 px-3 py-3 text-center">
                    <div className="font-mono text-2xl tracking-[0.3em] text-ink">{qqCode.code}</div>
                    <div className="mt-1 text-xs leading-relaxed text-ink3">
                      10 分钟内有效——在 QQ 里把这个码发给机器人即完成绑定
                    </div>
                  </div>
                )}
                {qq?.bound ? (
                  <>
                    <div className="text-xs leading-relaxed text-ink3">
                      已绑定（身份尾号 {qq.detail ?? "—"}）。在 QQ 里私聊机器人即可对话，内容进「QQ 对话」会话（web
                      端同步可见）； 建定时任务时把通知渠道选成「QQ」。QQ
                      主动消息有每日额度，用户也可在机器人资料卡关掉「接收主动消息」——关掉后提醒只落站内。
                    </div>
                    <div className="flex items-center justify-between">
                      <button
                        className="rounded-lg border border-line bg-surface px-3.5 py-2 text-sm font-medium text-ink2 transition hover:bg-surface2 disabled:opacity-50"
                        disabled={qqBusy}
                        onClick={() => void genQqCode()}
                      >
                        重新生成绑定码
                      </button>
                      <button
                        className="rounded-lg border border-line bg-surface px-3.5 py-2 text-sm font-medium text-ink2 transition hover:bg-surface2 disabled:opacity-50"
                        disabled={qqBusy}
                        onClick={() => void unbindQq()}
                      >
                        解绑
                      </button>
                    </div>
                  </>
                ) : (
                  <div className="flex items-center justify-between">
                    <span className="text-sm text-ink2">生成绑定码，发给机器人完成绑定</span>
                    <button
                      className="rounded-lg bg-accent2 px-3.5 py-2 text-sm font-semibold text-white transition hover:opacity-90 disabled:opacity-50"
                      disabled={qqBusy}
                      onClick={() => void genQqCode()}
                    >
                      生成绑定码
                    </button>
                  </div>
                )}
              </>
            )}
          </div>
        </div>
      )}

      {/* 海外通道（2026-12-06）：Telegram / Discord / WhatsApp，与 QQ 共用绑定码交互 */}
      {OVERSEAS_CHANNELS.map((spec) =>
        overseas[spec.id] !== undefined ? (
          <OverseasChannelCard
            key={spec.id}
            spec={spec}
            status={imStatuses.find((s) => s.channel === spec.id)}
            initial={overseas[spec.id]!}
            onChanged={() => void refreshQq()}
          />
        ) : null,
      )}

      <p className="mt-5 text-xs leading-relaxed text-ink3">
        通道走腾讯 iLink Bot 官方接口（WeKnora 同款）：扫码授权、纯出站连接（无需公网回调）。
        登录凭证失效时轮询自动停下，站内会收到重新绑定的提醒。 微信限制：机器人的主动推送要挂在你最近的回复上，约 12
        小时无回复会暂停——上方会显示通道健康度，收到提醒时随手回一个字即可保持畅通。
      </p>

      {/* 扫码弹层：二维码 + 实时状态 */}
      {qr && (
        <div
          {...qrA11y}
          aria-label="微信扫码绑定"
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4"
          onClick={closeQr}
        >
          <div
            className="w-full max-w-xs rounded-2xl border border-line bg-surface p-5 shadow-xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="mb-3 flex items-center justify-between">
              <span className="text-[15px] font-semibold text-ink">微信扫码绑定</span>
              <button
                className="rounded-lg p-1.5 text-ink3 transition hover:bg-surface2"
                onClick={closeQr}
                aria-label="关闭"
              >
                <CloseIcon className="h-4 w-4" />
              </button>
            </div>
            {qr.content !== "" ? (
              // qrcode_img_content 是 liteapp 落地页 URL 而非图片（真机实证）——前端编码成二维码图形，微信扫它
              <div className="mx-auto flex h-56 w-56 items-center justify-center rounded-lg border border-line bg-white p-2">
                <QRCodeSVG value={qr.content} size={208} level="M" />
              </div>
            ) : (
              <div className="mx-auto flex h-56 w-56 items-center justify-center rounded-lg border border-line text-xs text-ink3">
                二维码内容为空
              </div>
            )}
            <p className="mt-3 text-center text-xs text-ink3">
              {phase === "waiting" && "打开微信扫一扫，扫码后在微信里确认"}
              {phase === "scaned" && "已扫码——请在微信里点确认"}
              {phase === "expired" && "二维码已过期，关闭后重新获取"}
            </p>
            {phase === "expired" && (
              <button
                className="mt-3 w-full rounded-lg bg-accent2 px-3.5 py-2 text-sm font-semibold text-white transition hover:opacity-90"
                onClick={() => void startBind()}
              >
                重新获取二维码
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
