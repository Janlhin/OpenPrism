import type { HTMLAttributes, ReactNode } from "react";
import { cx } from "./cx";

export interface CardProps extends HTMLAttributes<HTMLDivElement> {
  /** 是否给内边距（默认 true）；列表类卡片常自管行内边距，传 false */
  padded?: boolean;
  /** subtle = 下沉表面 surface2；默认真 surface */
  tone?: "default" | "subtle" | "warm";
}

/** 卡片：全站唯一圆角（--radius-card）+ 发丝边框 + 轻阴影 */
export function Card({ padded = true, tone = "default", className, children, ...rest }: CardProps) {
  return (
    <div
      className={cx(
        "rounded-card border shadow-card",
        tone === "subtle"
          ? "border-line bg-surface2"
          : tone === "warm"
            ? "border-warm/30 bg-warm2/30"
            : "border-line bg-surface",
        padded && "p-4 md:p-5",
        className,
      )}
      {...rest}
    >
      {children}
    </div>
  );
}

/** 卡片标题行：左标题 + 右侧次要说明/操作 */
export function CardHeader({
  title,
  hint,
  action,
  className,
}: {
  title: ReactNode;
  hint?: ReactNode;
  action?: ReactNode;
  className?: string;
}) {
  return (
    <div className={cx("mb-3 flex flex-wrap items-baseline justify-between gap-2", className)}>
      <div className="flex flex-wrap items-baseline gap-2">
        <h2 className="text-sm font-semibold text-ink">{title}</h2>
        {hint !== undefined && <span className="text-xs text-ink3">{hint}</span>}
      </div>
      {action}
    </div>
  );
}
