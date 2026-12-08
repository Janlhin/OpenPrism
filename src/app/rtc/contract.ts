// RTC 契约层：routine / 窗口 / 行记录类型 + 手写校验（不引 zod 等第三方校验库）。
// 语义对齐 spec §4.2 / §4.3 / §6.3：expectFires 算术不符要给出修正值，窗口重叠、日期类型为空、
// label 重复都要拒绝并指出问题窗口。

/** 日历日类型：工作日 / 周末 / 法定节假日 */
export type RtcDateKind = "workday" | "weekend" | "holiday";

/** 窗口状态机：pending → ringing → (acked | delivered | missed | cancelled)，另有 skipped */
export type RtcWindowState = "pending" | "ringing" | "acked" | "delivered" | "missed" | "skipped" | "cancelled";

/** 窗口收口原因：过完截止时间未响完 / 已达预期响铃次数 */
export type RtcMissedReason = "window_expired" | "expect_fires_reached";

/** 一个闹钟窗口：起止为当日墙钟 "HH:MM"，everyMinutes 为间隔分钟，expectFires 为预期响铃次数 */
export interface AlarmWindow {
  label: string;
  start: string;
  end: string;
  everyMinutes: number;
  expectFires: number;
}

/** 一份时刻表（RTC routine 的等价物） */
export interface RtcRoutine {
  id: string;
  uid: string;
  title: string;
  instruction?: string | null;
  timezone?: string | null;
  tzOffsetMinutes: number;
  dateTypes: RtcDateKind[];
  alarmWindows: AlarmWindow[];
  weekendAlarms?: AlarmWindow[];
  holidayAlarms?: AlarmWindow[];
  skipDates: string[];
  disabled: boolean;
  deliverMode: "deterministic" | "narration";
  channel: string;
  enabled: boolean;
}

/** 落库后的窗口行（rtc_windows 表的 TS 投影） */
export interface RtcWindowRow {
  id: string;
  uid: string;
  routineId: string;
  planDate: string;
  label: string;
  startTs: number;
  endTs: number;
  everyMinutes: number;
  expectFires: number;
  state: RtcWindowState;
  fireCount: number;
  ackedTs: number | null;
  missedReason: RtcMissedReason | null;
  anchorMsgId: string | null;
  nextDueTs: number | null;
  createdTs: number;
  updatedTs: number;
}

/** 校验问题：code 供程序分类，message 给人看，fix 给出可直接采用的修正值（如有） */
export interface RoutineIssue {
  code: string;
  message: string;
  fix?: string;
}

/** 把 "HH:MM" 解析为当日分钟数；格式非法或越界返回 null */
export function parseHhmm(s: string): number | null {
  const m = /^(\d{2}):(\d{2})$/.exec(s);
  if (!m) return null;
  const hh = Number(m[1]);
  const mm = Number(m[2]);
  if (hh < 0 || hh > 23 || mm < 0 || mm > 59) return null;
  return hh * 60 + mm;
}

/**
 * 窗口内预期响铃次数：ceil((end - start) / everyMinutes)，最小 1。
 * 起止解析不合法、间隔小于 1 或起止倒挂时按 1 兜底（具体问题由 validateAlarmWindow 逐条报出）。
 */
export function expectedFires(start: string, end: string, everyMinutes: number): number {
  const s = parseHhmm(start);
  const e = parseHhmm(end);
  if (s === null || e === null || everyMinutes < 1 || e <= s) return 1;
  return Math.max(1, Math.ceil((e - s) / everyMinutes));
}

/** 校验单个窗口；返回问题列表（空数组 = 通过） */
export function validateAlarmWindow(w: AlarmWindow): RoutineIssue[] {
  const issues: RoutineIssue[] = [];
  const label = w.label || "未命名窗口";
  const s = parseHhmm(w.start);
  const e = parseHhmm(w.end);

  if (w.everyMinutes < 1) {
    issues.push({
      code: "every_minutes_too_small",
      message: `窗口「${label}」的间隔必须 ≥ 1 分钟，当前为 ${w.everyMinutes} 分钟`,
      fix: "应为 1 分钟及以上",
    });
  }

  if (s === null || e === null) {
    issues.push({
      code: "invalid_time_format",
      message: `窗口「${label}」的起止时间格式必须为 HH:MM，当前为 ${w.start} / ${w.end}`,
    });
  }

  // 已知限制：本片不支持跨午夜窗口（start < end 才合法）；跨零点场景需拆成两个窗口。
  if (s !== null && e !== null && s >= e) {
    issues.push({
      code: "start_after_end",
      message: `窗口「${label}」起止倒挂：${w.start} 不早于 ${w.end}；本片刻不支持跨午夜窗口（跨零点请拆成两个窗口）`,
    });
  }

  const expected = expectedFires(w.start, w.end, w.everyMinutes);
  if (typeof w.expectFires === "number" && Number.isFinite(w.expectFires) && w.expectFires !== expected) {
    issues.push({
      code: "expect_fires_mismatch",
      message: `窗口「${label}」预期响铃次数 ${w.expectFires} 与算术结果不符`,
      fix: `应为 ${expected} 次`,
    });
  }

  return issues;
}

/** 取 routine 名下三组窗口（周末 / 节假日缺省时返回 undefined，交由规则层回退到工作日窗口） */
function windowSets(r: RtcRoutine): AlarmWindow[][] {
  return [r.alarmWindows ?? [], r.weekendAlarms ?? [], r.holidayAlarms ?? []];
}

/** 校验整条 routine：窗口逐条校验 + label 重复 + 同组内时间重叠 + dateTypes 为空 */
export function validateRoutine(r: RtcRoutine): { ok: boolean; issues: RoutineIssue[] } {
  const issues: RoutineIssue[] = [];

  if (!r.dateTypes || r.dateTypes.length === 0) {
    issues.push({
      code: "date_types_empty",
      message: `时刻表「${r.title || r.id}」未选择任何适用日期类型（工作日 / 周末 / 节假日）`,
      fix: "至少勾选一个日期类型",
    });
  }

  const allWindows: AlarmWindow[] = [];
  for (const set of windowSets(r)) allWindows.push(...set);

  // label 重复：同一 routine 内不允许重名（落库唯一键含 label，重名会互相覆盖）
  const labelCount = new Map<string, number>();
  for (const w of allWindows) {
    labelCount.set(w.label, (labelCount.get(w.label) ?? 0) + 1);
  }
  for (const [label, count] of labelCount) {
    if (count > 1) {
      issues.push({
        code: "duplicate_label",
        message: `窗口 label「${label}」在同一时刻表内重复出现 ${count} 次`,
        fix: "为每个窗口使用唯一 label",
      });
    }
  }

  // 窗口逐条算术 / 格式校验
  for (const w of allWindows) issues.push(...validateAlarmWindow(w));

  // 同组内时间重叠（不同日期类型的组互不比较：工作日窗口和周末窗口不会在同一天相遇）
  for (const set of windowSets(r)) {
    for (let i = 0; i < set.length; i++) {
      for (let j = i + 1; j < set.length; j++) {
        const a = set[i];
        const b = set[j];
        const as = parseHhmm(a.start);
        const ae = parseHhmm(a.end);
        const bs = parseHhmm(b.start);
        const be = parseHhmm(b.end);
        if (as === null || ae === null || bs === null || be === null) continue;
        if (as < be && bs < ae) {
          issues.push({
            code: "overlap",
            message: `窗口「${a.label}」（${a.start}–${a.end}）与「${b.label}」（${b.start}–${b.end}）时间重叠`,
          });
        }
      }
    }
  }

  return { ok: issues.length === 0, issues };
}
