// 快速添加标题里的中文时间表达解析（issue #9）。
// 纪律：纯函数——「现在」与用户档案时区作为入参注入，函数内部不读 Date.now()、不读库、不改入参；
// 认不出可识别的时间表达就返回 null，调用方当纯文本处理，一个时间字段都不许动。
// 时间口径与 plan-time.ts / rtc/tz.ts 一致：墙钟 + IANA 时区，相对日期按档案时区的当地日历日推算。

import { resolvePlanTimes, type PlanTimeContext, type PlanTimeInput, type PlanTimePair } from "./plan-time";
import type { PlanTimeFields } from "./plan-store";
import { resolveZone, tsToWallClock, type WallClock } from "./rtc/tz";

/** 落到哪个三时间字段：start=可开始，scheduled=计划做，due=截止 */
export type QuickTimeField = "start" | "scheduled" | "due";

export interface QuickTimeMatch {
  field: QuickTimeField;
  /** YYYY-MM-DD（档案时区当地日期） */
  date: string;
  /** HH:mm；缺钟点或钟点存疑时不带 */
  time?: string;
  /** 命中的原文片段（可解释：回执/测试都拿它对账） */
  fragment: string;
  /** 判读结论与理由：日期怎么锚的、钟点怎么折算的、为什么落这个字段 */
  reason: string;
}

/** 星期词：周日/天=0 … 周六=6（与 rtc/tz.ts WallClock.weekday 同口径） */
const WEEKDAY: Record<string, number> = {
  日: 0,
  天: 0,
  一: 1,
  二: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
};

/** 钟点中文数字（1–12） */
const HOUR_WORDS: Record<string, number> = {
  一: 1,
  二: 2,
  两: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9,
  十: 10,
  十一: 11,
  十二: 12,
};

/** 时段词：pm=true 时 1–11 点折成下午/晚上钟点；label 进理由文案 */
const PERIODS: Array<{ word: string; pm: boolean; label: string }> = [
  { word: "凌晨", pm: false, label: "凌晨（0–5 点）" },
  { word: "早上", pm: false, label: "早上（6–8 点）" },
  { word: "早晨", pm: false, label: "早晨（6–8 点）" },
  { word: "上午", pm: false, label: "上午（9–11 点）" },
  { word: "中午", pm: false, label: "中午（12 点）" },
  { word: "下午", pm: true, label: "下午（12–17 点）" },
  { word: "傍晚", pm: true, label: "傍晚（17–18 点）" },
  { word: "晚上", pm: true, label: "晚上（18–23 点）" },
];

const pad2 = (n: number): string => String(n).padStart(2, "0");

function dateString(y: number, m: number, d: number): string {
  return `${y}-${pad2(m)}-${pad2(d)}`;
}

/** 当地日历日 +N 天（在 UTC 日期上加减，避开 DST 当天挪点） */
function addDays(base: WallClock, days: number): { y: number; m: number; d: number } {
  const ts = Date.UTC(base.y, base.m - 1, base.d) + days * 86400000;
  const t = new Date(ts);
  return { y: t.getUTCFullYear(), m: t.getUTCMonth() + 1, d: t.getUTCDate() };
}

interface DateAnchor {
  y: number;
  m: number;
  d: number;
  /** 日期片段原文 */
  word: string;
  /** 日期判读理由片段 */
  why: string;
}

