import { useState } from "react";
import { api, type TodayPlanView } from "../api";

/**
 * 勾一下的共用逻辑：未完成→打卡；已完成→逐条作废存活打卡（与今日页同规）。
 * 先乐观翻转再发请求，成功后 reload 拿最新账本。
 */
export function usePlanToggle(reload: () => Promise<void>) {
  const [busy, setBusy] = useState<string | null>(null);
  const [optimistic, setOptimistic] = useState<Record<string, boolean>>({});
  const [error, setError] = useState("");

  const toggle = async (plan: TodayPlanView) => {
    if (busy === plan.planId) return;
    setBusy(plan.planId);
    setOptimistic((o) => ({ ...o, [plan.planId]: !plan.done }));
    try {
      if (plan.done) {
        for (const seq of plan.doneSeqs ?? []) await api.voidRecord(seq);
      } else {
        await api.checkin(plan.planId, true);
      }
      await reload();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setOptimistic((o) => {
        const next = { ...o };
        delete next[plan.planId];
        return next;
      });
      setBusy(null);
    }
  };

  return { busy, optimistic, error, toggle };
}
