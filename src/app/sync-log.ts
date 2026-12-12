// 设备日志（只追加 JSONL）：每台设备只写自己那份文件，别的设备对这份文件只读。
// 行内字段：dev 设备标识 / seq 本设备内单调递增序号 / ts 事件时间（epoch 毫秒）/
// op 操作类型 / plan_id 关联条目 / patch 变更内容。
// 删除与撤销不抹行：用 void 行指回原行（target_dev + target_seq），历史永远可审计。
// 本文件只负责写与读；多份日志的归并在纯函数模块完成。

import { readFileSync } from "node:fs";
import { appendFile, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { PlanRecord } from "./ledger";

/** 操作类型：append 新建 / patch 改字段 / void 作废 */
export type SyncOp = "append" | "patch" | "void";

/** 计划补丁：append 放新建条目字段，patch 只放变更字段；未出现的字段保持原样 */
export type SyncPlanPatch = Partial<Omit<PlanRecord, "seq" | "ts" | "source" | "kind" | "actor" | "planId">>;

/** void 补丁：指回被作废的原行 */
export interface VoidPatch {
  target_dev: string;
  target_seq: number;
  reason?: string;
}

/** 日志行：op 决定 patch 形态（append/patch 是计划补丁，void 是作废引用） */
export interface SyncEntry {
  dev: string;
  seq: number;
  ts: number;
  op: SyncOp;
  plan_id: string;
  patch: SyncPlanPatch | VoidPatch;
}

/** 日志文件路径：<ledgerDir>/<dev>.jsonl */
export function ledgerFilePath(ledgerDir: string, dev: string): string {
  return join(ledgerDir, `${dev}.jsonl`);
}

/** 判断补丁是不是 void 引用（收窄类型用） */
export function isVoidPatch(patch: SyncEntry["patch"]): patch is VoidPatch {
  return typeof patch === "object" && patch !== null && "target_dev" in patch && "target_seq" in patch;
}

export interface LedgerParseResult {
  entries: SyncEntry[];
  /** 解析失败被隔离跳过的坏行数 */
  skipped: number;
}

/** 解析 JSONL 文本：空行跳过；坏行隔离跳过并计数，不抛错拖垮整份日志 */
export function parseLedgerLines(text: string): LedgerParseResult {
  const entries: SyncEntry[] = [];
  let skipped = 0;
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    try {
      entries.push(JSON.parse(line) as SyncEntry);
    } catch {
      skipped += 1;
    }
  }
  return { entries, skipped };
}

/** 读取一份日志：文件不存在按空日志处理；坏行被隔离跳过 */
export function readLedgerEntries(filePath: string): SyncEntry[] {
  return readLedgerEntriesWithResult(filePath).entries;
}

/** 读取一份日志并带回跳过计数：文件不存在按空日志处理 */
export function readLedgerEntriesWithResult(filePath: string): LedgerParseResult {
  let text: string;
  try {
    text = readFileSync(filePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { entries: [], skipped: 0 };
    throw error;
  }
  return parseLedgerLines(text);
}

function assertDevice(dev: string): void {
  if (dev.trim() === "") throw new Error("设备标识不能为空");
}

function assertPlanId(planId: string): void {
  if (planId.trim() === "") throw new Error("计划标识不能为空");
}

/**
 * 单台设备的只追加日志。打开时从既有文件续排 seq，崩溃重启不回退、不留空号。
 * 写入只在末尾追加，不改写、不重排、不截断已有行。
 */
export class SyncLedger {
  private nextSeq: number;
  /** 打开时读到的坏行数；readAllWithResult 每次重读另算 */
  readonly skipped: number;

  private constructor(
    private readonly filePath: string,
    public readonly dev: string,
    entries: SyncEntry[],
    skipped: number,
  ) {
    this.nextSeq = entries.reduce((max, entry) => Math.max(max, entry.seq + 1), 0);
    this.skipped = skipped;
  }

  /** 打开（或首次创建）本机设备日志；坏行计数外露，有坏行时留一行告警 */
  static open(ledgerDir: string, dev: string): SyncLedger {
    assertDevice(dev);
    const filePath = ledgerFilePath(ledgerDir, dev);
    const result = readLedgerEntriesWithResult(filePath);
    if (result.skipped > 0) {
      console.warn(`[device-sync] 设备日志 ${dev} 跳过 ${result.skipped} 行坏数据`);
    }
    return new SyncLedger(filePath, dev, result.entries, result.skipped);
  }

  /** 既有全部行（按文件内顺序） */
  readAll(): SyncEntry[] {
    return this.readAllWithResult().entries;
  }

  /** 重读既有全部行并带回坏行跳过计数 */
  readAllWithResult(): LedgerParseResult {
    return readLedgerEntriesWithResult(this.filePath);
  }

  private async appendEntry(op: SyncOp, planId: string, patch: SyncEntry["patch"], ts: number): Promise<SyncEntry> {
    assertPlanId(planId);
    const entry: SyncEntry = { dev: this.dev, seq: this.nextSeq, ts, op, plan_id: planId, patch };
    await mkdir(dirname(this.filePath), { recursive: true });
    await appendFile(this.filePath, `${JSON.stringify(entry)}\n`, "utf8");
    this.nextSeq += 1;
    return entry;
  }

  /** 追加一行远端设备带来的既有事件：原样落盘，seq 以行内为准续排，不改写旧行 */
  async appendRaw(entry: SyncEntry): Promise<SyncEntry> {
    if (entry.dev !== this.dev) throw new Error("日志行设备标识与文件名不一致");
    assertPlanId(entry.plan_id);
    if (!Number.isInteger(entry.seq) || entry.seq < 0) throw new Error("设备序号需为非负整数");
    await mkdir(dirname(this.filePath), { recursive: true });
    await appendFile(this.filePath, `${JSON.stringify(entry)}\n`, "utf8");
    this.nextSeq = Math.max(this.nextSeq, entry.seq + 1);
    return entry;
  }

  /** 新建一条：patch 放新建条目的字段 */
  async append(planId: string, patch: SyncPlanPatch, ts: number): Promise<SyncEntry> {
    return this.appendEntry("append", planId, patch, ts);
  }

  /** 改已有条目：patch 只放变更字段，不整行覆盖 */
  async patchEntry(planId: string, patch: SyncPlanPatch, ts: number): Promise<SyncEntry> {
    return this.appendEntry("patch", planId, patch, ts);
  }

  /** 撤销/删除：写一条 void 行指回原行，不物理删除。reason 可选备注。 */
  async voidEntry(
    targetDev: string,
    targetSeq: number,
    planId: string,
    ts: number,
    reason?: string,
  ): Promise<SyncEntry> {
    assertDevice(targetDev);
    if (!Number.isInteger(targetSeq) || targetSeq < 0) throw new Error("作废目标序号需为非负整数");
    const patch: VoidPatch = {
      target_dev: targetDev,
      target_seq: targetSeq,
      ...(reason !== undefined ? { reason } : {}),
    };
    return this.appendEntry("void", planId, patch, ts);
  }
}
