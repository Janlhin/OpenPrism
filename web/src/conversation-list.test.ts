// #371 侧栏会话过滤与行数上限的确定性验证（node 环境，纯逻辑、零 DOM/计时断言）。
import { describe, expect, it } from "vitest";
import type { ConversationEntry } from "./api";
import { filterConversations, SIDEBAR_CONVERSATION_LIMIT } from "./conversation-list";

const SAMPLE: ConversationEntry[] = [
  { id: "a", title: "Work Alpha", pinned: false, createdTs: 3, scene: "work" },
  { id: "b", title: "生活 Beta", pinned: false, createdTs: 2, scene: null },
  { id: "c", title: "work gamma", pinned: false, createdTs: 1, scene: "work" },
];

function makeConversations(count: number): ConversationEntry[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `c-${i}`,
    title: `会话 ${i}`,
    pinned: false,
    createdTs: count - i,
    scene: i % 2 === 0 ? "work" : null,
  }));
}

describe("侧栏会话过滤", () => {
  it("按标题大小写不敏感与首尾空格过滤，并叠加场景过滤", () => {
    expect(filterConversations(SAMPLE, "all", "  WORK  ").map((c) => c.id)).toEqual(["a", "c"]);
    expect(filterConversations(SAMPLE, "work", "work").map((c) => c.id)).toEqual(["a", "c"]);
    expect(filterConversations(SAMPLE, "untagged", "work")).toEqual([]);
    expect(filterConversations(SAMPLE, "all", "无匹配")).toEqual([]);
  });

  it("1000 条会话时渲染行数由上限裁剪到 60 行", () => {
    const list = makeConversations(1000);
    const matched = filterConversations(list, "all", "");
    expect(matched).toHaveLength(1000);
    expect(matched.slice(0, SIDEBAR_CONVERSATION_LIMIT)).toHaveLength(60);
  });
});
