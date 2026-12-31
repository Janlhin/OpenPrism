/** 日期小工具（S4/S5 客户端零换算，RTC#184 / 本仓 #250）：
 * - today 与日差一律来自服务端（缝 A /api/today 的 date 字段；RTC 是唯一时间判定核，网关不自己算日期）；
 * - 前端禁止用本地时钟做日期/时区计算（eslint.config.js 的 no-restricted-syntax 强制，
 *   豁免仅限行内 eslint-disable + 注释说明的非日期语义用途，如节流/请求 key/时长窗口）；
 * - 本模块只做纯字符串日历算术（Date.UTC 无时区/夏令时参与），不读本地时钟。
 */

const YMD_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** YYYY-MM-DD → 与 Unix 纪元的整天数差（纯日历算术，无时区参与）；非法串返回 NaN */
function ymdToDayNumber(ymd: string): number {
  const m = YMD_RE.exec(ymd);
  return m === null ? NaN : Math.round(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) / 86400000);
}

/** 日历日差（due - today，单位天）：due/today 均须为服务端给出的 YYYY-MM-DD；
 * 纯字符串算术，与本地时区/本地时钟无关（旧实现用本地 Date 换算，DST 边界会漂移，已废弃）。 */
export function daysUntil(due: string, today: string): number {
  return ymdToDayNumber(due) - ymdToDayNumber(today);
}

/** 星期几（0=周日 … 6=周六；非法串返回 -1）：只依赖给定的服务端日期串，不读本地时钟 */
export function weekdayOf(ymd: string): number {
  const m = YMD_RE.exec(ymd);
  return m === null ? -1 : new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]))).getUTCDay();
}

/** 日期串加 n 天（纯日历算术），返回 YYYY-MM-DD；非法串原样返回 */
export function shiftDays(ymd: string, n: number): string {
  const num = ymdToDayNumber(ymd);
  if (Number.isNaN(num)) return ymd;
  const d = new Date((num + n) * 86400000);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
}

/** 浏览器时区偏移（分钟，UTC+8 → 480）。
 * 非日期语义：仅把浏览器时区作为元数据上报给服务端（tz 查询参数），today 由服务端算好返回，
 * 客户端不据此做任何日期换算。全仓上报时区统一走这里，便于审计。 */
export function browserTzOffsetMinutes(): number {
  // eslint-disable-next-line no-restricted-syntax -- 非日期语义：仅上报浏览器时区元数据给服务端
  return -new Date().getTimezoneOffset();
}

/** 服务端时间戳 → "YYYY-MM-DD HH:mm" 展示串。
 * 非日期语义：仅把服务端给的时间戳格式化出来看，输入不是本地时钟，不参与 today/日差逻辑。 */
export function formatTs(ts: number): string {
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
