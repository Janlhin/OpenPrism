import { CheckSolidIcon } from "../icons";
import type { TodayPlanView } from "../api";

/** 距今天还有几天：负数=过期，0=今天，正数=未来 */
export function daysTo(due: string, today: string): number {
  const a = Date.parse(`${due}T00:00:00`);
  const b = Date.parse(`${today}T00:00:00`);
  return Math.round((a - b) / 86_400_000);
}

/** 带截止日的，是"时间"这一类；没有截止日只有次数的，是"打卡"这一类。两者不进同一组。 */
export const isTimed = (plan: TodayPlanView): boolean => plan.due !== undefined;

/** 打卡那一类的节奏词，属于"多久一次"，跟截止日不是一回事。 */
export const CADENCE: Record<string, string> = { day: "每天", week: "每周", month: "每月", year: "每年" };

/** 时间那一类的副标题：只有"什么时候"。 */
export function dueLabel(plan: TodayPlanView, date: string): { text: string; tone: "error" | "accent" | "" } {
  if (plan.due === undefined) return { text: "", tone: "" };
  const d = daysTo(plan.due, date);
  if (d < 0) return { text: `逾期 ${-d} 天`, tone: "error" };
  if (d === 0) return { text: "今天截止", tone: "accent" };
  if (d === 1) return { text: "明天", tone: "accent" };
  return { text: plan.due.slice(5), tone: "" };
}

export const toneClass = (tone: "error" | "accent" | "") => (tone === "error" ? "text-warm" : tone === "accent" ? "text-accent" : "text-ink3");

/** 次数用圆点表示：几个点就是这一期几次，点满就是这一期完成。 */
function Dots({ done, total }: { done: number; total: number }) {
  if (total > 8) return <span className="num text-[13px] text-ink3">{done}/{total}</span>;
  return (
    <span className="flex items-center gap-1">
      {Array.from({ length: total }, (_, i) => (
        <span key={i} className={`h-2 w-2 rounded-full ${i < done ? "bg-accent" : "bg-line"}`} />
      ))}
    </span>
  );
}

/** 统一的行：勾在左，标题一行，第二行只承载一种信息（时间或次数）。 */
export function PlanRow({
  plan,
  date,
  shown,
  busy,
  onToggle,
}: {
  plan: TodayPlanView;
  date: string;
  shown: boolean;
  busy: boolean;
  onToggle: () => void;
}) {
  const due = dueLabel(plan, date);
  const total = plan.timesPerPeriod;
  return (
    <div
      className={`nt-row cursor-pointer items-center transition hover:bg-surface2/60 ${busy ? "opacity-60" : ""}`}
      onClick={onToggle}
      title={plan.done ? "点击撤销打卡（留痕可审计）" : "点击打卡"}
    >
      <span className={`nt-check shrink-0 ${shown ? "is-done" : ""}`}>{shown && <CheckSolidIcon className="h-3.5 w-3.5" />}</span>
      <div className="min-w-0 flex-1">
        <div className={`truncate text-[15px] ${shown ? "text-ink3 line-through" : "text-ink"}`}>{plan.title}</div>
        {(due.text !== "" || total !== undefined) && (
          <div className="mt-0.5 flex items-center gap-2 text-[13px]">
            {due.text !== "" && <span className={`num ${toneClass(due.tone)} ${shown ? "line-through opacity-70" : ""}`}>{due.text}</span>}
            {total !== undefined && (
              <>
                <Dots done={plan.periodCount ?? 0} total={total} />
                <span className="num text-ink3">
                  {plan.periodCount ?? 0}/{total}
                </span>
                {CADENCE[plan.scope] !== undefined && <span className="text-ink3">{CADENCE[plan.scope]}</span>}
              </>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
