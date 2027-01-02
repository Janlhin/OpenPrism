import type { ButtonHTMLAttributes } from "react";
import { cx } from "./cx";

export type ButtonVariant = "primary" | "secondary" | "ghost" | "soft" | "warn" | "danger";
export type ButtonSize = "sm" | "md";

/** 五种语义 × 两档尺寸；圆角走 --radius-control，触控端由 .ui-tap 保证 44px 下限 */
const VARIANT: Record<ButtonVariant, string> = {
  primary: "bg-accent2 text-white hover:opacity-90",
  secondary: "border border-line bg-surface text-ink hover:border-accent hover:text-accent",
  ghost: "text-ink2 hover:bg-surface2 hover:text-ink",
  soft: "bg-accent3 text-accent hover:bg-accent hover:text-white",
  warn: "bg-warm2 text-warm hover:opacity-90",
  danger: "border border-danger/40 bg-danger2/40 text-danger hover:bg-danger hover:text-white",
};

const SIZE: Record<ButtonSize, string> = {
  sm: "min-h-8 px-2.5 py-1 text-xs",
  md: "min-h-10 px-3.5 py-2 text-sm",
};

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: ButtonSize;
  /** 提交中：禁用并标记 aria-busy，文案由调用方保留（不自动改写） */
  busy?: boolean;
}

export function Button({
  variant = "secondary",
  size = "md",
  busy = false,
  className,
  disabled,
  type = "button",
  children,
  ...rest
}: ButtonProps) {
  return (
    <button
      type={type}
      disabled={disabled === true || busy}
      aria-busy={busy || undefined}
      className={cx(
        "ui-tap inline-flex shrink-0 items-center justify-center gap-1.5 rounded-control font-medium transition active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-50",
        VARIANT[variant],
        SIZE[size],
        className,
      )}
      {...rest}
    >
      {children}
    </button>
  );
}
