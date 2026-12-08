// 任务模型 v2 第 2 片 · A3 三时间与 tz 校验（docs/design/task-model.md §3/§8/§11 A3）：
// 裸时间拒收、start<=due、tz 优先级与缺省/非法拒收、读取回退（含 DST）、重建/迁移旁路不卡死。

import { describe, expect, it } from "vitest";
import type { DatabaseSync } from "node:sqlite";
import { ensurePlansInvariants } from "../src/app/db";
import { insertLedgerRecord, type LedgerAppend, type LedgerRecord, type PlanRecord } from "../src/app/ledger";
import { planInstant, resolvePlanTimes } from "../src/app/plan-time";
import { migrateLedgerToPlans, rebuildPlans, upsertPlanFromRecord, type PlanTimeFields } from "../src/app/plan-store";
import { testDb } from "./helpers-db";

const NOW = Date.UTC(2026, 11, 9, 4, 0, 0);

/** 直接种账本行：seq 按数组顺序编号 */
function seedLedger(db: DatabaseSync, uid: string, items: Array<LedgerAppend & { ts: number }>): void {
  items.forEach((item, seq) => insertLedgerRecord(db, uid, { ...item, seq } as LedgerRecord));
}

/** 种一个用户：只给旧偏移（存量形态，无 IANA 名） */
function seedUser(db: DatabaseSync, uid: string, offset: number | null): void {
  db.prepare(
    "INSERT INTO users (uid, username, salt, pwd_hash, created_ts, tz_offset_minutes) VALUES (?, ?, ?, ?, ?, ?)",
  ).run(uid, "tester", "salt", "hash", 1000, offset);
}

function basePlan(over: Partial<PlanRecord & PlanTimeFields>): PlanRecord & PlanTimeFields {
  return {
    kind: "plan",
    seq: 1,
    ts: NOW,
    source: "ui",
    planId: "p1",
    title: "任务",
    scope: "deadline",
    ...over,
  };
}

describe("A3-1 裸时间拒收（有 HH:mm 没日期）", () => {
  const cases: Array<{ key: "start" | "scheduled" | "wait" | "due"; label: string }> = [
    { key: "due", label: "截止" },
    { key: "scheduled", label: "计划" },
    { key: "wait", label: "等待" },
    { key: "start", label: "开始" },
  ];

  for (const { key, label } of cases) {
    it(`${key} 只有时间 → time_without_date，报错点名「${label}」`, () => {
      const res = resolvePlanTimes({ [key]: { time: "18:00" }, tz: "Asia/Shanghai" }, {});
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.errors).toContainEqual(
          expect.objectContaining({ code: "time_without_date", message: expect.stringContaining(label) }),
        );
      }
    });
  }
});

describe("A3-2 start <= due", () => {
  it("start 早于 due（不同天）→ 通过", () => {
    const res = resolvePlanTimes(
      {
        start: { date: "2026-12-09" },
        due: { date: "2026-12-20" },
        tz: "Asia/Shanghai",
      },
      {},
    );
    expect(res.ok).toBe(true);
  });

  it("同一天、时间相等 → 通过", () => {
    const res = resolvePlanTimes(
      {
        start: { date: "2026-12-09", time: "18:00" },
        due: { date: "2026-12-09", time: "18:00" },
        tz: "Asia/Shanghai",
      },
      {},
    );
    expect(res.ok).toBe(true);
  });

  it("start 晚于 due（不同天）→ start_after_due", () => {
    const res = resolvePlanTimes(
      {
        start: { date: "2026-12-20" },
        due: { date: "2026-12-09" },
        tz: "Asia/Shanghai",
      },
      {},
    );
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.errors).toContainEqual(expect.objectContaining({ code: "start_after_due" }));
  });

  it("同一天 start 时间晚于 due 时间 → start_after_due", () => {
    const res = resolvePlanTimes(
      {
        start: { date: "2026-12-09", time: "19:00" },
        due: { date: "2026-12-09", time: "18:00" },
        tz: "Asia/Shanghai",
      },
      {},
    );
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.errors).toContainEqual(expect.objectContaining({ code: "start_after_due" }));
  });
});

