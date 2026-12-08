// 事件流唯一写入入口（D5）：rtc_events 只追加，不允许 UPDATE / DELETE。
// 其它任何模块要写事件都必须走 appendEvent，不许自己拼 INSERT；源码守护测试在 test/app-rtc-events.test.ts。

import type { DatabaseSync } from "node:sqlite";

export interface EventDeps {
  db: DatabaseSync;
  now(): number;
}

export interface EventInput {
  uid: string;
  routineId?: string | null;
  windowId?: string | null;
  action: string;
  payload?: unknown;
}

/** 追加一条事件；payload 序列化为 JSON 文本，缺省记 NULL */
export function appendEvent(deps: EventDeps, input: EventInput): void {
  deps.db
    .prepare(`INSERT INTO rtc_events (uid, routine_id, window_id, action, payload_json, ts) VALUES (?, ?, ?, ?, ?, ?)`)
    .run(
      input.uid,
      input.routineId ?? null,
      input.windowId ?? null,
      input.action,
      input.payload === undefined || input.payload === null ? null : JSON.stringify(input.payload),
      deps.now(),
    );
}
