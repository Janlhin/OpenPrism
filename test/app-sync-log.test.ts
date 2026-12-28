// 设备日志追加：seq 从既有文件续排；文件只在末尾追加，旧行不改写、不重写文件；
// 删除/撤销落成 void 行指回原行，日志里不物理删行；坏行跳过计数外露。

import { describe, expect, it } from "vitest";
import { readFileSync, rmSync } from "node:fs";
import { appendFile, mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  ledgerFilePath,
  readLedgerEntries,
  readLedgerEntriesWithResult,
  SyncLedger,
  type SyncEntry,
} from "../src/app/sync-log";

const BASE_TS = 1_700_000_000_000;

describe("SyncLedger 只追加写入", () => {
  it("隔离结构损坏行，同一设备序号的不同内容不能静默覆盖", async () => {
    const root = await mkdtemp(join(tmpdir(), "op-corrupt-"));
    try {
      const file = ledgerFilePath(root, "phone");
      await appendFile(file, "null\n{}\n[]\n");
      const log = SyncLedger.open(root, "phone");
      expect(log.skipped).toBe(3);
      const entry = await log.append("p1", { title: "上午", scope: "day" }, BASE_TS);
      expect(entry.seq).toBe(0);
      await appendFile(file, JSON.stringify({ ...entry, plan_id: "p2" }) + "\n");
      expect(() => SyncLedger.open(root, "phone")).toThrow("序号冲突");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each(["", '\n{"dev":'])("末行未换行时本地写和重试都保留旧字节并另起新行 %j", async (tail) => {
    const root = await mkdtemp(join(tmpdir(), "op-tail-"));
    try {
      const file = ledgerFilePath(root, "phone");
      const first: SyncEntry = {
        dev: "phone",
        seq: 0,
        ts: BASE_TS,
        op: "append",
        plan_id: "p1",
        patch: { title: "上午", scope: "day" },
      };
      const prefix = JSON.stringify(first) + tail;
      await appendFile(file, prefix);
      const ledger = SyncLedger.open(root, "phone");
      const next = { ...first, seq: 1, plan_id: "p2" };
      await ledger.appendRawBatch([first, next]);
      expect(readFileSync(file, "utf8")).toBe(prefix + "\n" + JSON.stringify(next) + "\n");
      expect(ledger.readAll()).toEqual([first, next]);
      await appendFile(file, '{"dev":');
      const local = SyncLedger.open(root, "phone");
      const third = await local.append("p3", { title: "夜读", scope: "day" }, BASE_TS + 1);
      expect(third.seq).toBe(2);
      expect(local.readAll()).toEqual([first, next, third]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("整批重复只写一次，序号冲突或设备文件名冲突时不写半批", async () => {
    const root = await mkdtemp(join(tmpdir(), "op-sync-log-"));
    try {
      const ledger = SyncLedger.open(root, "phone");
      const first = await ledger.append("p1", { title: "晨跑", scope: "day" }, BASE_TS);
      const next = { ...first, seq: first.seq + 1, plan_id: "p2" };
      await ledger.appendRawBatch([first, first]);
      await expect(ledger.appendRawBatch([next, { ...first, plan_id: "p3" }])).rejects.toThrow("序号冲突");
      expect(ledger.readAll()).toEqual([first]);
      // 模拟大小写不敏感文件系统上两台设备的文件名相同。
      await appendFile(ledgerFilePath(root, "phone"), JSON.stringify({ ...next, dev: "Phone" }) + "\n");
      await expect(ledger.appendRaw(next)).rejects.toThrow("文件名冲突");
      expect(ledger.readAll()).toHaveLength(2);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("seq 从既有文件续排，追加新行不改变旧行、不重写文件", async () => {
    const root = await mkdtemp(join(tmpdir(), "op-sync-log-"));
    try {
      const ledger = SyncLedger.open(root, "desktop-a1b2");
      await ledger.append("p1", { title: "晨跑", scope: "day" }, BASE_TS + 1);
      await ledger.patchEntry("p1", { status: "done" }, BASE_TS + 2);

      const beforePath = ledgerFilePath(root, "desktop-a1b2");
      const beforeLines = readLedgerEntries(beforePath);
      const beforeBytes = readFileSync(beforePath, "utf8");

      const third = await ledger.append("p2", { title: "夜读", scope: "week" }, BASE_TS + 3);

      const afterLines = readLedgerEntries(beforePath);
      const afterBytes = readFileSync(beforePath, "utf8");

      expect(afterLines).toHaveLength(beforeLines.length + 1);
      expect(afterBytes.startsWith(beforeBytes)).toBe(true);
      expect(afterLines.slice(0, beforeLines.length)).toEqual(beforeLines);
      expect(third.seq).toBe(2);
      expect(third.dev).toBe("desktop-a1b2");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("void 行指回原行：日志保留全部行，不物理删除", async () => {
    const root = await mkdtemp(join(tmpdir(), "op-sync-log-"));
    try {
      const ledger = SyncLedger.open(root, "phone");
      const first = await ledger.append("p1", { title: "待办", scope: "day" }, BASE_TS + 1);
      const voided = await ledger.voidEntry("phone", first.seq, "p1", BASE_TS + 2, "记错了");

      const rows = ledger.readAll();
      expect(rows).toHaveLength(2);
      expect(voided.op).toBe("void");
      expect(voided.patch).toMatchObject({ target_dev: "phone", target_seq: first.seq, reason: "记错了" });
      expect(rows.some((row) => row.seq === first.seq && row.plan_id === "p1")).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("设备标识与计划标识为空时拒绝写入", async () => {
    const root = await mkdtemp(join(tmpdir(), "op-sync-log-"));
    try {
      expect(() => SyncLedger.open(root, "   ")).toThrow("设备标识不能为空");
      const ledger = SyncLedger.open(root, "vm");
      await expect(ledger.append("   ", { title: "x" }, BASE_TS + 1)).rejects.toThrow("计划标识不能为空");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("日志读取", () => {
  it("文件不存在按空日志处理；空行跳过，每行解析为日志行", async () => {
    const root = await mkdtemp(join(tmpdir(), "op-sync-log-"));
    try {
      const missing = ledgerFilePath(root, "ghost");
      expect(readLedgerEntries(missing)).toEqual([]);

      const ledger = SyncLedger.open(root, "desktop-a1b2");
      await ledger.append("p1", { title: "晨跑", scope: "day" }, BASE_TS + 1);
      const rows: SyncEntry[] = readLedgerEntries(ledgerFilePath(root, "desktop-a1b2"));
      expect(rows).toHaveLength(1);
      expect(rows[0]!.plan_id).toBe("p1");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("损坏 JSON 行被隔离跳过并计数，其余行照常解析；跳过计数在 open 与 readAllWithResult 外露", async () => {
    const root = await mkdtemp(join(tmpdir(), "op-sync-log-"));
    try {
      const file = ledgerFilePath(root, "desktop-a1b2");
      await mkdir(dirname(file), { recursive: true });
      await appendFile(
        file,
        [
          JSON.stringify({ dev: "desktop-a1b2", seq: 1, ts: 1, op: "append", plan_id: "p1", patch: { title: "一" } }),
          "{这不是合法JSON",
          JSON.stringify({ dev: "desktop-a1b2", seq: 2, ts: 2, op: "append", plan_id: "p2", patch: { title: "二" } }),
        ].join("\n") + "\n",
        "utf8",
      );

      const direct = readLedgerEntriesWithResult(file);
      expect(direct.skipped).toBe(1);
      expect(direct.entries).toHaveLength(2);
      expect(direct.entries.map((row) => row.plan_id)).toEqual(["p1", "p2"]);

      const ledger = SyncLedger.open(root, "desktop-a1b2");
      expect(ledger.skipped).toBe(1);
      const reread = ledger.readAllWithResult();
      expect(reread.skipped).toBe(1);
      expect(reread.entries).toHaveLength(2);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
