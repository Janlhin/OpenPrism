import type { ReactNode } from "react";
import { useDialogA11y } from "../../dialogA11y";
import { CloseIcon } from "../../icons";
import { cx } from "./cx";
import { IconButton } from "./IconButton";

const SIZE = {
  sm: "max-w-sm",
  md: "max-w-md",
  lg: "max-w-xl",
};

/** 弹窗：焦点圈定、Esc 关闭、关闭后还原触发焦点统一走 useDialogA11y */
export function Modal({
  open,
  onClose,
  title,
  children,
  footer,
  size = "md",
  className,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  children: ReactNode;
  footer?: ReactNode;
  size?: keyof typeof SIZE;
  className?: string;
}) {
  const a11y = useDialogA11y(open, onClose);
  if (!open) return null;
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
      <div
        {...a11y}
        aria-label={title}
        className={cx("w-full rounded-card border border-line bg-surface shadow-pop", SIZE[size], className)}
      >
        <div className="flex items-center justify-between gap-3 border-b border-line px-5 py-3.5">
          <h2 className="text-base font-semibold text-ink">{title}</h2>
          <IconButton label="关闭" size="sm" onClick={onClose}>
            <CloseIcon className="h-4 w-4" />
          </IconButton>
        </div>
        <div className="px-5 py-4 text-sm leading-relaxed text-ink2">{children}</div>
        {footer !== undefined && (
          <div className="flex justify-end gap-2 border-t border-line px-5 py-3.5">{footer}</div>
        )}
      </div>
    </div>
  );
}
