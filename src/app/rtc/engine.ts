// RTC 引擎装配（D2/D4/D8）：每 tick 按灰度模式编排 rollover → plan → （on 模式）投递。
// 代码边界：本文件不 import 任何通知 / IM / 微信模块；shadow 分支从代码结构上就碰不到投递面，
// 不靠运行时 if 兜底。站内通知走装配层注入的 notify 通道回调（既有 NotificationStore 接进来）。

import type { DatabaseSync } from "node:sqlite";
import { planDay, loadRoutines } from "./plan";
import { rolloverDay } from "./rollover";
import { simulateDay } from "./simulate";
import { rtcMode, type RtcMode } from "./mode";
import { resolveZone, dateKey, type ResolvedZone } from "./tz";
import { readUserTz } from "../auth";
import { judge, nextDueAfterFire } from "./judge";
import { appendEvent } from "./events";
import type { RtcMissedReason, RtcWindowState } from "./contract";

/** 注入的站内通知载荷：kind 分类、text 中文文案、taskId 可选挂时刻表 id */
export interface RtcNotifyPayload {
  kind: string;
  text: string;
  taskId?: string;
}

export interface RtcEngineDeps {
  db: DatabaseSync;
  now(): number;
  randomUUID(): string;
  uids(): string[];
  logger?(line: string): void;
  /** 站内通知通道（装配层用既有 NotificationStore 注入；缺省时投递面只记账、不落通知行） */
  notify?(uid: string, payload: RtcNotifyPayload): Promise<void>;
  /** tick 末尾（仅 on 档）调用的 job 触发钩子；装配层注入 job-trigger，engine 不 import job 模块（边界 §1） */
  onTickEnd?(): Promise<void>;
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

/** 投递扫描读出的在飞窗口行（DB snake_case 投影） */
interface DeliverWindowRow {
  id: string;
  routine_id: string;
  label: string;
  state: RtcWindowState;
  start_ts: number;
  end_ts: number;
  every_minutes: number;
  expect_fires: number;
  fire_count: number;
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

  /** 一轮 tick：off 全零返回；shadow 只 rollover + plan；on 才进投递面（ring 投递 / expire 收口） */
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

    // 4. on 档投递完，末尾触发 job 执行体；shadow 档到此为止绝不干活，off 早已在开头 return。
    //    engine 不判 job 该不该跑，只在 tick 末尾把钩子喊一声（边界 §1）。
    if (mode === "on") {
      await this.deps.onTickEnd?.();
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
   * 投递在飞窗口（仅 on 模式每 tick 调用）。
   * 判定走 judge 纯函数：ring 投递一次（站内通知 + deliver 事件 + 记账推进），
   * expire 收口 missed 并补 missed 事件；idle 不动。
   * 幂等：已投过的那次由 fire_count / next_due_ts 记账，未到下一次 due 前重跑 tick 不会再发第二行通知。
   */
  async deliverWindow(uid: string): Promise<void> {
    const now = this.deps.now();
    const windows = this.deps.db
      .prepare(
        `SELECT w.id, w.routine_id, w.label, w.state, w.start_ts, w.end_ts, w.every_minutes,
                w.expect_fires, w.fire_count, w.next_due_ts, r.title AS routine_title
           FROM rtc_windows w
           LEFT JOIN rtc_routines r ON r.id = w.routine_id
          WHERE w.uid = ? AND w.state IN ('pending', 'ringing')`,
      )
      .all(uid) as unknown as (DeliverWindowRow & { routine_title: string | null })[];

    for (const w of windows) {
      const verdict = judge(
        {
          state: w.state,
          startTs: w.start_ts,
          endTs: w.end_ts,
          everyMinutes: w.every_minutes,
          expectFires: w.expect_fires,
          fireCount: w.fire_count,
        },
        now,
      );

      if (verdict.kind === "idle") continue;

      if (verdict.kind === "ring") {
        const fireCount = w.fire_count + 1;
        const reachedExpect = fireCount >= w.expect_fires;
        const nextDue = reachedExpect
          ? null
          : nextDueAfterFire(
              {
                startTs: w.start_ts,
                endTs: w.end_ts,
                everyMinutes: w.every_minutes,
                expectFires: w.expect_fires,
                fireCount: w.fire_count,
              },
              verdict.at,
            );

        // 站内通知：经装配层注入的 notify 通道回调进来，engine 不直接 import 通知模块
        await this.deps.notify?.(uid, {
          kind: "rtc",
          taskId: w.routine_id,
          text: `到点提醒：「${w.label}」（时刻表：${w.routine_title ?? "未命名"}）`,
        });

        // 事件流只追加：投递记录一律走 appendEvent 这唯一入口
        appendEvent(
          { db: this.deps.db, now: () => now },
          {
            uid,
            routineId: w.routine_id,
            windowId: w.id,
            action: "deliver",
            payload: { label: w.label, at: verdict.at, fireCount },
          },
        );

        if (reachedExpect) {
          // 预期次数用尽 → 收口终态 missed，原因 expect_fires_reached；fire_count 一并落库留痕
          this.deps.db
            .prepare(
              `UPDATE rtc_windows SET state = 'missed', fire_count = ?, missed_reason = 'expect_fires_reached',
                      next_due_ts = NULL, updated_ts = ? WHERE id = ?`,
            )
            .run(fireCount, now, w.id);
        } else {
          this.deps.db
            .prepare(
              `UPDATE rtc_windows SET state = 'ringing', fire_count = ?, next_due_ts = ?, updated_ts = ? WHERE id = ?`,
            )
            .run(fireCount, nextDue, now, w.id);
        }
        continue;
      }

      // expire：达预期次数或过截止时间，收口 missed + 对应原因
      this.closeWindow(w.id, verdict.reason, now);
      appendEvent(
        { db: this.deps.db, now: () => now },
        {
          uid,
          routineId: w.routine_id,
          windowId: w.id,
          action: "missed",
          payload: { label: w.label, reason: verdict.reason },
        },
      );
    }
  }

  /** 收口窗口为终态 missed：行不删，只刷 state / missed_reason / 清空 next_due_ts */
  private closeWindow(windowId: string, reason: RtcMissedReason, now: number): void {
    this.deps.db
      .prepare(
        `UPDATE rtc_windows SET state = 'missed', missed_reason = ?, next_due_ts = NULL, updated_ts = ? WHERE id = ?`,
      )
      .run(reason, now, windowId);
  }

  /**
   * ack 窗口（用户操作入口）。
   * 口径：ack 状态（acked / acked_ts）只留本地库，不进任何同步日志 / 导出——
   * 响铃确认一旦跨设备同步，两端会互相以为已响，或重复双响；所以 ack 是本机私有标记。
   * 本地库内仍补一条 action='ack' 事件供本机对账，该事件不向外导出。
   */
  async ackWindow(uid: string, windowId: string): Promise<void> {
    const now = this.deps.now();
    const row = this.deps.db
      .prepare(`SELECT id, routine_id, label, state FROM rtc_windows WHERE uid = ? AND id = ?`)
      .get(uid, windowId) as { id: string; routine_id: string; label: string; state: RtcWindowState } | undefined;

    if (!row || (row.state !== "pending" && row.state !== "ringing")) return;

    this.deps.db
      .prepare(`UPDATE rtc_windows SET state = 'acked', acked_ts = ?, updated_ts = ? WHERE id = ?`)
      .run(now, now, row.id);

    appendEvent(
      { db: this.deps.db, now: () => now },
      {
        uid,
        routineId: row.routine_id,
        windowId: row.id,
        action: "ack",
        payload: { label: row.label, at: now },
      },
    );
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
