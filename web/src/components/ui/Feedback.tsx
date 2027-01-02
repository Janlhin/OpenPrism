import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ConfirmDialog } from "./ConfirmDialog";
import { PromptDialog, type PromptRequest } from "./PromptDialog";
import { ToastViewport, type ToastItem, type ToastTone } from "./Toast";

export interface ConfirmRequest {
  title?: string;
  message: string;
  confirmLabel?: string;
  cancelLabel?: string;
  danger?: boolean;
}

export interface FeedbackApi {
  /** 轻提示：自动消失（信息 4.5s / 错误 6.5s），也可手动关闭 */
  toast: (message: string, tone?: ToastTone) => void;
  /** 确认框：resolve(true) = 用户确认，resolve(false) = 取消 / Esc / 点遮罩 */
  confirm: (input: ConfirmRequest | string) => Promise<boolean>;
  /** 单行输入弹窗：resolve(文本) 或 resolve(null)（用户取消） */
  prompt: (input: PromptRequest) => Promise<string | null>;
}

type Pending =
  | { kind: "confirm"; options: ConfirmRequest; resolve: (ok: boolean) => void }
  | { kind: "prompt"; options: PromptRequest; resolve: (value: string | null) => void };

const FeedbackContext = createContext<FeedbackApi | null>(null);

/** 反馈原语宿主：Toast + ConfirmDialog + PromptDialog 全局各一份，页面只用 useFeedback() */
export function FeedbackProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const [pending, setPending] = useState<Pending | null>(null);
  const seq = useRef(0);
  const timers = useRef(new Set<number>());

  useEffect(() => {
    const live = timers.current;
    return () => {
      for (const id of live) window.clearTimeout(id);
      live.clear();
    };
  }, []);

  const dismiss = useCallback((id: number) => {
    setToasts((list) => list.filter((t) => t.id !== id));
  }, []);

  const toast = useCallback(
    (message: string, tone: ToastTone = "info") => {
      seq.current += 1;
      const id = seq.current;
      setToasts((list) => [...list.slice(-2), { id, message, tone }]);
      const timer = window.setTimeout(
        () => {
          timers.current.delete(timer);
          dismiss(id);
        },
        tone === "error" ? 6500 : 4500,
      );
      timers.current.add(timer);
    },
    [dismiss],
  );

  const confirm = useCallback((input: ConfirmRequest | string): Promise<boolean> => {
    const options = typeof input === "string" ? { message: input } : input;
    return new Promise<boolean>((resolve) => setPending({ kind: "confirm", options, resolve }));
  }, []);

  const prompt = useCallback((options: PromptRequest): Promise<string | null> => {
    return new Promise<string | null>((resolve) => setPending({ kind: "prompt", options, resolve }));
  }, []);

  const api = useMemo<FeedbackApi>(() => ({ toast, confirm, prompt }), [toast, confirm, prompt]);

  const cancel = () => {
    if (pending === null) return;
    if (pending.kind === "confirm") pending.resolve(false);
    else pending.resolve(null);
    setPending(null);
  };
  const confirmPending = () => {
    if (pending?.kind !== "confirm") return;
    pending.resolve(true);
    setPending(null);
  };
  const submitPrompt = (value: string) => {
    if (pending?.kind !== "prompt") return;
    pending.resolve(value);
    setPending(null);
  };

  const confirmOptions = pending?.kind === "confirm" ? pending.options : null;
  const promptOptions = pending?.kind === "prompt" ? pending.options : null;

  return (
    <FeedbackContext.Provider value={api}>
      {children}
      <ToastViewport toasts={toasts} onDismiss={dismiss} />
      <ConfirmDialog
        open={confirmOptions !== null}
        title={confirmOptions?.title ?? (confirmOptions?.danger === true ? "确认操作" : "请确认")}
        message={confirmOptions?.message ?? ""}
        confirmLabel={confirmOptions?.confirmLabel}
        cancelLabel={confirmOptions?.cancelLabel}
        danger={confirmOptions?.danger === true}
        onConfirm={confirmPending}
        onCancel={cancel}
      />
      {promptOptions !== null && (
        <PromptDialog key={seq.current} open options={promptOptions} onConfirm={submitPrompt} onCancel={cancel} />
      )}
    </FeedbackContext.Provider>
  );
}

export function useFeedback(): FeedbackApi {
  const ctx = useContext(FeedbackContext);
  if (ctx === null) throw new Error("useFeedback 必须在 FeedbackProvider 内使用");
  return ctx;
}
