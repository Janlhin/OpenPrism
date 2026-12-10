// 任务模型 v2 第 4 片 · A6 依赖与优先级（docs/design/task-model.md §6/§7/§11 A6）。
// hard 拦截 / soft 提示、自指拒收、多跳成环拒收、dropped 不阻塞；分数索引端点与 100 次连插压力；排序口径。

import { describe, expect, it } from "vitest";
import type { DatabaseSync } from "node:sqlite";
import { validateDep, hasCycle, isRunnable, type DepEdge } from "../src/app/plan-deps";
import { sortKeyBetween, comparePriority, comparePlans } from "../src/app/plan-sort";
import { addDep, listDeps, runnableToday } from "../src/app/plan-deps-store";
import { testDb } from "./helpers-db";

const NOW = 1_765_200_000_000;

function seedPlan(
  db: DatabaseSync,
  uid: string,
  p: {
    planId: string;
    title: string;
    status?: "todo" | "in_progress" | "testing" | "done";
    dropped?: number;
    priority?: string;
    sortKey?: string;
    scheduledDate?: string;
    dueDate?: string;
  },
): void {
  db.prepare(
    `INSERT INTO plans (
       plan_id, uid, title, status, dropped, tz, ledger_seq, created_ts, updated_ts,
       priority, sort_key, scheduled_date, due_date
     ) VALUES (?, ?, ?, ?, ?, 'Asia/Shanghai', 0, ?, ?, ?, ?, ?, ?)`,
  ).run(
    p.planId,
    uid,
    p.title,
    p.status ?? "todo",
    p.dropped ?? 0,
    NOW,
    NOW,
    p.priority ?? null,
    p.sortKey ?? null,
    p.scheduledDate ?? null,
    p.dueDate ?? null,
  );
}

function depsFor(db: DatabaseSync) {
  return { db, now: () => NOW, today: "2026-12-09" };
}

function depCount(db: DatabaseSync): number {
  return (db.prepare("SELECT COUNT(*) AS n FROM plan_deps").get() as { n: number }).n;
}

describe("A6-1 hard 前置：未完成拦截，完成后放行", () => {
  it("前置 todo → 后续不可做且 blockers 指向前置；前置 done 后后续可做", () => {
    const db = testDb();
    const uid = "u1";
    seedPlan(db, uid, { planId: "A", title: "先做 A" });
    seedPlan(db, uid, { planId: "B", title: "后做 B" });
    addDep(depsFor(db), uid, { beforeId: "A", afterId: "B", mode: "hard" });

    let result = runnableToday(depsFor(db), uid);
    expect(result.runnable).toEqual(["A"]);
    expect(result.blocked).toEqual([{ planId: "B", blockers: ["A"] }]);

    db.prepare("UPDATE plans SET status = 'done' WHERE plan_id = 'A'").run();
    result = runnableToday(depsFor(db), uid);
    expect(result.runnable).toEqual(["A", "B"]);
    expect(result.blocked).toEqual([]);
  });
});

describe("A6-2 soft 前置：只提示不拦", () => {
  it("soft 前置未完成 → 后续仍可做，blockers 里带提示", () => {
    const db = testDb();
    const uid = "u1";
    seedPlan(db, uid, { planId: "A", title: "参考 A" });
    seedPlan(db, uid, { planId: "B", title: "可做 B" });
    addDep(depsFor(db), uid, { beforeId: "A", afterId: "B", mode: "soft" });

    const result = runnableToday(depsFor(db), uid);
    expect(result.runnable).toEqual(["A", "B"]);
    expect(result.blocked).toEqual([]);
    // 纯函数层：soft 进 blockers 提示，但 runnable=true
    const edges: DepEdge[] = [{ beforeId: "A", afterId: "B", mode: "soft" }];
    const statusById = new Map([["A", { status: "todo" as const }]]);
    const verdict = isRunnable({ planId: "B", status: "todo" }, edges, statusById);
    expect(verdict).toEqual({ runnable: true, blockers: ["A"] });
  });
});

describe("A6-3 自指依赖被拒，库里不落行", () => {
  it("before==after → dependency_self，plan_deps 无行", () => {
    const db = testDb();
    const uid = "u1";
    seedPlan(db, uid, { planId: "P", title: "自己" });

    expect(() => addDep(depsFor(db), uid, { beforeId: "P", afterId: "P", mode: "hard" })).toThrow(
      /dependency_self|自己/,
    );
    expect(depCount(db)).toBe(0);

    // 纯函数层错码
    expect(validateDep({ beforeId: "P", afterId: "P", mode: "hard" })[0]?.code).toBe("dependency_self");
  });
});