/** 从标题里认日期锚点；认不出返回 null（时间短语单独出现时锚今天，由调用方补） */
function matchDate(title: string, wall: WallClock): DateAnchor | null {
  // N 天后：「3 天后」「3 天后截止」
  const afterDays = /(\d+)\s*天后/.exec(title);
  if (afterDays !== null) {
    const n = Number(afterDays[1]);
    const target = addDays(wall, n);
    return {
      ...target,
      word: afterDays[0],
      why: `「${afterDays[0]}」按档案时区今天 +${n} 天`,
    };
  }

  // 月底（前）：当月最后一天
  if (/月底/.test(title)) {
    const last = new Date(Date.UTC(wall.y, wall.m, 0));
    return {
      y: wall.y,
      m: wall.m,
      d: last.getUTCDate(),
      word: "月底",
      why: "「月底」取当月最后一天",
    };
  }

  const relative: Array<[RegExp, number, string]> = [
    [/今天|今日/, 0, "「今天」锚定档案时区当天"],
    [/明天|明日/, 1, "「明天」锚定档案时区今天 +1 天"],
    [/后天/, 2, "「后天」锚定档案时区今天 +2 天"],
  ];
  for (const [re, days, why] of relative) {
    const hit = re.exec(title);
    if (hit !== null) {
      const target = addDays(wall, days);
      return { ...target, word: hit[0], why };
    }
  }

  // 星期：「下周三」按下周（周一起算）的周三；「周三」取接下来最近的一个周三（当天命中即今天）
  const weekday = /(下)?(周|星期)(日|天|一|二|三|四|五|六)/.exec(title);
  if (weekday !== null) {
    const targetWd = WEEKDAY[weekday[3]!]!;
    const mondayDiff = (wall.weekday + 6) % 7; // 今天距本周一的天数
    let diff: number;
    if (weekday[1] !== undefined) {
      const targetFromMonday = (targetWd + 6) % 7; // 周一=0 … 周日=6
      diff = 7 - mondayDiff + targetFromMonday;
    } else {
      diff = (targetWd - wall.weekday + 7) % 7;
    }
    const target = addDays(wall, diff);
    const word = weekday[0];
    const why =
      weekday[1] !== undefined
        ? `「${word}」按下周（周一起算）推算（向后 ${diff} 天）`
        : `「${word}」取接下来最近的一个周${weekday[3]}（向后 ${diff} 天）`;
    return { ...target, word, why };
  }

  return null;
}

interface TimeParts {
  time?: string;
  word: string;
  why: string;
}

/** 从标题里认钟点；钟点存疑（没带上下午）就只出日期、不带 time，不猜上下午 */
function matchTime(title: string): TimeParts {
  // 24 小时制 HH:mm
  const clock24 = /(\d{1,2}):(\d{2})/.exec(title);
  if (clock24 !== null) {
    const hh = Number(clock24[1]);
    const mm = Number(clock24[2]);
    if (hh <= 23 && mm <= 59) {
      return {
        time: `${pad2(hh)}:${pad2(mm)}`,
        word: clock24[0],
        why: `「${clock24[0]}」按 24 小时制直读`,
      };
    }
  }

  const periodWord = PERIODS.find((p) => title.includes(p.word));
  const hourRe = /(十一|十二|两|一|二|三|四|五|六|七|八|九|十|\d{1,2})\s*点(半|刻|\d{1,2}\s*分)?/.exec(title);
  if (hourRe === null) return { word: "", why: "标题里没有可辨认的钟点" };

  const hourWord = hourRe[1]!;
  const hour = HOUR_WORDS[hourWord] ?? Number(hourWord);
  if (!Number.isInteger(hour) || hour < 1 || hour > 12) return { word: hourRe[0], why: "钟点数字越界，只保留日期" };

  const suffix = hourRe[2];
  let mm = 0;
  if (suffix === "半") mm = 30;
  else if (suffix === "刻") mm = 15;
  else if (suffix !== undefined) mm = Number(suffix.replace(/\D/g, ""));
  if (mm > 59) return { word: hourRe[0], why: "分钟越界，只保留日期" };

  if (periodWord === undefined) {
    // 没带上下午：12 小时制上下午存疑，不猜，钟点留空
    return {
      word: hourRe[0],
      why: `「${hourRe[0]}」没带上午/下午，上下午存疑，只落日期不落钟点`,
    };
  }

  let hh = hour;
  if (periodWord.pm && hour < 12) hh += 12;
  return {
    time: `${pad2(hh)}:${pad2(mm)}`,
    word: `${periodWord.word}${hourRe[0]}`,
    why: `「${periodWord.word}${hourRe[0]}」按${periodWord.label}折算 → ${pad2(hh)}:${pad2(mm)}`,
  };
}

