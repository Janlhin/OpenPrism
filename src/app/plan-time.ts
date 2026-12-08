// 三时间与 tz 校验（任务模型 v2 第 2 片，docs/design/task-model.md §3/§8）。
// 纪律：本文件纯函数——不读库、不读时钟、不改入参；多个错误一次聚进 errors 数组，不抛异常（调用方决定怎么抛）。
// 时区换算口径与 src/app/rtc/tz.ts 一致：IANA 优先、能加载就跟随 DST；只读引用其解析函数，不改 rtc 目录。

import { resolveZone, wallClockToTs } from "./rtc/tz";

/** 一对墙钟时间：date = YYYY-MM-DD，time = HH:mm（只有有日期时才允许出现） */
export interface PlanTimePair {
  date?: string;
  time?: string;
}

/** 写入路径收到的时间与时区原始输入 */
export interface PlanTimeInput {
  start?: PlanTimePair;
  scheduled?: PlanTimePair;
  wait?: PlanTimePair;
  due?: PlanTimePair;
  /** 显式 IANA 名；缺省走用户档案时区 */
  tz?: string;
}

/** 校验时可拿到的档案上下文（缺省都按未知处理） */
export interface PlanTimeContext {
  /** 用户档案 IANA 名 */
  userTimezone?: string | null;
  /** 旧的固定偏移分钟（仅读取回退用，不回写、不推断 IANA） */
  userOffsetMinutes?: number | null;
}

export interface PlanTimeError {
  code: string;
  message: string;
}

/** 校验通过后的规整结果：日期/时间原样保留（格式已过校验），tz = 生效的 IANA 名 */
export interface PlanTimes {
  startDate?: string;
  startTime?: string;
  scheduledDate?: string;
  scheduledTime?: string;
  waitDate?: string;
  waitTime?: string;
  dueDate?: string;
  dueTime?: string;
  tz: string;
}

export type PlanTimeResult = { ok: true; times: PlanTimes } | { ok: false; errors: PlanTimeError[] };

const DATE_RE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

/** 字段中文名（报错点名用） */
const PAIR_LABEL: Record<"start" | "scheduled" | "wait" | "due", string> = {
  start: "开始",
  scheduled: "计划",
  wait: "等待",
  due: "截止",
};

function normalize(value: string | null | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
}

