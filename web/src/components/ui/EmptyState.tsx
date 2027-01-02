import type { ReactNode } from "react";
import { cx } from "./cx";

/** 空态 / 错误态统一版式：标题 + 一句下一步；有动作时给按钮位 */
export function EmptyState({
  title,
  hint,
  tone = "neutral",
  action,
  className,
}: {
  title: string;
  hint?: string;
  tone?: "neutral" | "error";
  action?: ReactNode;
  className?: string;
}) {
  return (
    <div
      role={tone === "error" ? "alert" : undefined}
      className={cx(
        "flex flex-col items-center justify-center rounded-card border border-dashed px-6 py-8 text-center",
        tone === "error" ? "border-danger/40 bg-danger2/30" : "border-line bg-surface/60",
        className,
      )}
    >
      <p className={cx("text-sm font-medium", tone === "error" ? "text-danger" : "text-ink")}>{title}</p>
      {hint !== undefined && <p className="mt-1 max-w-sm text-xs leading-relaxed text-ink2">{hint}</p>}
      {action !== undefined && <div className="mt-3 flex flex-wrap justify-center gap-2">{action}</div>}
    </div>
  );
}
