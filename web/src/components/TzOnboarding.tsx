import { useEffect, useRef, useState } from "react";
import { api, type MeLoose, type TzInfo } from "../api";

/**
 * S6 首启时区引导弹层（Rules_Todo_Cron#184，缝 A→Web 轻量版）。
 *
 * 触发：服务端档案 tzConfirmed=false 且本机 localStorage 无已引导标记 → 每次会话弹一次。
 * 展示缝 A /api/tzinfo 探测到的权威时区（RTC install.py 落盘值），确认落库 /api/tzinfo/confirm；
 * 「修改」先选 IANA 名再一起确认。拒绝静默：偏移量写法（+08:00）由网关校验拒绝。
 *
 * a11y：role="dialog" + aria-modal + aria-labelledby、Esc 关闭、焦点困住、关闭后焦点归还。
 * （PR #265 的 dialogA11y.ts 若已合并可替换为公共实现，此处按同模式内联。）
 */

const LS_KEY = "op.tz.onboarded.v1";

/** 时区候选：优先浏览器全量 IANA 清单；不支持时退回常用清单（够引导用，不猜偏移） */
function timezoneChoices(): string[] {
  const intl = Intl as unknown as { supportedValuesOf?: (key: string) => string[] };
  if (typeof intl.supportedValuesOf === "function") {
    try {
      return intl.supportedValuesOf("timeZone");
    } catch {
      /* 退回常用清单 */
    }
  }
  return [
    "UTC",
    "Asia/Shanghai",
    "Asia/Hong_Kong",
    "Asia/Taipei",
    "Asia/Macao",
    "Asia/Tokyo",
    "Asia/Singapore",
    "Asia/Seoul",
    "Asia/Kolkata",
    "Asia/Dubai",
    "Europe/London",
    "Europe/Berlin",
    "Europe/Paris",
    "Europe/Moscow",
    "America/New_York",
    "America/Chicago",
    "America/Denver",
    "America/Los_Angeles",
    "Australia/Sydney",
    "Pacific/Auckland",
  ];
}

function detectedTz(info: TzInfo | null, fallback?: string): string {
  return info?.timezone || fallback || Intl.DateTimeFormat().resolvedOptions().timeZone || "Asia/Shanghai";
}

