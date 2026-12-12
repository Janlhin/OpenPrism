// issue #10 · 附件引用位：任务上留一个只存 id/name 的引用字段，不做上传、不存二进制。
// 纪律：文件本体将来放数据目录外；日志与导出里只出现引用，绝不把整块二进制塞进同步日志
// （改一次换一个 blob，仓库历史会爆）。

import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { DatabaseSync } from "node:sqlite";
import { Ledger, insertLedgerRecord, type LedgerAppend, type LedgerRecord, type PlanRecord } from "../src/app/ledger";
import { rebuildPlans } from "../src/app/plan-store";
import { listProjectionPlans, type ProjectionPlanView } from "../src/app/plan-read";
import { exportAdoc } from "../src/app/plan-export";
import { validateAttachments } from "../src/app/plans";
import { testDb } from "./helpers-db";

const NOW = Date.UTC(2026, 11, 9, 4, 0, 0);
const TODAY = "2026-12-09";
const UID = "u1";

type SeedItem = LedgerAppend & { ts: number };

function seedLedger(db: DatabaseSync, items: SeedItem[]): void {
  items.forEach((item, seq) => insertLedgerRecord(db, UID, { ...item, seq } as LedgerRecord));
}

function readDeps(db: DatabaseSync) {
  return { db, now: () => NOW, today: TODAY };
}

function seedBaseline(db: DatabaseSync): void {
  db.prepare("INSERT INTO users (uid, username, salt, pwd_hash, created_ts, timezone) VALUES (?, ?, ?, ?, ?, ?)").run(
    UID,
    "u1",
    "salt",
    "hash",
    NOW,
    "Asia/Shanghai",
  );
  seedLedger(db, [
    {
      kind: "plan",
      ts: NOW,
      source: "ui",
      planId: "p1",
      title: "签合同",
      scope: "deadline",
      due: "2026-12-20",
      status: "todo",
      dueDate: "2026-12-20",
      attachments: [
        { id: "att-1", name: "合同.pdf" },
        { id: "att-2", name: "现场照片.jpg" },
      ],
    },
    {
      kind: "plan",
      ts: NOW,
      source: "ui",
      planId: "p2",
      title: "回邮件",
      scope: "deadline",
      due: "2026-12-18",
      status: "todo",
      dueDate: "2026-12-18",
    },
  ]);
  rebuildPlans(db, UID);
}

function projectionById(db: DatabaseSync): Map<string, ProjectionPlanView> {
  return new Map(listProjectionPlans(readDeps(db), UID).map((p) => [p.planId, p] as const));
}

describe("附件引用落账本与投影", () => {
  it("带引用的计划读回 id/name；未带引用的计划该段省略", async () => {
    const db = testDb();
    seedBaseline(db);

    const byId = projectionById(db);
    expect(byId.get("p1")!.attachments).toEqual([
      { id: "att-1", name: "合同.pdf" },
      { id: "att-2", name: "现场照片.jpg" },
    ]);
    expect(byId.get("p2")!.attachments).toBeUndefined();

    // 账本事件字段原样带回（投影可由账本全量重建）
    const ledger = await Ledger.open(db, UID);
    const p1 = ledger.activeRecords().find((r) => r.kind === "plan" && (r as { planId: string }).planId === "p1")!;
    expect((p1 as PlanRecord).attachments).toEqual([
      { id: "att-1", name: "合同.pdf" },
      { id: "att-2", name: "现场照片.jpg" },
    ]);
  });

  it("全量重建后附件引用不丢", () => {
    const db = testDb();
    seedBaseline(db);
    rebuildPlans(db, UID);
    expect(projectionById(db).get("p1")!.attachments).toEqual([
      { id: "att-1", name: "合同.pdf" },
      { id: "att-2", name: "现场照片.jpg" },
    ]);
  });
});

describe("导出 adoc：只显示名字与数量", () => {
  it("头部写附件数与名字清单；不出现任何大块二进制/ base64 内容", async () => {
    const db = testDb();
    seedBaseline(db);
    const outDir = await mkdtemp(join(tmpdir(), "op-attach-adoc-"));
    try {
      exportAdoc({ db }, outDir);
      const files = await readdir(join(outDir, "todo"), { withFileTypes: true });
      const p1Name = files.find((f) => f.name.startsWith("p1"))!.name;
      const text = await readFile(join(outDir, "todo", p1Name), "utf8");

      expect(text).toContain(":attachments: 2");
      expect(text).toContain(":attachment-names: 合同.pdf, 现场照片.jpg");
      // 导出正文里不出现伪造的二进制块（连续 200+ 的 base64 字符）
      expect(text).not.match(/[A-Za-z0-9+/=]{200,}/);
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  });
});

describe("同步日志只存引用，不存二进制", () => {
  it("账本行序列化后每项仅 id/name；行体积随引用个数线性增长，不随附件内容膨胀", async () => {
    const db = testDb();
    seedBaseline(db);

    const ledger = await Ledger.open(db, UID);
    const p1 = ledger.activeRecords().find((r) => r.kind === "plan" && (r as { planId: string }).planId === "p1")!;
    const serialized = JSON.stringify(p1);
    const attachments = (p1 as PlanRecord).attachments ?? [];
    for (const ref of attachments) {
      expect(Object.keys(ref).sort()).toEqual(["id", "name"]);
    }
    // 行内不出现 base64 大块（即便将来误挂，也能在测试层截住）
    expect(serialized).not.match(/[A-Za-z0-9+/=]{200,}/);

    // 六个短引用的行仍很小（不随“文件本体”增长）
    const seq3 = {
      kind: "plan",
      ts: NOW,
      source: "ui",
      planId: "p3",
      title: "一堆附件",
      scope: "deadline",
      due: "2026-12-19",
      status: "todo",
      dueDate: "2026-12-19",
      attachments: [1, 2, 3, 4, 5, 6].map((n) => ({ id: `att-${n}`, name: `文件-${n}.bin` })),
    } as LedgerRecord;
    insertLedgerRecord(db, UID, { ...seq3, seq: 3 });
    const row = db.prepare("SELECT attachments_json FROM ledger_entries WHERE plan_id = ?").get("p3") as {
      attachments_json: string | null;
    };
    expect(row.attachments_json).not.toBeNull();
    expect(row.attachments_json!.length).toBeLessThan(1000);
  });
});

describe("附件引用校验", () => {
  it("非数组 / 缺 id / 缺 name / 多出键 / 超 6 个一律拒收；空数组清空", () => {
    expect(() => validateAttachments("not-an-array")).toThrow(/数组/);
    expect(() => validateAttachments([{ name: "合同.pdf" }])).toThrow(/id/);
    expect(() => validateAttachments([{ id: "att-1" }])).toThrow(/name/);
    expect(() => validateAttachments([{ id: "att-1", name: "合同.pdf", dataBase64: "AAAA" }])).toThrow(/id 与 name/);
    expect(() => validateAttachments(Array.from({ length: 7 }, (_, n) => ({ id: `att-${n}`, name: `a${n}` })))).toThrow(
      /最多/,
    );

    expect(validateAttachments(undefined)).toBeUndefined();
    expect(validateAttachments(null)).toBeUndefined();
    expect(validateAttachments([])).toEqual([]);
  });
});
