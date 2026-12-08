// RTC 时区模块：IANA 名优先（跟随夏令时），旧的固定分钟偏移仅作兼容回退。
// 只依赖 Intl.DateTimeFormat 取目标时区的墙钟与偏移，不引入任何第三方时区库。

/** 降级原因：名字非法 / 环境缺时区数据 / 没有可用的 IANA 名（旧固定偏移或两者都缺） */
export type ZoneFallbackReason = "invalid_name" | "no_data" | "missing";

/** 解析后的时区：iana 为跟随 DST 的 IANA 时区；fixed 为固定分钟偏移 */
export interface ResolvedZone {
  kind: "iana" | "fixed";
  /** kind="iana" 时是生效的 IANA 名；fixed 时为 null */
  iana: string | null;
  /** 参考时刻的有效偏移（分钟，东八区 = 480） */
  offsetMinutes: number;
  /** kind="fixed" 时的降级原因；iana 时为 null */
  reason: ZoneFallbackReason | null;
  /** 降级时给用户看的中文提示，正常为 null */
  notice: string | null;
}

/** 墙钟时刻（weekday 0=周日 … 6=周六） */
export interface WallClock {
  y: number;
  m: number;
  d: number;
  hh: number;
  mm: number;
  weekday: number;
}

/** 拿不到任何时区信息时的兜底：东八区 +08:00（480 分钟） */
const DEFAULT_OFFSET_MINUTES = 480;

/** en-US 下 weekday 短名 → 0=周日 … 6=周六 */
const WEEKDAY_SHORT = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/** 内部墙钟（带秒，供偏移换算与往返使用） */
interface WallParts {
  y: number;
  m: number;
  d: number;
  hh: number;
  mm: number;
  ss: number;
  weekday: number;
}

/** 把入参里的偏移清洗成有限整数；null / 非数字 / NaN / Infinity 一律视为缺失 */
function finiteOffsetMinutes(value: number | null | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) ? Math.round(value) : null;
}

/**
 * 探测 IANA 名在当前环境是否可用。
 * 构造时抛 RangeError，或构造成功但 resolvedOptions 被 ICU 悄悄替换（缺数据时常回退到 UTC），
 * 都识别成不可用，不能只靠 try/catch 兜底。
 */
function probeIana(
  requested: string,
): { ok: true; canonical: string } | { ok: false; reason: "invalid_name" | "no_data" } {
  let formatter: Intl.DateTimeFormat;
  try {
    formatter = new Intl.DateTimeFormat("en-US", { timeZone: requested });
  } catch {
    return { ok: false, reason: "invalid_name" };
  }
  const resolved = formatter.resolvedOptions().timeZone;
  if (!resolved) return { ok: false, reason: "no_data" };
  if (resolved.toLowerCase() !== requested.toLowerCase()) {
    // 回退到 UTC 多半是环境缺时区数据；其余对不上的情况按非法名字处理
    return { ok: false, reason: resolved === "UTC" ? "no_data" : "invalid_name" };
  }
  return { ok: true, canonical: resolved };
}

/** 用 Intl 取目标时区在某时刻的墙钟（formatToParts，不拼字符串再解析） */
function ianaWallParts(iana: string, ts: number): WallParts {
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone: iana,
    hourCycle: "h23",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
    second: "numeric",
    weekday: "short",
  });
  const map: Record<string, string> = {};
  for (const part of formatter.formatToParts(new Date(ts))) {
    map[part.type] = part.value;
  }
  return {
    y: Number(map.year),
    m: Number(map.month),
    d: Number(map.day),
    hh: Number(map.hour),
    mm: Number(map.minute),
    ss: Number(map.second),
    weekday: WEEKDAY_SHORT.indexOf(map.weekday),
  };
}

/** 固定偏移下的墙钟：把时刻加上偏移后读 UTC 字段 */
function fixedWallParts(offset: number, ts: number): WallParts {
  const d = new Date(ts + offset * 60000);
  return {
    y: d.getUTCFullYear(),
    m: d.getUTCMonth() + 1,
    d: d.getUTCDate(),
    hh: d.getUTCHours(),
    mm: d.getUTCMinutes(),
    ss: d.getUTCSeconds(),
    weekday: d.getUTCDay(),
  };
}

/**
 * 求某时刻在 IANA 时区下的偏移（分钟）。
 * 标准做法：把目标时区的墙钟当作 UTC 时刻算出来，与真实 ts 的差值即偏移；
 * 不手算偏移加减，DST 切换前后由 Intl 给出当时的真实偏移。
 */
function offsetMinutesAtIana(iana: string, ts: number): number {
  const wall = ianaWallParts(iana, ts);
  const asUtc = Date.UTC(wall.y, wall.m - 1, wall.d, wall.hh, wall.mm, wall.ss);
  return Math.round((asUtc - ts) / 60000);
}