describe("A3-3 tz 缺省优先级", () => {
  it("档案 IANA 优先：不传 tz → 落档案时区", () => {
    const res = resolvePlanTimes({ due: { date: "2026-12-20" } }, { userTimezone: "Asia/Shanghai" });
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.times.tz).toBe("Asia/Shanghai");
  });

  it("只有旧偏移 480 → 推导 Asia/Shanghai", () => {
    const res = resolvePlanTimes({ due: { date: "2026-12-20" } }, { userOffsetMinutes: 480 });
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.times.tz).toBe("Asia/Shanghai");
  });

  it("只有旧偏移 0 → 推导 UTC", () => {
    const res = resolvePlanTimes({ due: { date: "2026-12-20" } }, { userOffsetMinutes: 0 });
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.times.tz).toBe("UTC");
  });

  it("档案与偏移都没有 → tz_missing，提示去个人资料设置", () => {
    const res = resolvePlanTimes({ due: { date: "2026-12-20" } }, {});
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.errors).toContainEqual(
        expect.objectContaining({
          code: "tz_missing",
          message: "请先在个人资料里设置 IANA 时区或显式传 tz",
        }),
      );
    }
  });
});

describe("A3-4 非法 IANA 名", () => {
  it("Mars/Phobos → tz_invalid（中文文案）", () => {
    const res = resolvePlanTimes({ due: { date: "2026-12-20" }, tz: "Mars/Phobos" }, {});
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.errors).toContainEqual(
        expect.objectContaining({ code: "tz_invalid", message: expect.stringContaining("Mars/Phobos") }),
      );
    }
  });
});

describe("A3-5 planInstant 读取回退与 DST", () => {
  it("行上 tz 为空 + 档案偏移 330 → 瞬时比 UTC 早 330 分钟", () => {
    const ts = planInstant({ tz: null }, "due", "2026-07-15", "12:00", { userOffsetMinutes: 330 });
    expect(ts).toBe(Date.UTC(2026, 6, 15, 6, 30));
  });

  it("America/New_York 冬令时（EST, -300）：2026-01-15 12:00 → 17:00 UTC", () => {
    const ts = planInstant({ tz: "America/New_York" }, "due", "2026-01-15", "12:00", {});
    expect(ts).toBe(Date.UTC(2026, 0, 15, 17, 0));
  });

  it("America/New_York 夏令时（EDT, -240）：2026-07-15 12:00 → 16:00 UTC", () => {
    const ts = planInstant({ tz: "America/New_York" }, "due", "2026-07-15", "12:00", {});
    expect(ts).toBe(Date.UTC(2026, 6, 15, 16, 0));
  });

  it("没有日期 → 返回 null", () => {
    expect(planInstant({ tz: "Asia/Shanghai" }, "due", null, "12:00", {})).toBeNull();
  });
});