describe("A6-4 三节点成环被拒；无出边的合法边不误杀", () => {
  it("A→B、B→C 落库；再加 C→A 成环拒收，库里只有前两条", () => {
    const db = testDb();
    const uid = "u1";
    seedPlan(db, uid, { planId: "A", title: "甲" });
    seedPlan(db, uid, { planId: "B", title: "乙" });
    seedPlan(db, uid, { planId: "C", title: "丙" });

    addDep(depsFor(db), uid, { beforeId: "A", afterId: "B", mode: "hard" });
    // 此时 B 尚无出边：B→C 是合法前进边，不该被误杀
    addDep(depsFor(db), uid, { beforeId: "B", afterId: "C", mode: "hard" });
    expect(depCount(db)).toBe(2);

    expect(() => addDep(depsFor(db), uid, { beforeId: "C", afterId: "A", mode: "hard" })).toThrow(/成环/);
    expect(depCount(db)).toBe(2);

    const edges = listDeps(db, uid).map((e) => `${e.beforeId}→${e.afterId}`);
    expect(edges).toEqual(["A→B", "B→C"]);

    // 纯函数层多跳成环判定
    expect(
      hasCycle(
        [
          { beforeId: "A", afterId: "B" },
          { beforeId: "B", afterId: "C" },
        ],
        {
          beforeId: "C",
          afterId: "A",
        },
      ),
    ).toBe(true);
    expect(hasCycle([{ beforeId: "A", afterId: "B" }], { beforeId: "B", afterId: "C" })).toBe(false);
  });
});

describe("A6-5 dropped 前置不阻塞后续", () => {
  it("hard 前置已放弃 → 后续可做，blockers 为空", () => {
    const db = testDb();
    const uid = "u1";
    seedPlan(db, uid, { planId: "A", title: "放弃的 A", dropped: 1 });
    seedPlan(db, uid, { planId: "B", title: "照常做 B" });
    addDep(depsFor(db), uid, { beforeId: "A", afterId: "B", mode: "hard" });

    const result = runnableToday(depsFor(db), uid);
    expect(result.runnable).toContain("B");
    expect(result.blocked).toEqual([]);
  });
});

describe("A6-6 sortKeyBetween 端点、幂等与 100 次连插压力", () => {
  it("null/null 给中间键；尾端键大于左侧；首端键小于右侧；同一输入幂等", () => {
    const mid = sortKeyBetween(null, null)!;
    expect(mid.length).toBeGreaterThan(0);
    expect(sortKeyBetween("A", null)! > "A").toBe(true);
    expect(sortKeyBetween(null, "A")! < "A").toBe(true);
    expect(sortKeyBetween("A", "C")).toBe(sortKeyBetween("A", "C"));
    expect(sortKeyBetween(null, null)).toBe(sortKeyBetween(null, null));
  });

  it("连续 100 次往尾部同一位置插键：严格递增、互不重复", () => {
    const keys: string[] = [];
    let prev: string | null = null;
    for (let i = 0; i < 100; i += 1) {
      const key: string = sortKeyBetween(prev, null)!;
      keys.push(key);
      prev = key;
    }
    for (let i = 1; i < keys.length; i += 1) {
      expect(keys[i] > keys[i - 1]).toBe(true);
    }
    expect(new Set(keys).size).toBe(100);
    // 首尾键留在回报里核对
    expect(keys[0]).toBeDefined();
    expect(keys[99]).toBeDefined();
  });
});

describe("A6-7 comparePlans 排序口径", () => {
  it("scheduled 早的在前；无 scheduled 排后；同日期 critical 优先；同键 sort_key/planId 兜底", () => {
    const rows = [
      { planId: "p-late", scheduledDate: "2026-12-20" },
      { planId: "p-early", scheduledDate: "2026-12-01" },
      { planId: "p-nosched", dueDate: "2026-12-05" },
      { planId: "p-crit", scheduledDate: "2026-12-01", priority: "critical" },
      { planId: "p-high", scheduledDate: "2026-12-01", priority: "high" },
      { planId: "p-key-z", scheduledDate: "2026-12-01", sortKey: "z" },
      { planId: "p-key-a", scheduledDate: "2026-12-01", sortKey: "a" },
    ];
    const sorted = [...rows].sort(comparePlans);
    expect(sorted.map((r) => r.planId)).toEqual([
      "p-crit",
      "p-high",
      "p-key-a",
      "p-key-z",
      "p-early",
      "p-late",
      "p-nosched",
    ]);
  });

  it("comparePriority：critical > high > medium > low > 空", () => {
    expect(comparePriority("critical", "high")).toBeLessThan(0);
    expect(comparePriority("high", "medium")).toBeLessThan(0);
    expect(comparePriority("medium", "low")).toBeLessThan(0);
    expect(comparePriority("low", undefined)).toBeLessThan(0);
    expect(comparePriority(undefined, undefined)).toBe(0);
  });
});
