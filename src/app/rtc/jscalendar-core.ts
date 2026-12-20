// JSCalendar（RFC 8984）对象 + RFC 9557 单向字符串层（#221，对齐 Rules_Todo_Cron docs/time-model.md）。
//
// 三层分工：
// - 对象层：start 存本地时间、timeZone 存 IANA 名，身份与时区分开存；
// - 字符串层：只由对象单向生成 `<本地时间><偏移>[<IANA 名>]`，不提供反向解析入口；
// - 本模块不做 ICS 出口。
//
// 运行时零第三方依赖：只用内置 Intl.DateTimeFormat / formatToParts；渲染不读宿主时钟、
// 不读本地时区、不做隐式换算。冲突与歧义必须显式失败，禁止静默兜底。

/** 契约版本：调用方可读；字段语义随版本固化。 */
export const CONTRACT_VERSION = "1.0.0";

/** tzdb 来源标记；运行时版本取自 Node/ICU 自带时区数据。 */
export const TZDB_SOURCE = "node-icu";

/** 运行时 tzdb 版本（Node 自带 ICU 时区数据版本，如 2026e）；拿不到时返回 "unknown"。 */
export function runtimeTzdbVersion(): string {
  const versions = process.versions as { tz?: string };
  return versions.tz ?? "unknown";
}

// ---- 稳定拒绝码（与 Python 参考核、黄金样本共用同一套词汇；形状类错误 code 为 null）----
export const E_UNKNOWN_ZONE = "E_UNKNOWN_ZONE";
export const E_OFFSET_SECONDS = "E_OFFSET_SECONDS";
export const E_GAP = "E_GAP";
export const E_OVERLAP = "E_OVERLAP";
export const E_OFFSET_ZONE_MISMATCH = "E_OFFSET_ZONE_MISMATCH";

export type RejectionCode =
  typeof E_UNKNOWN_ZONE | typeof E_OFFSET_SECONDS | typeof E_GAP | typeof E_OVERLAP | typeof E_OFFSET_ZONE_MISMATCH;

/** 契约拒绝：冲突与歧义显式失败；code 是稳定拒绝码，形状类错误为 null。 */
export class JSCalendarError extends Error {
  readonly code: string | null;

  constructor(message: string, code: string | null = null) {
    super(message);
    this.name = "JSCalendarError";
    this.code = code;
  }
}

/** RFC 8984 Event 子集的运行期形状；x-rtc:* 扩展键以索引签名承载。 */
export interface JSCalendarEvent {
  "@type": "Event";
  uid: string;
  start: string;
  timeZone?: string;
  duration?: string;
  title?: string;
  description?: string;
  status?: "confirmed" | "cancelled" | "tentative";
  privacy?: "public" | "private" | "secret";
  created?: string;
  updated?: string;
  recurrenceRules?: RecurrenceRule[];
  [key: string]: unknown;
}

export interface RecurrenceRule {
  frequency: "yearly" | "monthly" | "weekly" | "daily" | "hourly" | "minutely" | "secondly";
  [key: string]: unknown;
}

const UTC_ZONES = new Set(["Etc/UTC", "UTC", "Etc/GMT", "GMT"]);

/** 对象层允许的 start：本地时间或 UTC 的 Z 形式（不带偏移）。 */
const STORED_START_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z?$/;
/** 投影入参允许的 start：旧账本口径可带 ±HH:MM(:SS) 偏移，交给冲突校验处理。 */
const INPUT_START_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(Z|[+-]\d{2}:\d{2}(?::\d{2})?)?$/;
const UTC_STAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/;
const DURATION_RE = /^-?P(?:\d+W|(?:\d+Y)?(?:\d+M)?(?:\d+D)?(?:T(?:\d+H)?(?:\d+M)?(?:\d+S)?)?)$/;
const EXTENSION_RE = /^x-rtc:[A-Za-z0-9][A-Za-z0-9_-]*$/;
const ANNOTATION_RE = /[[\]()]/;

