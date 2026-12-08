// RTC 引擎装配（D2/D4/D8）：每 tick 按灰度模式编排 rollover → plan → （on 模式）投递。
// 代码边界：本文件不 import 任何通知 / IM / 微信模块；shadow 分支从代码结构上就碰不到投递面，
// 不靠运行时 if 兜底。投递 / ack 面本片留空实现，由后续片补。

import type { DatabaseSync } from "node:sqlite";
import { planDay, loadRoutines } from "./plan";
import { rolloverDay } from "./rollover";
import { simulateDay } from "./simulate";
import { rtcMode, type RtcMode } from "./mode";
import { resolveZone, dateKey, type ResolvedZone } from "./tz";
import { readUserTz } from "../auth";

export interface RtcEngineDeps {
  db: DatabaseSync;
  now(): number;
  randomUUID(): string;
  uids(): string[];
  logger?(line: string): void;
}

export interface RtcTickResult {
  mode: RtcMode;
  planned: number;
  skipped: number;
  rolled: number;
  notices: string[];
}

interface OverviewWindow {
  routine_id: string;
  label: string;
  state: string;
  fire_count: number;
  expect_fires: number;
  next_due_ts: number | null;
}

interface OverviewEvent {
  id: number;
  action: string;
  routine_id: string | null;
  window_id: string | null;
  payload_json: string | null;
  ts: number;
}

export class RtcEngine {
  /**
   * 进程内 plan 门闩（D2）：同一天 + 同一规则指纹就跳过 plan，
   * 避免 60s tick 每轮都刷一条幽灵 plan 事件。跨日或规则变更才重 plan；
   * 进程重启后首轮重 plan 一次（窗口幂等，不会增行）。
   */
  private readonly planLatch = new Map<string, { dayKey: string; fingerprint: string }>();

  constructor(private readonly deps: RtcEngineDeps) {}

  /** 一轮 tick：off 全零返回；shadow 只 rollover + plan；on 才进投递面（本片未实现） */
  async tick(): Promise<RtcTickResult> {
    const mode = rtcMode(this.deps.db);
    if (mode === "off") return { mode, planned: 0, skipped: 0, rolled: 0, notices: [] };

    let planned = 0;
    let skipped = 0;
    let rolled = 0;
    const notices: string[] = [];
    const now = this.deps.now();

    for (const uid of this.deps.uids()) {
      const zone = this.resolveZone(uid, now);
      if (zone.notice) notices.push(zone.notice);
      const todayKey = dateKey(zone, now);

      // 1. 跨日收口：昨日及更早的在飞窗口收口成 missed（行不删）。
      // 门闩只管 plan，rollover 每轮照跑，旧窗口不会漏收口。
      const rolledDay = rolloverDay(this.deps.db, uid, todayKey);
      rolled += rolledDay.rolled;

      // 2. 当日 plan：同日同指纹整轮跳过，不刷幽灵 plan 事件（D2）；
      //    跨日或规则指纹变化才调 planDay 并刷新门闩。
      const fingerprint = this.routineFingerprint(uid);
      const latch = this.planLatch.get(uid);
      if (latch?.dayKey === todayKey && latch.fingerprint === fingerprint) {
        // 无跨日、无规则变更：plan 结果不会变，跳过本轮 plan
      } else {
        const plan = planDay(this.deps, uid, todayKey, zone);
        planned += plan.planned;
        skipped += plan.skipped;
        this.planLatch.set(uid, { dayKey: todayKey, fingerprint });
      }

      // 3. on 模式才进投递面；shadow 到此为止（绝不投递、绝不发 IM、绝不写 notifications）
      if (mode === "on") {
        await this.deliverWindow(uid);
      }
    }

    return { mode, planned, skipped, rolled, notices };
  }