/**
 * 解析用户时区配置：IANA 名优先，旧的固定分钟偏移作兼容回退；
 * 两者都缺或时区不可用时降级，绝不抛栈、绝不崩。
 */
export function resolveZone(
  input: { timezone?: string | null; tzOffsetMinutes?: number | null },
  refTs: number,
): ResolvedZone {
  const rawTz = typeof input.timezone === "string" ? input.timezone.trim() : "";
  const legacyOffset = finiteOffsetMinutes(input.tzOffsetMinutes);

  if (rawTz !== "") {
    const probe = probeIana(rawTz);
    if (probe.ok) {
      return {
        kind: "iana",
        iana: probe.canonical,
        offsetMinutes: offsetMinutesAtIana(probe.canonical, refTs),
        reason: null,
        notice: null,
      };
    }
    // 时区不可用：有旧偏移就用旧偏移，否则兜底东八区；提示写明退到了哪个偏移
    const fallback = legacyOffset ?? DEFAULT_OFFSET_MINUTES;
    const destLabel = formatOffset(fallback);
    const notice =
      legacyOffset !== null
        ? `时区「${rawTz}」不可用，已退到固定偏移 ${destLabel}。`
        : `时区「${rawTz}」不可用，且没有可用的固定偏移，已退到默认 ${destLabel}。`;
    return { kind: "fixed", iana: null, offsetMinutes: fallback, reason: probe.reason, notice };
  }

  if (legacyOffset !== null) {
    // 旧数据：只有固定偏移，照常跑通，不打扰用户
    return { kind: "fixed", iana: null, offsetMinutes: legacyOffset, reason: "missing", notice: null };
  }

  return {
    kind: "fixed",
    iana: null,
    offsetMinutes: DEFAULT_OFFSET_MINUTES,
    reason: "missing",
    notice: `未配置时区，已退到默认 ${formatOffset(DEFAULT_OFFSET_MINUTES)}。`,
  };
}

/** 该时刻的有效偏移（分钟）；IANA 时区按当时（含 DST 切换前后）取值，固定偏移恒定 */
export function offsetAt(zone: ResolvedZone, ts: number): number {
  if (zone.kind === "fixed") return zone.offsetMinutes;
  return offsetMinutesAtIana(zone.iana as string, ts);
}

/** 时刻 → 用户时区下的墙钟 */
export function tsToWallClock(zone: ResolvedZone, ts: number): WallClock {
  const wall = zone.kind === "iana" ? ianaWallParts(zone.iana as string, ts) : fixedWallParts(zone.offsetMinutes, ts);
  return { y: wall.y, m: wall.m, d: wall.d, hh: wall.hh, mm: wall.mm, weekday: wall.weekday };
}

/**
 * 墙钟 → 时刻（epoch 毫秒）。两遍法：先拿种子偏移求一次候选 ts，再以候选 ts 重求偏移，收敛即真实时刻。
 * 不存在的墙钟时刻（春切被跳过的那一小时）不抛异常，落在切换后一侧；
 * 重复的墙钟时刻（秋切重复那一小时）取较早那一次。
 */
export function wallClockToTs(zone: ResolvedZone, w: Omit<WallClock, "weekday">): number {
  const asUtc = Date.UTC(w.y, w.m - 1, w.d, w.hh, w.mm, 0);

  const visited = new Set<number>();
  const consistentTs: number[] = [];

  // 两个种子：解析时的参考偏移，以及把墙钟直接当 UTC 时刻求出的偏移
  const seeds = [zone.offsetMinutes, offsetAt(zone, asUtc)];
  for (const seed of seeds) {
    let ts = asUtc - seed * 60000;
    visited.add(ts);
    for (let i = 0; i < 4; i += 1) {
      const off = offsetAt(zone, ts);
      const next = asUtc - off * 60000;
      visited.add(next);
      if (next === ts) {
        consistentTs.push(ts);
        break;
      }
      ts = next;
    }
  }

  if (consistentTs.length > 0) {
    // 秋切重复的那一小时：取较早那一次（epoch 更小）
    return Math.min(...consistentTs);
  }
  // 春切被跳过的那一小时：没有真实解，落在切换后一侧（epoch 更大）
  return Math.max(...visited);
}

/** "YYYY-MM-DD"（用户时区下的日期） */
export function dateKey(zone: ResolvedZone, ts: number): string {
  const wall = tsToWallClock(zone, ts);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${wall.y}-${pad(wall.m)}-${pad(wall.d)}`;
}

/** 分钟偏移 → "+HH:MM" / "-HH:MM"：480 → "+08:00"，-210 → "-03:30" */
export function formatOffset(minutes: number): string {
  const sign = minutes < 0 ? "-" : "+";
  const abs = Math.abs(minutes);
  const h = Math.floor(abs / 60);
  const m = abs % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${sign}${pad(h)}:${pad(m)}`;
}
