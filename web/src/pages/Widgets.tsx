import { useCallback, useEffect, useState } from "react";
import { api, apiW, type WidgetLoose, type WidgetRefLoose } from "../api";
import { ArrowLeftIcon } from "../icons";
import { WidgetCard } from "../components/WidgetCard";
import { useI18n } from "../i18n";
import { planRefsFromToday } from "./PlanRow";

/** 「我的卡片」二级页（2026-12-12 issue #13 收敛）：便签 / 进度 / 引用卡归此页，
 *  今天页只留一个入口；卡片编辑/删除能力与原位一致，plan 卡仍只读、不写状态。 */
export function Widgets({ onBack }: { onBack: () => void }) {
  const { t } = useI18n();
  const [widgets, setWidgets] = useState<WidgetLoose[]>([]);
  const [planRefs, setPlanRefs] = useState<Record<string, WidgetRefLoose>>({});
  const [error, setError] = useState(false);

  const reload = useCallback(() => {
    // 失败不伪装成空态引导（评审 P2）：单独的失败行，下次挂载/操作自然重试
    void apiW
      .listWidgets()
      .then((list) => {
        setWidgets(list);
        setError(false);
        // 父页一次取 /api/today 下传映射，卡片自身不再逐张请求（issue #374）
        if (list.some((w) => w.kind === "plan" && w.ref === undefined)) {
          void api
            .today()
            .then((today) => setPlanRefs(planRefsFromToday(today)))
            .catch(() => setPlanRefs({}));
        }
      })
      .catch(() => setError(true));
  }, []);

  useEffect(reload, [reload]);

  return (
    <div className="mx-auto max-w-2xl px-4 py-6">
      <header className="mb-5">
        <button className="mb-2 flex items-center gap-1 text-sm text-ink2 transition hover:text-ink" onClick={onBack}>
          <ArrowLeftIcon className="h-4 w-4" />
          返回今天
        </button>
        <h1 className="text-2xl font-semibold tracking-tight text-ink">{t("nav.widgets")}</h1>
      </header>

      {error ? (
        <div className="rounded-xl border border-line bg-surface px-4 py-3 text-sm text-ink3">
          卡片加载失败，稍后重试
        </div>
      ) : widgets.length > 0 ? (
        <section className="grid grid-cols-1 gap-3 md:grid-cols-2">
          {widgets.map((w) => (
            <WidgetCard key={w.id} widget={w} onChanged={reload} planRefs={planRefs} />
          ))}
        </section>
      ) : (
        <div className="rounded-xl border border-dashed border-line bg-surface px-4 py-3 text-sm text-ink3">
          还没有自定义卡片——在对话里说一句（如「帮我建张读书进度卡，目标 300 页」），它就会出现在这里
        </div>
      )}
    </div>
  );
}
