// 流式增量按帧合并（#322）：SSE 每来一个 token 只落缓冲，一帧最多向外交付一次。
export type StreamDraft = { reasoning: string; text: string };

/** 调度器由调用方注入（浏览器 rAF / 测试的确定性帧替身） */
export function createStreamBatch(
  onFlush: (draft: StreamDraft | null) => void,
  schedule: (cb: () => void) => number,
  cancel: (handle: number) => void,
) {
  let draft: StreamDraft | null = null;
  let frame: number | null = null;
  const dropFrame = () => {
    if (frame === null) return;
    cancel(frame);
    frame = null;
  };
  return {
    append(field: "reasoning" | "text", delta: string) {
      const cur = draft ?? { reasoning: "", text: "" };
      draft = { ...cur, [field]: cur[field] + delta };
      if (frame !== null) return;
      frame = schedule(() => {
        frame = null;
        const next = draft;
        draft = null;
        onFlush(next);
      });
    },
    /** 回合结束：撤销未到帧的缓冲并清空流式区 */
    reset() {
      dropFrame();
      draft = null;
      onFlush(null);
    },
    /** 卸载/换会话：只撤销调度，不触发回调 */
    dispose() {
      dropFrame();
      draft = null;
    },
  };
}