describe("A3-6 重建/迁移旁路不卡死；校验开启的单条写入被拒", () => {
  it("存量账本（带截止日、无 tz 形态）迁移与全量重建都跑通", () => {
    const db = testDb();
    const uid = "u1";
    seedUser(db, uid, 480);
    seedLedger(db, uid, [
      { kind: "plan", ts: NOW, source: "ui", planId: "p-old", title: "旧版本", scope: "day" },
      {
        kind: "plan",
        ts: NOW + 1000,
        source: "ui",
        planId: "p-dead",
        title: "截止任务",
        scope: "deadline",
        due: "2026-12-20",
      },
    ]);

    const migrated = migrateLedgerToPlans(db);
    expect(migrated.upserted).toBe(2);

    db.prepare("DELETE FROM plans").run();
    const rebuilt = rebuildPlans(db, uid);
    expect(rebuilt.upserted).toBe(2);

    const rows = db.prepare("SELECT plan_id, due_date FROM plans WHERE uid = ?").all(uid) as unknown as {
      plan_id: string;
      due_date: string | null;
    }[];
    expect(rows).toHaveLength(2);
  });

  it("校验开启：裸时间写入被拒，且不落投影行", () => {
    const db = testDb();
    const uid = "u1";
    seedUser(db, uid, 480);
    const record = basePlan({ dueDate: "2026-12-20", dueTime: "18:00" });

    // due 有日期有时间本可通过；改一个裸 wait 时间触发拒收
    const bad = basePlan({ waitTime: "09:00" });
    expect(() => upsertPlanFromRecord({ db, uid, now: () => NOW }, bad, { validate: true })).toThrow(/裸时间/);

    const count = (db.prepare("SELECT COUNT(*) AS n FROM plans WHERE uid = ?").get(uid) as { n: number }).n;
    expect(count).toBe(0);

    // 同一条合法形态（有日期、tz 由档案 480 推导）校验开启能落库
    expect(() => upsertPlanFromRecord({ db, uid, now: () => NOW }, record, { validate: true })).not.toThrow();
  });

  it("校验开启：档案与入参都没有时区 → tz_missing 拒收", () => {
    const db = testDb();
    const uid = "u1";
    // 不种用户行：档案时区与旧偏移都缺
    const record = basePlan({ dueDate: "2026-12-20" });
    expect(() => upsertPlanFromRecord({ db, uid, now: () => NOW }, record, { validate: true })).toThrow(
      /请先在个人资料里设置 IANA 时区或显式传 tz/,
    );
  });

  it("存量无 CHECK 的 plans 表：ensurePlansInvariants 事务内重建、原样搬行且幂等", () => {
    const db = testDb();
    // 退回到第 1 片形态（没有第 2 片时间 CHECK）
    db.exec("DROP TABLE plans");
    db.exec(`
      CREATE TABLE plans (
        plan_id TEXT PRIMARY KEY, uid TEXT NOT NULL, title TEXT NOT NULL, details TEXT,
        status TEXT NOT NULL CHECK (status IN ('todo','in_progress','testing','done')),
        dropped INTEGER NOT NULL DEFAULT 0, drop_reason TEXT,
        start_date TEXT, start_time TEXT, scheduled_date TEXT, scheduled_time TEXT,
        wait_date TEXT, wait_time TEXT, due_date TEXT, due_time TEXT,
        tz TEXT NOT NULL DEFAULT 'Asia/Shanghai',
        priority TEXT CHECK (priority IS NULL OR priority IN ('critical','high','medium','low')),
        sort_key TEXT, habit_times INTEGER, parent_id TEXT,
        ledger_seq INTEGER NOT NULL DEFAULT 0, created_ts INTEGER NOT NULL, updated_ts INTEGER NOT NULL
      )
    `);
    db.prepare(
      "INSERT INTO plans (plan_id, uid, title, status, dropped, tz, ledger_seq, created_ts, updated_ts, due_date) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).run("p-legacy", "u1", "存量任务", "todo", 0, "Asia/Shanghai", 1, 1000, 1000, "2026-12-20");

    ensurePlansInvariants(db);
    const after = db.prepare("SELECT plan_id, due_date FROM plans").all() as unknown as {
      plan_id: string;
      due_date: string | null;
    }[];
    expect(after).toEqual([{ plan_id: "p-legacy", due_date: "2026-12-20" }]);

    const sql = (
      db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'plans'").get() as {
        sql: string;
      }
    ).sql;
    expect(sql).toContain("due_time IS NULL OR due_date IS NOT NULL");
    expect(sql).toContain("start_date <= due_date");

    ensurePlansInvariants(db); // 幂等：再跑一次不报错、不重复搬行
    const again = db.prepare("SELECT COUNT(*) AS n FROM plans").get() as { n: number };
    expect(again.n).toBe(1);
  });
});