const VALID_STATUS = new Set(["confirmed", "cancelled", "tentative"]);
const VALID_PRIVACY = new Set(["public", "private", "secret"]);
const VALID_FREQUENCY = new Set(["yearly", "monthly", "weekly", "daily", "hourly", "minutely", "secondly"]);

/** 必填属性永远序列化；其余属性等于默认值时不写回。 */
const REQUIRED_KEYS = new Set(["@type", "uid", "start"]);
const DEFAULTS: Readonly<Record<string, string>> = { "@type": "Event", duration: "PT0S" };
const OWNED_OPTIONAL = new Set([
  "timeZone",
  "duration",
  "title",
  "description",
  "status",
  "privacy",
  "created",
  "updated",
  "recurrenceRules",
  "alerts",
  "alertOverrides",
  "recurrenceOverrides",
]);

const FIELD_ORDER = [
  "@type",
  "uid",
  "start",
  "timeZone",
  "duration",
  "title",
  "description",
  "status",
  "privacy",
  "created",
  "updated",
  "recurrenceRules",
];

interface WallParts {
  y: number;
  m: number;
  d: number;
  hh: number;
  mm: number;
  ss: number;
}

interface ParsedStart {
  wall: WallParts;
  /** 输入自带偏移（分钟）；无偏移或 Z 形式为 null。 */
  givenMinutes: number | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 校验 IANA 名可被当前环境加载；加载不到抛 E_UNKNOWN_ZONE，不回落固定偏移。 */
function probeZone(name: unknown): string {
  if (typeof name !== "string" || name === "") {
    throw new JSCalendarError("timeZone 必须是非空 IANA 时区名");
  }
  let formatter: Intl.DateTimeFormat;
  try {
    formatter = new Intl.DateTimeFormat("en-US", { timeZone: name });
  } catch {
    throw new JSCalendarError(`timeZone 无法加载（名字拼错或缺 tzdata）：${name}`, E_UNKNOWN_ZONE);
  }
  const resolved = formatter.resolvedOptions().timeZone;
  if (!resolved) {
    throw new JSCalendarError(`timeZone 无法加载（名字拼错或缺 tzdata）：${name}`, E_UNKNOWN_ZONE);
  }
  return name;
}

/** 某瞬时在目标时区的墙钟（formatToParts，不拼字符串再解析）。 */
function wallPartsAt(iana: string, ts: number): WallParts {
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone: iana,
    hourCycle: "h23",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
    second: "numeric",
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
  };
}

function utcOf(wall: WallParts): number {
  return Date.UTC(wall.y, wall.m - 1, wall.d, wall.hh, wall.mm, wall.ss);
}

/** 某瞬时在目标时区的偏移（分钟）：墙钟当 UTC 求出的时刻与真实瞬时之差。 */
function offsetAtInstant(iana: string, ts: number): number {
  const wall = wallPartsAt(iana, ts);
  return Math.round((utcOf(wall) - ts) / 60000);
}

function wallsEqual(a: WallParts, b: WallParts): boolean {
  return a.y === b.y && a.m === b.m && a.d === b.d && a.hh === b.hh && a.mm === b.mm && a.ss === b.ss;
}

/**
 * 把无偏移墙钟放进时区：空档（gap）/ 重复（overlap）一律报错，返回唯一偏移。
 * 两遍法收敛到候选瞬时，再在其附近采样两侧偏移，统计能往返到原墙钟的瞬时个数：
 * 0 个 = 空档，多于 1 个 = 重复，恰好 1 个 = 正常墙钟。
 */
