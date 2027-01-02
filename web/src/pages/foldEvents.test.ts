// #323：foldEvents 线性折叠确定性测试（零 DOM、零真实计时断言）
import { describe, expect, it } from "vitest";
import { foldEvents } from "./Chat";
import type { SessionEventLoose } from "../api";

describe("foldEvents 线性折叠", () => {
  it("2000 条事件下切换分割线与工具回执一一对应", () => {
    const events: SessionEventLoose[] = [];
    const switches = Array.from({ length: 19 }, (_, i) => ({ ts: (i + 1) * 100, agentId: `a${i}` }));
    for (let i = 0; i < 1000; i++) {
      const ts = i * 2 + 1;
      events.push({ seq: i + 1, ts, type: "tool/call", id: `t${i}`, name: "rtc_status" });
      events.push({
        seq: i + 1001,
        ts: ts + 0.5,
        type: "tool/result",
        id: `t${i}`,
        content: [{ type: "text", text: "ok" }],
      });
    }
    const items = foldEvents(
      events,
      switches,
      (id) => `伙伴${id}`,
      () => undefined,
    );
    expect(items.filter((i) => i.kind === "switch")).toHaveLength(19);
    const receipts = items.filter((i) => i.kind === "receipt");
    expect(receipts).toHaveLength(1000);
    expect(receipts.every((i) => i.kind === "receipt" && i.ok && i.text === "ok")).toBe(true);
  });
});