/** 合法日历日期（防 2026-02-31 这类正则过得去、日历不存在的日子） */
function isValidDate(value: string): boolean {
  if (!DATE_RE.test(value)) return false;
  const [y, m, d] = value.split("-").map(Number);
  const t = new Date(Date.UTC(y, m - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d;
}

function isValidTime(value: string): boolean {
  return TIME_RE.test(value);
}

/** 只填日期 = 当天 23:59（docs §3 规矩 2）；有时间就按分钟数比 */
function dayMinutes(date: string, time: string | undefined): number {
  void date;
  if (time === undefined) return 23 * 60 + 59;
  const [hh, mm] = time.split(":").map(Number);
  return hh * 60 + mm;
}

/** 探测 IANA 名在当前环境是否可用（口径照 rtc/tz.ts：构造抛 RangeError 或 resolvedOptions 对不上都判不可用） */
function probeIana(name: string): boolean {
  const zone = resolveZone({ timezone: name }, 0);
  return zone.kind === "iana";
}

/** 旧偏移 → IANA 名：只认 480=东八上海、0=UTC；其余旧偏移推断不出 IANA，按缺失处理（不回写、不硬编） */
function offsetToIana(offset: number | null | undefined): string | undefined {
  if (typeof offset !== "number" || !Number.isFinite(offset)) return undefined;
  if (Math.round(offset) === 480) return "Asia/Shanghai";
  if (Math.round(offset) === 0) return "UTC";
  return undefined;
}

/**
 * 解析并校验一组计划时间。
 * 优先级：入参 tz > 用户档案 IANA > 旧偏移推导（480→Asia/Shanghai、0→UTC）；都拿不到拒收。
 * 多错误一次返回；入参对象只读，不被修改。
 */
export function resolvePlanTimes(input: PlanTimeInput, ctx: PlanTimeContext): PlanTimeResult {
  const errors: PlanTimeError[] = [];
  const times: PlanTimes = { tz: "" };

  const pairs: Array<{ key: keyof typeof PAIR_LABEL; pair?: PlanTimePair }> = [
    { key: "start", pair: input.start },
    { key: "scheduled", pair: input.scheduled },
    { key: "wait", pair: input.wait },
    { key: "due", pair: input.due },
  ];

  for (const { key, pair } of pairs) {
    if (pair === undefined) continue;
    const label = PAIR_LABEL[key];
    const date = normalize(pair.date);
    const time = normalize(pair.time);

    if (time !== undefined && date === undefined) {
      errors.push({
        code: "time_without_date",
        message: `「${label}」只给了时间 ${time}、没有日期：HH:mm 不能单独出现（裸时间拒收）`,
      });
    }
    if (date !== undefined && !isValidDate(date)) {
      errors.push({ code: "invalid_date", message: `「${label}」日期 ${date} 不是合法的 YYYY-MM-DD` });
    }
    if (time !== undefined && !isValidTime(time)) {
      errors.push({ code: "invalid_time", message: `「${label}」时间 ${time} 不是合法的 HH:mm` });
    }
    if (date !== undefined) times[`${key}Date` as keyof PlanTimes] = date;
    if (time !== undefined) times[`${key}Time` as keyof PlanTimes] = time;
  }

  // start <= due（两者都有日期时；同一天再比时间，docs §8 不变量 1）
  const startDate = times.startDate;
  const dueDate = times.dueDate;
  if (startDate !== undefined && dueDate !== undefined) {
    const startMin = dayMinutes(startDate, times.startTime);
    const dueMin = dayMinutes(dueDate, times.dueTime);
    if (startDate > dueDate || (startDate === dueDate && startMin > dueMin)) {
      errors.push({
        code: "start_after_due",
        message: `开始时间不能晚于截止时间（开始 ${startDate}${times.startTime ? ` ${times.startTime}` : ""}，截止 ${dueDate}${times.dueTime ? ` ${times.dueTime}` : ""}）`,
      });
    }
  }

  // tz 解析：入参 > 档案 IANA > 旧偏移推导；非法 IANA 拒收；都拿不到拒收
  const rawTz = normalize(input.tz);
  const rawUserTz = normalize(ctx.userTimezone);
  let resolvedTz: string | undefined;

  if (rawTz !== undefined) {
    if (probeIana(rawTz)) {
      resolvedTz = rawTz;
    } else {
      errors.push({ code: "tz_invalid", message: `时区「${rawTz}」不是合法的 IANA 名` });
    }
  } else if (rawUserTz !== undefined) {
    if (probeIana(rawUserTz)) {
      resolvedTz = rawUserTz;
    } else {
      errors.push({ code: "tz_invalid", message: `个人资料里的时区「${rawUserTz}」不是合法的 IANA 名` });
    }
  } else {
    resolvedTz = offsetToIana(ctx.userOffsetMinutes);
    if (resolvedTz === undefined) {
      errors.push({
        code: "tz_missing",
        message: "请先在个人资料里设置 IANA 时区或显式传 tz",
      });
    }
  }

  if (errors.length > 0) return { ok: false, errors };
  times.tz = resolvedTz as string;
  return { ok: true, times };
}

/**
 * 墙钟 + IANA → epoch 毫秒瞬时。date 为空返回 null（没有可换算的时刻）。
 * 行上 tz 为空（存量行）时走 ctx 旧偏移回退；不回写、不推断 IANA。
 * 不读时钟：参考时刻取墙钟当天中午，DST 切换由 wallClockToTs 两遍法收敛。
 */
export function planInstant(
  row: { tz?: string | null },
  kind: "start" | "scheduled" | "wait" | "due",
  date?: string | null,
  time?: string | null,
  ctx: PlanTimeContext = {},
): number | null {
  void kind;
  const day = normalize(date);
  if (day === undefined) return null;
  if (!isValidDate(day)) return null;
  const [y, m, d] = day.split("-").map(Number);
  const wallTime = normalize(time) ?? "23:59";
  if (!isValidTime(wallTime)) return null;
  const [hh, mm] = wallTime.split(":").map(Number);

  const refTs = Date.UTC(y, m - 1, d, 12, 0);
  const zone =
    normalize(row.tz) !== undefined
      ? resolveZone({ timezone: row.tz as string }, refTs)
      : resolveZone({ tzOffsetMinutes: ctx.userOffsetMinutes }, refTs);

  return wallClockToTs(zone, { y, m, d, hh, mm });
}
