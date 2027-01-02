import { cx } from "./cx";

/** 骨架屏基元：加载时占位，防止布局跳动；aria-hidden 由外层装载入语义 */
export function Skeleton({ className }: { className?: string }) {
  return <span aria-hidden="true" className={cx("block animate-pulse rounded-control bg-surface2", className)} />;
}

/** 段落骨架：若干行 + 可选标题行 */
export function SkeletonLines({ lines = 3, className }: { lines?: number; className?: string }) {
  return (
    <div className={cx("space-y-2", className)} aria-hidden="true">
      {Array.from({ length: lines }, (_, i) => (
        <Skeleton key={i} className={cx("h-3.5 animate-pulse", i === lines - 1 ? "w-2/3" : "w-full")} />
      ))}
    </div>
  );
}
