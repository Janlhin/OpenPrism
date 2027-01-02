import type { ButtonHTMLAttributes } from "react";
import { cx } from "./cx";

export type IconButtonVariant = "ghost" | "secondary" | "danger";
export type IconButtonSize = "sm" | "md";

const VARIANT: Record<IconButtonVariant, string> = {
  ghost: "text-ink2 hover:bg-surface2 hover:text-ink",
  secondary: "border border-line bg-surface text-ink2 hover:bg-surface2 hover:text-ink",
  danger: "text-ink3 hover:bg-danger2 hover:text-danger",
};

const SIZE: Record<IconButtonSize, string> = {
  sm: "h-7 w-7",
  md: "h-9 w-9",
};

export interface IconButtonProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, "aria-label"> {
  /** 必填：纯图标按钮的可访问名（屏幕阅读器与 tooltip 共用） */
  label: string;
  variant?: IconButtonVariant;
  size?: IconButtonSize;
}

export function IconButton({
  label,
  variant = "ghost",
  size = "md",
  className,
  type = "button",
  children,
  ...rest
}: IconButtonProps) {
  return (
    <button
      type={type}
      aria-label={label}
      title={label}
      className={cx(
        "ui-tap inline-flex shrink-0 items-center justify-center rounded-control transition disabled:cursor-not-allowed disabled:opacity-50",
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
