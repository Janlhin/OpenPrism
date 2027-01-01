// #377 首屏会话初始化：确定性注入列表与创建请求，不依赖 DOM/网络。
import { describe, expect, it } from "vitest";
import { bootstrapConversations } from "./App";
import type { ConversationEntry } from "./api";

const entry = (id: string): ConversationEntry => ({
  id,
  title: `会话 ${id}`,
  pinned: false,
  createdTs: 1,
  scene: null,
});

describe("bootstrapConversations", () => {
  it("已有会话时复用列表且不触发创建", async () => {
    const list = [entry("a"), entry("b")];
    let creates = 0;
    const result = await bootstrapConversations(Promise.resolve(list), async () => {
      creates += 1;
      return entry("c");
    });
    expect(result).toEqual(list);
    expect(creates).toBe(0);
  });

  it("空列表只用新建返回的条目，GET /api/conversations 只发一次", async () => {
    const created = entry("new");
    let listReads = 0;
    let creates = 0;
    const listPromise = Promise.resolve().then(() => {
      listReads += 1;
      return [] as ConversationEntry[];
    });
    const result = await bootstrapConversations(listPromise, async () => {
      creates += 1;
      return created;
    });
    expect(result).toEqual([created]);
    expect(listReads).toBe(1);
    expect(creates).toBe(1);
  });

  it("列表预取失败时静默留空且不创建会话", async () => {
    let creates = 0;
    const result = await bootstrapConversations(Promise.resolve(undefined), async () => {
      creates += 1;
      return entry("new");
    });
    expect(result).toBeUndefined();
    expect(creates).toBe(0);
  });
});
