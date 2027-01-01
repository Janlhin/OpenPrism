// #372 确定性回归守护：表单草稿下沉、行组件 memo 与列表投影不变量（node 环境，无 DOM/时钟依赖）。
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { TodayFlowView, TodayView } from "../api";
import { filterFlowsByPickedDate } from "./Panels";
import { projectPlanTabs } from "./Today";

const source = (name: string): string =>
  readFileSync(fileURLToPath(new URL(`./${name}`, import.meta.url)), "utf8").replace(/\r\n/g, "\n");

/** 取页面根组件函数体（各页根组件均位于文件末尾），避免子组件的局部状态误判为根状态 */
const rootBody = (name: string, component: string): string => {
  const text = source(name);
  const start = text.indexOf(`export function ${component}(`);
  expect(start).toBeGreaterThanOrEqual(0);
  return text.slice(start);
};

const declaredStateNames = (body: string): string[] =>
  Array.from(body.matchAll(/const \[(\w+), set\w+\] = useState/g), (m) => m[1]);

describe("#372 草稿状态隔离与列表投影", () => {
  it("300 条计划下投影计数与过滤结果稳定且不依赖真实时钟", () => {
    const date = "2026-06-15";
    const now = new Date(2026, 5, 15, 12).getTime();
    const plans: TodayView["plans"] = Array.from({ length: 300 }, (_, i) => {
      const base = { planId: `p${i}`, title: `计划 ${i}`, scope: "day", doneAt: undefined as number | undefined };
      if (i % 3 === 0) return { ...base, done: true, state: "done" as const, doneAt: now - (i % 40) * 86400000 };
      if (i % 3 === 1) return { ...base, done: false, state: "todo" as const };
      return {
        ...base,
        done: false,
        state: "upcoming" as const,
        due: i % 2 === 0 ? "2026-06-18" : "2026-07-15",
      };
    });
    // 100 条 todo + 3 条今日完成（i%40===0 且 i%3===0 → i=0/120/240）+ 50 条本周内 upcoming
    const expectedDone30d = plans.filter(
      (p) => p.state === "done" && p.doneAt !== undefined && p.doneAt >= now - 30 * 86400000,
    ).length;
    for (let keystroke = 0; keystroke < 20; keystroke += 1) {
      const res = projectPlanTabs(plans, date, "today", now);
      expect(res.tabCounts).toEqual({ today: 103, week: 153, all: 203, done: expectedDone30d });
      expect(res.tabPlans).toHaveLength(103);
      expect(res.doneCount).toBe(3);
    }
  });

  it("500 条流水按日下钻过滤与空态判定正确", () => {
    const flows: TodayFlowView[] = Array.from({ length: 500 }, (_, i) => ({
      seq: i + 1,
      time: new Date(2026, 5, 10 + (i % 5), 10, i % 60).getTime(),
      category: "餐饮",
    }));
    expect(filterFlowsByPickedDate(flows, null)).toEqual({ visibleFlows: flows, pickedDateEmpty: false });
    const picked = filterFlowsByPickedDate(flows, "2026-06-12");
    expect(picked.visibleFlows).toHaveLength(100);
    expect(picked.visibleFlows.every((f) => f.seq % 5 === 3)).toBe(true);
    expect(picked.pickedDateEmpty).toBe(false);
    expect(filterFlowsByPickedDate(flows, "2026-06-30")).toEqual({ visibleFlows: [], pickedDateEmpty: true });
  });

  it("草稿状态从四个页面根组件下沉到独立子组件", () => {
    expect(declaredStateNames(rootBody("Today.tsx", "Today"))).not.toEqual(
      expect.arrayContaining(["planTitle", "planDetails", "planBusy", "planError", "category", "note", "quickBusy"]),
    );
    expect(declaredStateNames(rootBody("Panels.tsx", "Panels"))).not.toContain("mergeTo");
    expect(declaredStateNames(rootBody("Memory.tsx", "Memory"))).not.toEqual(
      expect.arrayContaining(["addForm", "editing", "adding"]),
    );
    expect(declaredStateNames(rootBody("Insights.tsx", "Insights"))).not.toEqual(
      expect.arrayContaining(["expOpen", "expTitle", "expHyp", "expDays", "expBusy", "expErr"]),
    );
  });

  it("列表行 memo 化，过滤/格式化与习惯条查找均为 O(1) 或已缓存", () => {
    expect(source("Today.tsx")).toContain("const PlanRow = memo(function PlanRow(");
    expect(source("Panels.tsx")).toContain("const FlowRow = memo(function FlowRow(");
    expect(source("Memory.tsx")).toContain("const MemoryItemRow = memo(function MemoryItemRow(");
    expect(rootBody("Today.tsx", "Today")).toContain("useMemo(\n    () =>\n      projectPlanTabs(");
    expect(rootBody("Today.tsx", "Today")).toContain("stripByPlanId = useMemo(");
    expect(rootBody("Today.tsx", "Today")).not.toContain("habitStrips.find(");
    expect(rootBody("Panels.tsx", "Panels")).toContain("useMemo(\n    () => filterFlowsByPickedDate(");
    expect(rootBody("Panels.tsx", "Panels")).not.toContain("formatDate(f.time)");
  });
});
