import { createContext, useCallback, useContext, useEffect, useState, type MouseEvent, type ReactNode } from "react";
import { useDialogA11y } from "./dialogA11y";
import { useI18n } from "./i18n";

// 图片查看层（2026-09-19）：对话气泡、待发附件、回复里的 markdown 图片都可以点开看大图。
// 用法：App 顶层包一层 LightboxHost；任意子组件用 useLightbox() 拿到打开函数。
// 交互：点背景 / 按 Esc / 点关闭都能收起；点图本身在「适应窗口」与「原尺寸」之间切换；可下载。

export interface LightboxImage {
  src: string;
  name?: string;
}

const LightboxContext = createContext<(image: LightboxImage) => void>(() => undefined);

/** 打开图片查看层（没有 LightboxHost 时不做事，组件可独立渲染） */
export function useLightbox(): (image: LightboxImage) => void {
  return useContext(LightboxContext);
}

/** 同源 / data: / blob: 可直接用 download 属性；跨源 URL 的 download 会被浏览器忽略并导航离开当前页 */
function canDownloadDirectly(src: string): boolean {
  if (src.startsWith("data:") || src.startsWith("blob:")) return true;
  try {
    return new URL(src, window.location.href).origin === window.location.origin;
  } catch {
    return false;
  }
}

export function LightboxHost({ children }: { children: ReactNode }) {
  const { t } = useI18n();
  const [image, setImage] = useState<LightboxImage | null>(null);
  const [actualSize, setActualSize] = useState(false);

  const open = useCallback((next: LightboxImage) => {
    setActualSize(false);
    setImage(next);
  }, []);
  const close = useCallback(() => setImage(null), []);
  // #76：跨源图片先 fetch 成 Blob 再触发下载；CORS 失败时只在新标签打开，不导航当前页
  const download = useCallback(
    async (event: MouseEvent<HTMLAnchorElement>) => {
      if (!image || canDownloadDirectly(image.src)) return;
      event.preventDefault();
      try {
        const response = await fetch(image.src, { mode: "cors" });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const url = URL.createObjectURL(await response.blob());
        const link = document.createElement("a");
        link.href = url;
        link.download = image.name ?? "image";
        link.click();
        window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
      } catch {
        window.open(image.src, "_blank", "noopener,noreferrer");
      }
    },
    [image],
  );
  // #74：补 dialog 语义与焦点管理；Esc 由 useDialogA11y 统一处理
  const a11y = useDialogA11y(image !== null, close);

  useEffect(() => {
    if (!image) return;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = previousOverflow;
    };
  }, [image]);

  return (
    <LightboxContext.Provider value={open}>
      {children}
      {image && (
        <div
          {...a11y}
          aria-label={image.name ? t("lightbox.viewNamed", { name: image.name }) : t("lightbox.viewLabel")}
          data-lightbox=""
          className="fixed inset-0 z-50 flex flex-col bg-black/75 backdrop-blur-sm"
          onClick={close}
        >
          <div
            className="flex items-center gap-2 px-4 pb-3 pt-[calc(0.75rem+env(safe-area-inset-top))] text-white"
            onClick={(event) => event.stopPropagation()}
          >
            <span className="min-w-0 flex-1 truncate text-sm text-white/80">{image.name ?? ""}</span>
            <button
              type="button"
              className="rounded-lg border border-white/30 px-3 py-1.5 text-xs text-white transition hover:bg-white/10"
              onClick={() => setActualSize((value) => !value)}
            >
              {actualSize ? t("lightbox.fit") : t("lightbox.actualSize")}
            </button>
            <a
              className="rounded-lg border border-white/30 px-3 py-1.5 text-xs text-white transition hover:bg-white/10"
              href={image.src}
              download={image.name ?? "image"}
              target="_blank"
              rel="noreferrer"
              onClick={(event) => void download(event)}
            >
              {t("lightbox.download")}
            </a>
            <button
              type="button"
              className="rounded-lg border border-white/30 px-3 py-1.5 text-xs text-white transition hover:bg-white/10"
              onClick={close}
            >
              {t("lightbox.close")}
            </button>
          </div>
          <div className="min-h-0 flex-1 overflow-auto px-4 pb-[calc(1rem+env(safe-area-inset-bottom))]">
            <div className="flex min-h-full items-center justify-center">
              <img
                src={image.src}
                alt={image.name ?? t("lightbox.image")}
                className={
                  actualSize
                    ? "max-w-none cursor-zoom-out rounded-lg"
                    : "max-h-[calc(100dvh-8rem)] max-w-full cursor-zoom-in rounded-lg object-contain"
                }
                onClick={(event) => {
                  event.stopPropagation();
                  setActualSize((value) => !value);
                }}
              />
            </div>
          </div>
        </div>
      )}
    </LightboxContext.Provider>
  );
}
