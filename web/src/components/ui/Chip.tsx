import type { ReactNode } from "react";
import { cx } from "./cx";

/** 可选胶囊（分类 / 场景 / 标签过滤）：active 时描边与浅底跟随 color（默认 accent） */
export function Chip({
  active = false,
  onClick,
  color,
  children,
  className,
  ariaPressed,
}: {
  active?: boolean;
  onClick: () => void;
  /** 分类色（CSS 颜色值）；不传走主题 accent */
  color?: string;
  children: ReactNode;
  className?: string;
  ariaPressed?: boolean;
}) {
  return (
    <button
      type="button"
      aria-pressed={ariaPressed ?? active}
      onClick={onClick}
      style={{
        borderColor: active ? (color ?? "var(--accent)") : "var(--line)",
        background: active
          ? color
            ? `color-mix(in srgb, ${color} 12%, transparent)`
            : "var(--accent-3)"
          : "transparent",
        color: active ? "var(--ink)" : "var(--ink-2)",
        fontWeight: active ? 600 : 400,
      }}
      className={cx(
        "ui-tap inline-flex shrink-0 items-center gap-1.5 rounded-full border px-3 py-1.5 text-xs transition hover:border-accent hover:text-ink",
        className,
      )}
    >
      {children}
    </button>
  );
}
