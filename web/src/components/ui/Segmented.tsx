import { cx } from "./cx";

export interface SegmentedOption<T extends string> {
  value: T;
  label: string;
}

/** 分段控件（周期 / 范围 / 视图切换）：一组互斥选项，等宽铺满容器 */
export function Segmented<T extends string>({
  value,
  options,
  onChange,
  ariaLabel,
  size = "md",
  className,
}: {
  value: T;
  options: ReadonlyArray<SegmentedOption<T>>;
  onChange: (next: T) => void;
  ariaLabel: string;
  size?: "sm" | "md";
  className?: string;
}) {
  return (
    <div role="tablist" aria-label={ariaLabel} className={cx("flex w-full rounded-control bg-surface2 p-1", className)}>
      {options.map((opt) => {
        const active = opt.value === value;
        return (
          <button
            key={opt.value}
            type="button"
            role="tab"
            aria-selected={active}
            onClick={() => onChange(opt.value)}
            className={cx(
              "ui-tap flex-1 rounded-md font-medium transition",
              size === "sm" ? "min-h-7 px-2 py-1 text-xs" : "min-h-8 px-2.5 py-1.5 text-sm",
              active ? "bg-surface text-ink shadow-sm" : "text-ink3 hover:text-ink",
            )}
          >
            {opt.label}
          </button>
        );
      })}
    </div>
  );
}
