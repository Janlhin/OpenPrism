// 侧栏会话过滤与行数上限（#371）：纯逻辑，不依赖 DOM，供 web 确定性单测直接覆盖。
import type { ConversationEntry } from "./api";

/** 网关默认只取最近 200 条会话，侧栏最多渲染 60 行，避免逐字过滤/挂载整表 */
export const SIDEBAR_CONVERSATION_LIMIT = 60;

export function filterConversations(
  conversations: ConversationEntry[],
  sceneFilter: string,
  convQuery: string,
): ConversationEntry[] {
  const query = convQuery.trim().toLowerCase();
  return conversations.filter((conv) => {
    const byScene =
      sceneFilter === "all" ? true : sceneFilter === "untagged" ? !conv.scene : conv.scene === sceneFilter;
    return byScene && conv.title.toLowerCase().includes(query);
  });
}
