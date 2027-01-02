import type { CSSProperties, ReactNode } from "react";
import { cx } from "./cx";

/** 页面标题区：眉题（日期/一句话说明）+ 标题 + 右侧操作 */
export function PageHeader({
  eyebrow,
  title,
  description,
  actions,
  className,
}: {
  eyebrow?: ReactNode;
  title: string;
  description?: ReactNode;
  actions?: ReactNode;
  className?: string;
}) {
  return (
    <header className={cx("mb-5 flex flex-wrap items-end justify-between gap-3", className)}>
      <div className="min-w-0">
        {eyebrow !== undefined && <div className="text-xs text-ink2">{eyebrow}</div>}
        <h1 className="text-2xl font-semibold tracking-tight text-ink">{title}</h1>
        {description !== undefined && <p className="mt-1 text-sm text-ink2">{description}</p>}
      </div>
      {actions !== undefined && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
    </header>
  );
}

/** 桌面宽屏页面容器：统一最大宽度与内边距；窄屏仍是单列铺满 */
export function Page({
  wide = true,
  className,
  style,
  children,
}: {
  wide?: boolean;
  className?: string;
  style?: CSSProperties;
  children: ReactNode;
}) {
  return (
    <div
      style={style}
      className={cx("mx-auto w-full px-4 py-6 md:px-8 md:py-8", wide ? "max-w-7xl" : "max-w-3xl", className)}
    >
      {children}
    </div>
  );
}

/** 桌面栅格：主栏自适应 + 右侧栏 320px；lg 以下退回单列（DOM 顺序即窄屏顺序） */
export function PageGrid({
  className,
  children,
  withRail = true,
}: {
  className?: string;
  children: ReactNode;
  /** false = 无右侧栏，主栏铺满整行 */
  withRail?: boolean;
}) {
  return (
    <div
      className={cx(
        "grid grid-cols-1 gap-5 lg:items-start lg:gap-8",
        withRail ? "lg:grid-cols-[minmax(0,1fr)_320px]" : "lg:grid-cols-1",
        className,
      )}
    >
      {children}
    </div>
  );
}