export function TzOnboarding({ me, onMe }: { me: MeLoose; onMe: (m: MeLoose) => void }) {
  const [open, setOpen] = useState(false);
  const [info, setInfo] = useState<TzInfo | null>(null);
  const [mode, setMode] = useState<"confirm" | "edit">("confirm");
  const [choice, setChoice] = useState<string>("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const restoreFocusRef = useRef<HTMLElement | null>(null);

  // 首启判定（S6）：档案未确认过 + 本机没引导过 → 弹一次；探测时区异步取缝 A
  // 只有服务端档案明确 tzConfirmed=false 才引导：undefined（登录竞态下 App 先以 stub
  // setMe({ username, face }) 起壳、档案尚未从 /api/auth/me 回填）时不判定，避免误弹；
  // 依赖 [me.tzConfirmed]，stub → false/true 的转变会触发重判
  useEffect(() => {
    if (me.tzConfirmed !== false) return;
    if (localStorage.getItem(LS_KEY)) return;
    setOpen(true);
    api
      .getTzInfo()
      .then((loaded) => {
        setInfo(loaded);
        setChoice(loaded.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone ?? "Asia/Shanghai");
      })
      .catch(() => {
        setChoice(Intl.DateTimeFormat().resolvedOptions().timeZone ?? "Asia/Shanghai");
      });
  }, [me.tzConfirmed]);

  // a11y 焦点管理：开→困在弹层内；Esc 关；关→焦点归还触发元素
  useEffect(() => {
    if (!open) return;
    restoreFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    dialogRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        setOpen(false);
        return;
      }
      if (e.key !== "Tab") return;
      const focusables = dialogRef.current?.querySelectorAll<HTMLElement>(
        'button, input, select, textarea, a[href], [tabindex]:not([tabindex="-1"])',
      );
      if (!focusables || focusables.length === 0) return;
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      if (!first || !last) return;
      const active = document.activeElement;
      if (e.shiftKey && (active === first || !dialogRef.current?.contains(active))) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && (active === last || !dialogRef.current?.contains(active))) {
        e.preventDefault();
        first.focus();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
      restoreFocusRef.current?.focus();
    };
  }, [open]);

  if (!open) return null;

  const detected = detectedTz(info, me.timezone);

  const finish = (tz: string) => {
    onMe({ ...me, timezone: tz, tzConfirmed: true });
    localStorage.setItem(LS_KEY, "1");
    setOpen(false);
  };

  const confirm = async () => {
    setBusy(true);
    setError(null);
    try {
      await api.confirmTz({ timezone: detected });
      finish(detected);
    } catch (e) {
      setError(`确认失败：${(e as Error).message}`);
    } finally {
      setBusy(false);
    }
  };

  const saveChoice = async () => {
    const tz = choice.trim();
    if (!tz) return;
    setBusy(true);
    setError(null);
    try {
      await api.confirmTz({ timezone: tz });
      finish(tz);
    } catch (e) {
      setError(`保存失败：${(e as Error).message}`);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 px-4">
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="tz-onboarding-title"
        tabIndex={-1}
        className="w-full max-w-md rounded-2xl border border-line bg-surface p-5 shadow-xl outline-none"
        onClick={(e) => e.stopPropagation()}
      >
        <h2 id="tz-onboarding-title" className="text-lg font-semibold text-ink">
          确认你的时区
        </h2>
        <p className="mt-1.5 text-sm leading-relaxed text-ink2">提醒和「今天」的判定都依赖时区。探测到你的时区是：</p>
        <p className="mt-2 rounded-lg border border-line bg-surface2 px-3 py-2 font-mono text-sm text-ink">
          {detected}
          {info?.utcOffset ? ` · UTC${info.utcOffset}` : ""}
          {info?.tzdbVersion ? ` · tzdb ${info.tzdbVersion}` : ""}
        </p>
        {info?.calibrated === false && (
          <p className="mt-2 rounded-lg border border-warm/40 bg-warm/10 px-3 py-2 text-xs leading-relaxed text-warm">
            未校准：外部 NTP 不可用，当前用本机时钟兜底。时间显示可能与权威时间有偏差；建议检查网络后重试，或在 RTC 侧跑
            clock 同步恢复可信时间。
          </p>
        )}
        {mode === "confirm" ? (
          <div className="mt-4 flex gap-2">
            <button
              type="button"
              disabled={busy}
              className="rounded-lg bg-accent2 px-4 py-2.5 text-sm font-semibold text-white transition hover:opacity-90 disabled:opacity-60"
              onClick={() => void confirm()}
            >
              对，就是这个时区
            </button>
            <button
              type="button"
              disabled={busy}
              className="rounded-lg border border-line px-4 py-2.5 text-sm font-medium text-ink2 transition hover:border-accent hover:text-ink disabled:opacity-60"
              onClick={() => {
                setChoice(detected);
                setMode("edit");
              }}
            >
              修改时区…
            </button>
          </div>
        ) : (
          <div className="mt-4 space-y-3">
            <div>
              <label htmlFor="tz-onboarding-select" className="mb-1.5 block text-sm font-medium text-ink">
                选择时区（IANA 名）
              </label>
              <select
                id="tz-onboarding-select"
                value={choice}
                disabled={busy}
                onChange={(e) => setChoice(e.target.value)}
                className="w-full rounded-lg border border-line bg-surface px-3 py-2.5 font-mono text-sm text-ink outline-none transition focus:border-accent focus:ring-2 focus:ring-accent3"
              >
                {timezoneChoices().map((tz) => (
                  <option key={tz} value={tz}>
                    {tz}
                  </option>
                ))}
              </select>
            </div>
            <div className="flex gap-2">
              <button
                type="button"
                disabled={busy}
                className="rounded-lg bg-accent2 px-4 py-2.5 text-sm font-semibold text-white transition hover:opacity-90 disabled:opacity-60"
                onClick={() => void saveChoice()}
              >
                用这个时区
              </button>
              <button
                type="button"
                disabled={busy}
                className="rounded-lg border border-line px-4 py-2.5 text-sm font-medium text-ink2 transition hover:text-ink disabled:opacity-60"
                onClick={() => setMode("confirm")}
              >
                返回
              </button>
            </div>
          </div>
        )}
        {error && <p className="mt-3 text-sm text-warm">{error}</p>}
        <button
          type="button"
          className="mt-4 block w-full text-center text-xs text-ink3 underline-offset-2 hover:underline"
          onClick={() => setOpen(false)}
        >
          暂不确认（下次打开还会提醒）
        </button>
      </div>
    </div>
  );
}
