// 甘特图读口（2026-12-27）：窗口/列头/日偏移/分组/裁剪的纯函数用例。
// 固定 today=2026-12-27（周日），所在周周一 = 2026-12-21。

import { describe, expect, it } from "vitest";
import { buildGanttView, GANTT_UNGROUPED_ID, mondayOf } from "../src/app/plan-gantt";
import type { ProjectionPlanView } from "../src/app/plan-read";

const TODAY = "2026-12-27";

function plan(over: Partial<ProjectionPlanView> & { planId: string; title: string }): ProjectionPlanView {
  return {
    status: "todo",
    dropped: false,
    tz: "Asia/Shanghai",
    blocked: false,
    blockers: [],
    blockerTitles: [],
    done: false,
    ...over,
  };
}

describe("甘特图：日期锚点", () => {
  it("mondayOf 周一起头，跨年与闰年都对", () => {
    expect(mondayOf("2026-12-27")).toBe("2026-12-21");
    expect(mondayOf("2026-12-21")).toBe("2026-12-21");
    expect(mondayOf("2027-01-01")).toBe("2026-12-28");
    expect(mondayOf("2028-03-01")).toBe("2028-02-28");
  });
});

describe("甘特图：窗口与列头", () => {
  it("默认 4 周：本周一到四周后；今天列标记正确", () => {
    const view = buildGanttView([], { today: TODAY });
    expect(view.from).toBe("2026-12-21");
    expect(view.to).toBe("2027-01-17");
    expect(view.days).toBe(28);
    expect(view.weeks).toBe(4);
    expect(view.columns).toHaveLength(28);
    expect(view.columns[0]).toMatchObject({ date: "2026-12-21", weekday: "一", isWeekend: false, isToday: false });
    expect(view.columns[6]).toMatchObject({ date: "2026-12-27", weekday: "日", isWeekend: true, isToday: true });
    expect(view.columns[11]).toMatchObject({ date: "2027-01-01", year: 2027, month: 1, day: 1, isMonthStart: true });
    expect(view.todayIndex).toBe(6);
    expect(view.groups).toEqual([]);
    expect(view.unscheduled).toEqual([]);
    expect(view.outsideCount).toBe(0);
  });

  it("weeks 夹在 1–8；offset 整周滑动后今天不在窗口", () => {
    expect(buildGanttView([], { today: TODAY, weeks: 2 }).days).toBe(14);
    expect(buildGanttView([], { today: TODAY, weeks: 99 }).weeks).toBe(8);
    expect(buildGanttView([], { today: TODAY, weeks: 0 }).weeks).toBe(1);
    const next = buildGanttView([], { today: TODAY, offsetDays: 28 });
    expect(next.from).toBe("2027-01-18");
    expect(next.to).toBe("2027-02-14");
    expect(next.todayIndex).toBeNull();
  });
});

describe("甘特图：计划落位、分组与状态", () => {
  it("条形/里程碑/逾期/已完成/未排期/窗口外/已放弃 各归各位", () => {
    const view = buildGanttView(
      [
        plan({
          planId: "p1",
          title: "写周报",
          status: "in_progress",
          startDate: "2026-12-23",
          dueDate: "2026-12-29",
          containerId: "c1",
          containerName: "工作",
        }),
        plan({
          planId: "p2",
          title: "买礼物",
          dueDate: "2026-12-22",
          containerId: "c1",
          containerName: "工作",
        }),
        plan({ planId: "p3", title: "旧项目", startDate: "2026-01-01", dueDate: "2026-01-05" }),
        plan({ planId: "p4", title: "无期计划" }),
        plan({ planId: "p5", title: "已放弃", dropped: true, startDate: "2026-12-24", dueDate: "2026-12-25" }),
        plan({ planId: "p6", title: "已完成旧事", status: "done", done: true, dueDate: "2026-12-22" }),
        plan({ planId: "p7", title: "旧版截止", due: "2026-12-24" }),
        plan({ planId: "p8", title: "计划日单点", scheduledDate: "2026-12-25" }),
      ],
      { today: TODAY },
    );

    expect(view.outsideCount).toBe(1);
    expect(view.unscheduled.map((p) => p.planId)).toEqual(["p4"]);
    expect(view.groups.map((g) => g.id)).toEqual(["c1", GANTT_UNGROUPED_ID]);

    const work = view.groups[0]!;
    expect(work.name).toBe("工作");
    expect(work.rows.map((r) => r.planId)).toEqual(["p1", "p2"]);
    expect(work.rows[0]).toMatchObject({
      kind: "bar",
      left: 2,
      width: 7,
      startDate: "2026-12-23",
      endDate: "2026-12-29",
      overdue: false,
      done: false,
    });
    // 窗口内已过期的单日截止：里程碑；逾期标记为真
    expect(work.rows[1]).toMatchObject({
      kind: "milestone",
      left: 1,
      width: 1,
      startDate: "2026-12-22",
      endDate: "2026-12-22",
      overdue: true,
    });

    const loose = view.groups[1]!;
    expect(loose.name).toBe("未分组");
    expect(loose.rows.map((r) => r.planId)).toEqual(["p6", "p7", "p8"]);
    expect(loose.rows[0]).toMatchObject({ done: true, overdue: false, kind: "milestone", left: 1, width: 1 });
    expect(loose.rows[1]).toMatchObject({ kind: "milestone", startDate: "2026-12-24", left: 3 });
    expect(loose.rows[2]).toMatchObject({ kind: "milestone", startDate: "2026-12-25", left: 4 });
  });

  it("跨窗口两边界的条形裁剪到窗口内，端点仍保留原起止日", () => {
    const view = buildGanttView(
      [plan({ planId: "b", title: "跨边界", startDate: "2026-12-15", dueDate: "2027-01-03" })],
      { today: TODAY },
    );
    const row = view.groups[0]!.rows[0]!;
    expect(row.left).toBe(0);
    expect(row.width).toBe(14);
    expect(row.startDate).toBe("2026-12-15");
    expect(row.endDate).toBe("2027-01-03");
  });

  it("起止填反了按日历区间归一；非法日期当没有该端点", () => {
    const swapped = buildGanttView(
      [
        plan({ planId: "s", title: "反着填", startDate: "2026-12-26", dueDate: "2026-12-24" }),
        plan({ planId: "bad", title: "坏日期", startDate: "2026-13-40" }),
      ],
      { today: TODAY },
    );
    expect(swapped.groups[0]!.rows[0]).toMatchObject({
      startDate: "2026-12-24",
      endDate: "2026-12-26",
      left: 3,
      width: 3,
    });
    expect(swapped.unscheduled.map((p) => p.planId)).toEqual(["bad"]);
  });
});
