// 界面 i18n 运行时（2026-12-06）：零依赖、Context + localStorage。
// 只解决一件事——把界面文案按语言取出来。日期/数字本地化仍由各页的 Intl 负责，不在这里兜。
// 默认「跟随系统」（2026-12-06 用户要求）：偏好三态 system | zh | en，系统态按 navigator.languages 判定；
// 只有用户手动切换过才锁定语言并记住。浏览器拿不到真正的 OS 语言，navigator 是 Web 侧可得的最接近值。

import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { en, zh, type MsgKey } from "./dict";

export type LocalePreference = "system" | "zh" | "en";
export type Locale = "zh" | "en";
export type { MsgKey };

const STORAGE_KEY = "op-locale";
const DICTS: Record<Locale, Record<MsgKey, string>> = { zh, en };

/** 浏览器/系统语言 → 实际使用的语言。任一语言项以 zh 开头即中文，否则英文 */
function systemLocale(): Locale {
  const langs: string[] =
    typeof navigator === "undefined"
      ? []
      : navigator.languages !== undefined && navigator.languages.length > 0
        ? [...navigator.languages]
        : [navigator.language];
  return langs.some((lang) => lang.toLowerCase().startsWith("zh")) ? "zh" : "en";
}

function readPreference(): LocalePreference {
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (saved === "zh" || saved === "en" || saved === "system") return saved;
  } catch {
    // 隐私模式无 localStorage：跟随系统
  }
  return "system";
}

/** 插值：{name} → vars.name；缺变量原样保留（便于发现漏传） */
export function interpolate(template: string, vars?: Record<string, string | number>): string {
  if (vars === undefined) return template;
  return template.replace(/\{(\w+)\}/g, (whole, key: string) => (vars[key] !== undefined ? String(vars[key]) : whole));
}

interface I18nValue {
  /** 实际生效语言（渲染用） */
  locale: Locale;
  /** 用户偏好（system = 跟随系统） */
  preference: LocalePreference;
  setLocale: (next: LocalePreference) => void;
  /** 循环：系统 → 中文 → English → 系统 */
  toggleLocale: () => void;
  /** 语义 key（dict.ts）优先，其次中文原文兜底字典（auto.ts），最后原样显示 */
  t: (key: MsgKey, vars?: Record<string, string | number>) => string;
}

const I18nContext = createContext<I18nValue | null>(null);

export function I18nProvider({ children }: { children: ReactNode }) {
  const [preference, setPreference] = useState<LocalePreference>(readPreference);
  const [system, setSystem] = useState<Locale>(systemLocale);
  const locale: Locale = preference === "system" ? system : preference;

  useEffect(() => {
    document.documentElement.lang = locale === "zh" ? "zh-CN" : "en";
  }, [locale]);

  // 用户可能中途改系统语言；回到「跟随系统」时重新取一次
  useEffect(() => {
    const onLanguageChange = () => setSystem(systemLocale());
    window.addEventListener("languagechange", onLanguageChange);
    return () => window.removeEventListener("languagechange", onLanguageChange);
  }, []);

  const setLocale = useCallback((next: LocalePreference) => {
    setPreference(next);
    setSystem(systemLocale());
    try {
      localStorage.setItem(STORAGE_KEY, next);
    } catch {
      // 存不上也不影响本次会话
    }
  }, []);

  const value = useMemo<I18nValue>(
    () => ({
      locale,
      preference,
      setLocale,
      toggleLocale: () => setLocale(preference === "system" ? "zh" : preference === "zh" ? "en" : "system"),
      t: (key, vars) => interpolate(DICTS[locale][key], vars),
    }),
    [locale, preference, setLocale],
  );

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

export function useI18n(): I18nValue {
  const value = useContext(I18nContext);
  if (value === null) throw new Error("useI18n 必须在 I18nProvider 内使用");
  return value;
}
