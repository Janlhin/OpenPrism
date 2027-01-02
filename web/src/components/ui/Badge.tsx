import type { ReactNode } from "react";
import { cx } from "./cx";

export type BadgeTone = "neutral" | "accent" | "warm" | "danger";

const TONE: Record<BadgeTone, string> = {
  neutral: "bg-surface2 text-ink2",
  accent: "bg-accent3 text-accent",
  warm: "bg-warm2 text-warm",
  danger: "bg-danger2 text-danger",
};

/** 小徽标 / 计数 / 状态标签：最小 12px 字号，圆角胶囊 */
export function Badge({
  tone = "neutral",
  className,
  children,
}: {
  tone?: BadgeTone;
  className?: string;
  children: ReactNode;
}) {
  return (
    <span
      className={cx(
        "inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium leading-none",
        TONE[tone],
        className,
      )}
    >
      {children}
    </span>
  );
}
