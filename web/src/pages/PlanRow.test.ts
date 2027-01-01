// #374 计划卡引用面由父页一次 /api/today 派生下传：映射、解析与请求计数的确定性验证。
import { afterEach, describe, expect, it, vi } from "vitest";
import { api, type WidgetLoose } from "../api";
import { planRefsFromToday, resolveWidgetPlanRef } from "./PlanRow";

const TODAY = {
  date: "2027-01-02",
  plans: [
    { planId: "p1", title: "写周报", status: "in_progress", due: "2027-01-02T18:00", done: false },
    { planId: "p2", title: "读书", status: "dropped", due: "2026-12-30", done: false },
    { planId: "p3", title: "晨跑", status: "todo", done: false },
    { planId: "", title: "无 id 计划", status: "todo", done: false },
  ],
};

const planWidget = (id: string, planId: string): WidgetLoose => ({
  id,
  kind: "plan",
  title: `卡片 ${id}`,
  payload: { planId },
  sort: 0,
  createdTs: 0,
});

afterEach(() => vi.unstubAllGlobals());

describe("plan 卡引用面映射（issue #374）", () => {
  it("planRefsFromToday 将一次 /api/today 投影为 planId→引用面", () => {
    expect(planRefsFromToday(TODAY)).toEqual({
      p1: { planId: "p1", title: "写周报", status: "in_progress", dropped: false, dueDate: "2027-01-02" },
      p2: { planId: "p2", title: "读书", status: "dropped", dropped: true, dueDate: "2026-12-30" },
      p3: { planId: "p3", title: "晨跑", status: "todo", dropped: false },
    });
  });

  it("resolveWidgetPlanRef 显式 ref 优先，无 ref 时同步读父页映射", () => {
    const refs = planRefsFromToday(TODAY);
    expect(resolveWidgetPlanRef(planWidget("w1", "p1"), refs)?.title).toBe("写周报");
    expect(resolveWidgetPlanRef(planWidget("w2", "missing"), refs)).toBeNull();
    expect(resolveWidgetPlanRef(planWidget("w3", "p1"))).toBeNull();
    expect(resolveWidgetPlanRef({ ...planWidget("w4", "p1"), ref: null }, refs)).toBeNull();
    expect(
      resolveWidgetPlanRef(
        { ...planWidget("w5", "p1"), ref: { planId: "p1", title: "网关引用", status: "done", dropped: false } },
        refs,
      )?.title,
    ).toBe("网关引用");
  });

  it("3 张 plan 卡只对应父页 1 次 /api/today，卡片解析过程零请求", async () => {
    const paths: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        paths.push(url);
        return { ok: true, json: async () => TODAY } as Response;
      }),
    );

    const refs = planRefsFromToday(await api.today());
    const resolved = ["w1", "w2", "w3"].map((id, idx) => resolveWidgetPlanRef(planWidget(id, `p${idx + 1}`), refs));

    expect(paths.filter((p) => p.startsWith("/api/today"))).toHaveLength(1);
    expect(resolved.map((r) => r?.title)).toEqual(["写周报", "读书", "晨跑"]);
  });
});
