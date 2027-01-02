import { cx } from "./cx";
import { CloseIcon } from "../../icons";

export type ToastTone = "info" | "success" | "error";

export interface ToastItem {
  id: number;
  message: string;
  tone: ToastTone;
}

const DOT: Record<ToastTone, string> = {
  info: "bg-accent",
  success: "bg-accent",
  error: "bg-danger",
};

/** 全局轻提示浮层：桌面右下、窄屏底部居中；错误用 role=alert 立刻播报 */
export function ToastViewport({ toasts, onDismiss }: { toasts: ToastItem[]; onDismiss: (id: number) => void }) {
  if (toasts.length === 0) return null;
  return (
    <div className="pointer-events-none fixed inset-x-4 bottom-4 z-[60] flex flex-col items-center gap-2 md:inset-x-auto md:bottom-6 md:right-6 md:items-end">
      {toasts.map((item) => (
        <div
          key={item.id}
          role={item.tone === "error" ? "alert" : "status"}
          className="pointer-events-auto flex max-w-sm items-start gap-2.5 rounded-card border border-line bg-surface px-3.5 py-2.5 text-sm text-ink shadow-pop"
        >
          <span className={cx("mt-1.5 h-2 w-2 shrink-0 rounded-full", DOT[item.tone])} aria-hidden="true" />
          <span className="min-w-0 flex-1 whitespace-pre-wrap break-words">{item.message}</span>
          <button
            type="button"
            aria-label="关闭提示"
            onClick={() => onDismiss(item.id)}
            className="ui-tap -m-1 shrink-0 rounded-md p-1 text-ink3 transition hover:bg-surface2 hover:text-ink"
          >
            <CloseIcon className="h-3.5 w-3.5" />
          </button>
        </div>
      ))}
    </div>
  );
}