function resolveWall(wall: WallParts, zone: string): { offsetMinutes: number } {
  const asUtc = utcOf(wall);
  const offSeed = offsetAtInstant(zone, asUtc);
  const instA = asUtc - offSeed * 60000;
  const offB = offsetAtInstant(zone, instA);
  const instB = asUtc - offB * 60000;
  const seeds = [instA, instB, instA - 3600_000, instA + 3600_000, instB - 3600_000, instB + 3600_000];
  const offsets = new Set(seeds.map((ts) => offsetAtInstant(zone, ts)));

  let valid = 0;
  let chosenOffset: number | null = null;
  for (const off of offsets) {
    const inst = asUtc - off * 60000;
    if (wallsEqual(wallPartsAt(zone, inst), wall)) {
      valid += 1;
      chosenOffset = off;
    }
  }

  if (valid === 0) {
    throw new JSCalendarError(`start 落在 DST 春切空档（该墙钟不存在）：${formatWall(wall)}[${zone}]`, E_GAP);
  }
  if (valid > 1) {
    throw new JSCalendarError(`start 落在 DST 秋切重复段（同一墙钟出现两次）：${formatWall(wall)}[${zone}]`, E_OVERLAP);
  }
  return { offsetMinutes: chosenOffset as number };
}

function formatWall(wall: WallParts): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${wall.y}-${pad(wall.m)}-${pad(wall.d)}T${pad(wall.hh)}:${pad(wall.mm)}:${pad(wall.ss)}`;
}

/** 解析 start：拆出墙钟与输入偏移；偏移含秒直接抛 E_OFFSET_SECONDS。 */
function parseStart(start: string): ParsedStart {
  const match = INPUT_START_RE.exec(start);
  if (!match) {
    throw new JSCalendarError(`start 不是合法 ISO 8601：${start}`);
  }
  const wall: WallParts = {
    y: Number(match[1]),
    m: Number(match[2]),
    d: Number(match[3]),
    hh: Number(match[4]),
    mm: Number(match[5]),
    ss: Number(match[6]),
  };
  const offset = match[7];
  if (offset === undefined || offset === "Z") return { wall, givenMinutes: null };
  const sign = offset[0] === "-" ? -1 : 1;
  const [hh, mm, ss] = offset.slice(1).split(":").map(Number);
  if (ss !== undefined && ss !== 0) {
    throw new JSCalendarError("偏移含秒，RFC 9557 的 offset 只到分钟，拒绝静默截断", E_OFFSET_SECONDS);
  }
  return { wall, givenMinutes: sign * (hh * 60 + mm) };
}

/** 偏移分钟 → "+HH:MM" / "-HH:MM"。 */
function formatOffset(minutes: number): string {
  const sign = minutes < 0 ? "-" : "+";
  const abs = Math.abs(minutes);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

function isValidDuration(text: unknown): text is string {
  return (
    typeof text === "string" && DURATION_RE.test(text) && !text.endsWith("P") && !text.endsWith("T") && /\d/.test(text)
  );
}

function checkAlerts(value: unknown, what: string): void {
  if (value === null || value === undefined) return;
  if (!Array.isArray(value)) throw new JSCalendarError(`${what} 必须是数组`);
  for (const alert of value) {
    if (!isRecord(alert)) throw new JSCalendarError(`${what} 项必须是对象`);
    if (alert.action !== "display") throw new JSCalendarError(`${what} action 只支持 display：${String(alert.action)}`);
    if (!isValidDuration(alert.trigger)) {
      throw new JSCalendarError(`${what} trigger 必须是 ISO 8601 时长：${String(alert.trigger)}`);
    }
    if (alert.relatedTo !== undefined && alert.relatedTo !== "start" && alert.relatedTo !== "end") {
      throw new JSCalendarError(`${what} relatedTo 只能是 start / end：${String(alert.relatedTo)}`);
    }
  }
}

/** 按契约做运行期校验（纯内置能力）；不返回、不改写入参，默认值只由序列化层处理。 */
export function validateEvent(event: Record<string, unknown>): void {
  if (!isRecord(event)) throw new JSCalendarError("JSCalendar 事件必须是对象");
  if (event["@type"] !== "Event") throw new JSCalendarError('@type 必须显式写成 "Event"');

  const uid = event.uid;
  if (typeof uid !== "string" || uid === "") throw new JSCalendarError("uid 必填且必须是非空字符串");

  const start = event.start;
  if (typeof start !== "string") throw new JSCalendarError("start 必填且必须是字符串");
  if (ANNOTATION_RE.test(start)) {
    throw new JSCalendarError(`start 不能携带 [...] 注解（那是 RFC 9557 字符串形态）：${start}`);
  }
  if (!STORED_START_RE.test(start)) {
    throw new JSCalendarError(`start 只能是本地时间 YYYY-MM-DDTHH:MM:SS 或 UTC 的 ...Z 形式（不带偏移）：${start}`);
  }

  const timeZone = event.timeZone;
  if (start.endsWith("Z")) {
    if (timeZone !== undefined && !(typeof timeZone === "string" && UTC_ZONES.has(timeZone))) {
      throw new JSCalendarError(`UTC 形式 start 的 timeZone 只能是 UTC 别名：${String(timeZone)}`);
    }
  } else {
    if (timeZone === undefined) {
      throw new JSCalendarError("本地时间 start 必须带 timeZone；UTC 事件请写成 ...Z 并显式声明");
    }
    probeZone(timeZone);
  }

  const duration = event.duration;
  if (duration !== undefined && !isValidDuration(duration)) {
    throw new JSCalendarError(`duration 不是合法 ISO 8601 时长：${String(duration)}`);
  }

  const title = event.title;
  if (title !== undefined && (typeof title !== "string" || title === "")) {
    throw new JSCalendarError("title 必须是非空字符串");
  }
  const description = event.description;
  if (description !== undefined && typeof description !== "string") {
    throw new JSCalendarError("description 必须是字符串");
  }
  const status = event.status;
  if (status !== undefined && !VALID_STATUS.has(String(status))) {
    throw new JSCalendarError(`status 不在 RFC 8984 枚举内：${String(status)}`);
  }
  const privacy = event.privacy;
  if (privacy !== undefined && !VALID_PRIVACY.has(String(privacy))) {
    throw new JSCalendarError(`privacy 不在 RFC 8984 枚举内：${String(privacy)}`);
  }
  for (const field of ["created", "updated"] as const) {
    const stamp = event[field];
    if (stamp !== undefined && !(typeof stamp === "string" && UTC_STAMP_RE.test(stamp))) {
      throw new JSCalendarError(`${field} 必须是 UTCDateTime（以 Z 结尾）：${String(stamp)}`);
    }
  }

  const rules = event.recurrenceRules;
  if (rules !== undefined) {
    if (!Array.isArray(rules)) throw new JSCalendarError("recurrenceRules 必须是数组");
    for (const rule of rules) {
      if (!isRecord(rule) || !VALID_FREQUENCY.has(String(rule.frequency))) {
        throw new JSCalendarError(`recurrenceRules 项缺少合法 frequency：${JSON.stringify(rule)}`);
      }
    }
  }

  checkAlerts(event.alerts, "alerts");

  for (const key of Object.keys(event)) {
    if (key.startsWith("x-") && !EXTENSION_RE.test(key)) {
      throw new JSCalendarError(`私有扩展必须写成 x-rtc:<名字>（字母数字开头）：${key}`);
    }
  }
}

/** 序列化前整理：必填永远保留；自有可选与 x-rtc:* 的 null / 默认值裁掉；未知属性原样保留。 */
export function stripDefaults(obj: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (REQUIRED_KEYS.has(key)) {
      out[key] = value;
    } else if (OWNED_OPTIONAL.has(key) || key.startsWith("x-rtc:")) {
      if (value === null) continue;
      if (key in DEFAULTS && DEFAULTS[key] === value) continue;
      out[key] = value;
    } else {
      out[key] = value;
    }
  }
  return out;
}

/** 校验 + 裁默认值 + 按固定字段顺序输出 JSON（读 → 写 → 读幂等）。 */
export function serializeEvent(obj: Record<string, unknown>): string {
  const canonical = stripDefaults(obj);
  validateEvent(canonical);
  const ordered: Record<string, unknown> = {};
  for (const key of FIELD_ORDER) {
    if (key in canonical) ordered[key] = canonical[key];
  }
  for (const key of Object.keys(canonical).sort()) {
    if (!(key in ordered)) ordered[key] = canonical[key];
  }
  return JSON.stringify(ordered, null, 2);
}

/** 读回对象：只收 JSON 文本，校验后同样裁掉默认值，保证写回内容一致。 */
export function loadEvent(text: string): JSCalendarEvent {
  if (typeof text !== "string") throw new JSCalendarError(`loadEvent 只接受 JSON 文本：${typeof text}`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new JSCalendarError("不是合法 JSON");
  }
  if (!isRecord(parsed)) throw new JSCalendarError("JSCalendar 事件必须是 JSON 对象");
  const canonical = stripDefaults(parsed);
  validateEvent(canonical);
  return canonical as JSCalendarEvent;
}

/**
 * 由对象单向生成 RFC 9557 字符串：`2026-12-07T20:19:00+08:00[Asia/Shanghai]`。
 * 本模块不提供反向解析函数；要读字符串请先拿到 JSCalendar 对象（docs/time-model.md §3）。
 */
export function formatRfc9557(event: Record<string, unknown>): string {
  validateEvent(event);
  const start = String(event.start);
  if (start.endsWith("Z")) {
    const name = typeof event.timeZone === "string" && event.timeZone !== "" ? event.timeZone : "Etc/UTC";
    return `${start}[${name}]`;
  }
  const zone = probeZone(event.timeZone);
  const { wall } = parseStart(start);
  const { offsetMinutes } = resolveWall(wall, zone);
  return `${start}${formatOffset(offsetMinutes)}[${zone}]`;
}

/** 投影输入生成 JSCalendar 对象；偏移必须等于时区名在该墙钟上的偏移，不一致即拒绝。 */
export function toJSCalendar(input: {
  uid: string;
  start: string;
  timeZone: string;
  duration?: string;
  title?: string;
  extensions?: Record<string, unknown>;
}): JSCalendarEvent {
  if (typeof input.uid !== "string" || input.uid === "") {
    throw new JSCalendarError(`uid 必须是非空字符串：${String(input.uid)}`);
  }
  const zone = probeZone(input.timeZone);
  const { wall, givenMinutes } = parseStart(input.start);
  const { offsetMinutes } = resolveWall(wall, zone);
  if (givenMinutes !== null && givenMinutes !== offsetMinutes) {
    throw new JSCalendarError(
      `start 的偏移与时区名冲突：${formatOffset(givenMinutes)}[${zone}] 在该墙钟上是 ` +
        `${formatOffset(offsetMinutes)}；拒绝静默换算，也不取一侧`,
      E_OFFSET_ZONE_MISMATCH,
    );
  }

  const event: Record<string, unknown> = {
    "@type": "Event",
    uid: input.uid,
    start: formatWall(wall),
    timeZone: zone,
  };
  if (input.duration !== undefined) {
    if (!isValidDuration(input.duration)) {
      throw new JSCalendarError(`duration 必须是 ISO 8601 时长：${String(input.duration)}`);
    }
    event.duration = input.duration;
  }
  if (input.title !== undefined) {
    if (typeof input.title !== "string" || input.title === "") {
      throw new JSCalendarError(`title 必须是非空字符串：${String(input.title)}`);
    }
    event.title = input.title;
  }
  if (input.extensions) {
    for (const [key, value] of Object.entries(input.extensions)) {
      if (!EXTENSION_RE.test(key)) {
        throw new JSCalendarError(`私有扩展必须写成 x-rtc:<名字>（字母数字开头）：${key}`);
      }
      event[key] = value;
    }
  }

  const canonical = stripDefaults(event);
  validateEvent(canonical);
  return canonical as JSCalendarEvent;
}