  /** 廉价规则指纹：routine 条数 + 最近更新时间；条数变化或内容被改都会变 */
  private routineFingerprint(uid: string): string {
    const row = this.deps.db
      .prepare(`SELECT COUNT(*) AS n, MAX(updated_ts) AS maxTs FROM rtc_routines WHERE uid = ?`)
      .get(uid) as { n: number; maxTs: number | null };
    return `${row.n}:${row.maxTs ?? 0}`;
  }

  /** 解析某用户时区：routine 级 IANA 名优先，用户档案固定偏移作回退；降级 notice 向上带回 */
  private resolveZone(uid: string, now: number): ResolvedZone {
    const routines = loadRoutines(this.deps.db, uid);
    const timezone = routines.map((r) => r.timezone).find((t): t is string => Boolean(t)) ?? null;
    const tzOffsetMinutes = readUserTz(this.deps.db, uid) ?? null;
    return resolveZone({ timezone, tzOffsetMinutes }, now);
  }

  /**
   * 投递在飞窗口（on 模式每 tick 调用）。
   * 本片仅到影子模式：确定性模板渲染 / IM 投递 / 站内通知由后续片补；此处直接抛错，
   * 避免未实现状态下静默漏投。
   */
  async deliverWindow(_uid: string): Promise<void> {
    throw new Error("投递未实现：本片仅影子模式");
  }

  /** ack 窗口（用户操作入口）：同样留空，后续片补 */
  async ackWindow(_uid: string, _windowId: string): Promise<void> {
    throw new Error("ack 未实现：本片仅影子模式");
  }

  /** 只读总览：当前模式、时区、时刻表数、今日窗口、最近 20 条事件 */
  overview(uid: string): {
    mode: RtcMode;
    zone: { kind: "iana" | "fixed"; iana: string | null; offsetMinutes: number; notice: string | null };
    routines: number;
    windowsToday: {
      routineId: string;
      label: string;
      state: string;
      fireCount: number;
      expectFires: number;
      nextDueTs: number | null;
    }[];
    events: {
      id: number;
      action: string;
      routineId: string | null;
      windowId: string | null;
      payload: unknown;
      ts: number;
    }[];
  } {
    const now = this.deps.now();
    const zone = this.resolveZone(uid, now);
    const mode = rtcMode(this.deps.db);
    const routines = loadRoutines(this.deps.db, uid);
    const todayKey = dateKey(zone, now);

    const windows = this.deps.db
      .prepare(
        `SELECT routine_id, label, state, fire_count, expect_fires, next_due_ts FROM rtc_windows
         WHERE uid = ? AND plan_date = ? ORDER BY created_ts, id`,
      )
      .all(uid, todayKey) as unknown as OverviewWindow[];

    const events = this.deps.db
      .prepare(
        `SELECT id, action, routine_id, window_id, payload_json, ts FROM rtc_events
         WHERE uid = ? ORDER BY ts DESC, id DESC LIMIT 20`,
      )
      .all(uid) as unknown as OverviewEvent[];

    return {
      mode,
      zone: { kind: zone.kind, iana: zone.iana, offsetMinutes: zone.offsetMinutes, notice: zone.notice },
      routines: routines.length,
      windowsToday: windows.map((w) => ({
        routineId: w.routine_id,
        label: w.label,
        state: w.state,
        fireCount: w.fire_count,
        expectFires: w.expect_fires,
        nextDueTs: w.next_due_ts,
      })),
      events: events.map((e) => ({
        id: e.id,
        action: e.action,
        routineId: e.routine_id,
        windowId: e.window_id,
        payload: e.payload_json === null ? null : JSON.parse(e.payload_json),
        ts: e.ts,
      })),
    };
  }

  /** 只读预演：date 缺省今天（按用户时区算）；不写任何表 */
  simulate(uid: string, date?: string) {
    const now = this.deps.now();
    const zone = this.resolveZone(uid, now);
    const dayKey = date ?? dateKey(zone, now);
    return simulateDay({ db: this.deps.db, now: this.deps.now }, uid, dayKey, zone);
  }
}
