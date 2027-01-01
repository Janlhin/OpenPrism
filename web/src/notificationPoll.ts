// 未读通知轮询（#324）：页面隐藏时停掉定时器，恢复可见立即补一次并重启周期轮询
export function startUnreadPoll(poll: () => void, intervalMs: number): () => void {
  let timer: ReturnType<typeof setInterval> | undefined;
  const stop = () => {
    if (timer === undefined) return;
    clearInterval(timer);
    timer = undefined;
  };
  const sync = () => {
    if (document.visibilityState !== "visible") {
      stop();
      return;
    }
    if (timer !== undefined) return;
    poll();
    timer = setInterval(poll, intervalMs);
  };
  document.addEventListener("visibilitychange", sync);
  sync();
  return () => {
    stop();
    document.removeEventListener("visibilitychange", sync);
  };
}
