import { forwardRef, type InputHTMLAttributes, type SelectHTMLAttributes, type TextareaHTMLAttributes } from "react";
import { cx } from "./cx";

/** 输入控件共用外观：圆角 --radius-control、1px 边框、焦点靠全局 :focus-visible 焦点环 + 边框变 accent */
const FIELD =
  "w-full rounded-control border border-line bg-surface px-3 text-sm text-ink transition placeholder:text-ink3 focus:border-accent disabled:cursor-not-allowed disabled:opacity-60";

export const Input = forwardRef<HTMLInputElement, InputHTMLAttributes<HTMLInputElement> & { compact?: boolean }>(
  function Input({ className, compact = false, ...rest }, ref) {
    return <input ref={ref} className={cx(FIELD, "ui-tap", compact ? "py-1.5" : "py-2", className)} {...rest} />;
  },
);

export const Textarea = forwardRef<HTMLTextAreaElement, TextareaHTMLAttributes<HTMLTextAreaElement>>(function Textarea(
  { className, rows = 3, ...rest },
  ref,
) {
  return (
    <textarea
      ref={ref}
      rows={rows}
      className={cx(FIELD, "ui-tap resize-y py-2 leading-relaxed", className)}
      {...rest}
    />
  );
});

export const Select = forwardRef<HTMLSelectElement, SelectHTMLAttributes<HTMLSelectElement> & { compact?: boolean }>(
  function Select({ className, compact = false, children, ...rest }, ref) {
    return (
      <select ref={ref} className={cx(FIELD, "ui-tap", compact ? "py-1.5" : "py-2", className)} {...rest}>
        {children}
      </select>
    );
  },
);
