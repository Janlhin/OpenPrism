import { useEffect, useRef } from "react";

// 弹层/抽屉无障碍套件（2026-12-31 修复 #74 / #89 / #163）：
// 给纯 div 弹层补齐 role="dialog" + aria-modal，打开时聚焦容器或首个可聚焦元素、
// 关闭时还原触发元素焦点、Tab 循环限制在弹层内，并统一支持 Esc 关闭。
// 用法：容器 div 上 `{...useDialogA11y(open, onClose)}`，再补 aria-label 即可。

const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

export function useDialogA11y(open: boolean, onClose: () => void) {
  const ref = useRef<HTMLDivElement | null>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose; // 闭包常新，effect 只依赖 open

  useEffect(() => {
    if (!open) return;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const raf = requestAnimationFrame(() => {
      const container = ref.current;
      if (!container) return;
      const first = container.querySelector<HTMLElement>(FOCUSABLE);
      (first ?? container).focus();
    });
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        closeRef.current();
        return;
      }
      if (event.key !== "Tab") return;
      const container = ref.current;
      if (!container) return;
      const focusables = Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE));
      if (focusables.length === 0) return;
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      if (!first || !last) return;
      const outside = !container.contains(document.activeElement);
      if (event.shiftKey && (outside || document.activeElement === first)) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && (outside || document.activeElement === last)) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener("keydown", onKey, true);
    return () => {
      cancelAnimationFrame(raf);
      document.removeEventListener("keydown", onKey, true);
      previous?.focus();
    };
  }, [open]);

  return { ref, role: "dialog" as const, "aria-modal": true as const, tabIndex: -1 as const };
}