/** 字段判读：截止语气词 → due；开始语气词 → start；其余裸时间表达 → scheduled（打算哪天做） */
function pickField(title: string): QuickTimeField {
  if (/截止|之前|为止|月底前|前交/.test(title)) return "due";
  if (/开始/.test(title)) return "start";
  return "scheduled";
}

/**
 * 解析标题里的中文时间表达。
 * @param title 快速添加的原始标题（不改写、不剥离命中片段）
 * @param now 注入的当前时刻（epoch 毫秒）；函数内部不读时钟
 * @param ctx 用户档案时区（IANA 优先，旧固定偏移回退；与 plan-time.ts 同口径）
 * @returns 命中结果；认不出时间表达返回 null
 */
export function parseQuickTime(title: string, now: number, ctx: PlanTimeContext): QuickTimeMatch | null {
  const zone = resolveZone({ timezone: ctx.userTimezone, tzOffsetMinutes: ctx.userOffsetMinutes }, now);
  const wall = tsToWallClock(zone, now);

  const anchor = matchDate(title, wall);
  const time = matchTime(title);
  if (anchor === null && time.time === undefined && time.word === "") return null;

  const date = anchor !== null ? dateString(anchor.y, anchor.m, anchor.d) : dateString(wall.y, wall.m, wall.d);
  const field = pickField(title);
  const fragment = [anchor?.word, time.word].filter(Boolean).join("");
  const dateWhy = anchor !== null ? anchor.why : "只有钟点、没给日期，锚定档案时区当天";
  const fieldWhy =
    field === "due"
      ? "含截止语气词，落「截止」"
      : field === "start"
        ? "含开始语气词，落「可开始」"
        : "无截止/开始语气词，落「计划做」";
  const reason = `${dateWhy}；${time.why}；${fieldWhy}`;

  return {
    field,
    date,
    ...(time.time !== undefined ? { time: time.time } : {}),
    fragment,
    reason,
  };
}

export interface QuickTimeFields {
  /** 落到投影三时间列的字段（含规整后的 tz） */
  fields: PlanTimeFields;
  /** 折叠层 legacy due 键：仅命中截止字段时返回，与旧 scope 账本口径对齐 */
  legacyDue?: string;
}

/**
 * 解析结果 → 写账本条目的字段。过一遍 resolvePlanTimes 规整与校验（裸时间/日历合法/tz 缺省同既有写入口径）；
 * 校验不过返回 null：调用方退回纯文本路径，不改任何时间字段。
 */
export function quickTimeFields(match: QuickTimeMatch, ctx: PlanTimeContext): QuickTimeFields | null {
  const pair: PlanTimePair = { date: match.date, ...(match.time !== undefined ? { time: match.time } : {}) };
  const input: PlanTimeInput = { [match.field]: pair };
  const resolved = resolvePlanTimes(input, ctx);
  if (!resolved.ok) return null;
  const t = resolved.times;

  const fields: PlanTimeFields = { tz: t.tz };
  if (match.field === "start") {
    if (t.startDate !== undefined) fields.startDate = t.startDate;
    if (t.startTime !== undefined) fields.startTime = t.startTime;
  } else if (match.field === "scheduled") {
    if (t.scheduledDate !== undefined) fields.scheduledDate = t.scheduledDate;
    if (t.scheduledTime !== undefined) fields.scheduledTime = t.scheduledTime;
  } else {
    if (t.dueDate !== undefined) fields.dueDate = t.dueDate;
    if (t.dueTime !== undefined) fields.dueTime = t.dueTime;
  }
  return {
    fields,
    ...(match.field === "due" && t.dueDate !== undefined ? { legacyDue: t.dueDate } : {}),
  };
}
