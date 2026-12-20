// 任务模型 v2 · 第 5 片（设计 §10 / 验收 A7）：adoc 导出纯函数 + IO 薄层 + CLI 冒烟。
// 本片不碰 db.ts/ledger.ts/plan-store.ts/plan-project.ts；plans 投影表由第 1 片落库，
// 这里若 DDL 里还没有，测试自建同构最小表（列名与冻结清单一致），不算改产品 schema。

import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { DatabaseSync } from "node:sqlite";
import { openDb } from "../src/app/db";
import { testDb } from "./helpers-db";
import { runPnpmCli } from "./helpers-pnpm";
import { exportAdoc } from "../src/app/plan-export";
import { adocFileName, type PlanStatus } from "../src/app/plan-adoc";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

// ── 夹具：plans 最小同构表 + 样例行（日期全用 2027，避开当前年份串） ──────────────

interface SeedFields {
  planId: string;
  title: string;
  status: PlanStatus;
  details?: string | null;
  dropped?: number;
  dropReason?: string | null;
  waitDate?: string | null;
  waitTime?: string | null;
  scheduledDate?: string | null;
  scheduledTime?: string | null;
  dueDate?: string | null;
  dueTime?: string | null;
  startDate?: string | null;
  startTime?: string | null;
  tz?: string;
  priority?: string | null;
  sortKey?: string | null;
  parentId?: string | null;
}

function seedPlans(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS plans (
      plan_id TEXT PRIMARY KEY,
      uid TEXT NOT NULL,
      title TEXT NOT NULL,
      details TEXT,
      status TEXT NOT NULL,
      dropped INTEGER NOT NULL DEFAULT 0,
      drop_reason TEXT,
      start_date TEXT, start_time TEXT,
      scheduled_date TEXT, scheduled_time TEXT,
      wait_date TEXT, wait_time TEXT,
      due_date TEXT, due_time TEXT,
      tz TEXT,
      priority TEXT,
      sort_key TEXT,
      habit_times INTEGER,
      parent_id TEXT,
      ledger_seq INTEGER,
      created_ts INTEGER,
      updated_ts INTEGER
    );
    CREATE TABLE IF NOT EXISTS plan_deps (
      before_id TEXT NOT NULL,
      after_id TEXT NOT NULL,
      mode TEXT NOT NULL CHECK (mode IN ('hard','soft')),
      created_ts INTEGER NOT NULL,
      PRIMARY KEY (before_id, after_id)
    );
  `);
  const insert = db.prepare(
    `INSERT INTO plans (plan_id, uid, title, details, status, dropped, drop_reason,
        start_date, start_time, scheduled_date, scheduled_time, wait_date, wait_time,
        due_date, due_time, tz, priority, sort_key, habit_times, parent_id, ledger_seq, created_ts, updated_ts)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const rows: SeedFields[] = [
    {
      planId: "p-t-a",
      title: "交周报",
      status: "todo",
      scheduledDate: "2027-01-05",
      dueDate: "2027-01-10",
      dueTime: "18:00",
      priority: "high",
      sortKey: "a1",
      details: "三段总结加上数据图表。",
    },
    {
      planId: "p-t-b",
      title: "整理健身计划",
      status: "todo",
      scheduledDate: "2027-01-05",
      dueDate: "2027-01-20",
      priority: "low",
      sortKey: "a2",
    },
    {
      planId: "p-x-a",
      title: "放弃掉的旧计划",
      status: "todo",
      dropped: 1,
      dropReason: "不做了",
      dueDate: "2027-01-02",
    },
    {
      planId: "p-t-c",
      title: "买牛奶",
      status: "todo",
      dueDate: "2027-01-03",
      priority: "critical",
      sortKey: "b1",
    },
    {
      planId: "p-t-d",
      title: "回邮件",
      status: "todo",
      dueDate: "2027-01-03",
      priority: "medium",
      sortKey: "b2",
    },
    { planId: "p-i-a", title: "写设计文档", status: "in_progress", dueDate: "2027-01-08" },
    { planId: "p-s-a", title: "  Hello, World! 你好 ", status: "testing" },
    {
      planId: "p-s-long",
      title: "abcdefghijklmnopqrstuvwxyz-abcdefghijklmnopqrstuvwxyz-1234567890",
      status: "testing",
    },
    { planId: "p-s-empty", title: "！？！？", status: "testing" },
    { planId: "p-dep-a", title: "跟着周报走", status: "testing" },
    { planId: "p-d-a", title: "去年的复盘", status: "done", dueDate: "2027-01-01" },
  ];
  for (const f of rows) {
    insert.run(
      f.planId,
      "u1",
      f.title,
      f.details ?? null,
      f.status,
      f.dropped ?? 0,
      f.dropReason ?? null,
      f.startDate ?? null,
      f.startTime ?? null,
      f.scheduledDate ?? null,
      f.scheduledTime ?? null,
      f.waitDate ?? null,
      f.waitTime ?? null,
      f.dueDate ?? null,
      f.dueTime ?? null,
      f.tz ?? "Asia/Shanghai",
      f.priority ?? null,
      f.sortKey ?? null,
      null,
      f.parentId ?? null,
      1,
      0,
      0,
    );
  }
  const depInsert = db.prepare("INSERT INTO plan_deps (before_id, after_id, mode, created_ts) VALUES (?, ?, ?, 0)");
  depInsert.run("p-t-a", "p-dep-a", "hard"); // hard → 写进 depends-on
  depInsert.run("p-t-c", "p-dep-a", "soft"); // soft → 不写进 depends-on
}

/** 递归收集目录下全部文件：相对路径（正斜杠）→ 字节。 */
async function walk(dir: string, base: string = dir): Promise<Map<string, Buffer>> {
  const out = new Map<string, Buffer>();
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    const rel = relative(base, full).split(sep).join("/");
    if (entry.isDirectory()) {
      for (const [k, v] of await walk(full, base)) out.set(k, v);
    } else {
      out.set(rel, await readFile(full));
    }
  }
  return out;
}

let outA: string;
let outB: string;

beforeAll(async () => {
  outA = await mkdtemp(join(tmpdir(), "op-plan-export-a-"));
  outB = await mkdtemp(join(tmpdir(), "op-plan-export-b-"));
  const db = testDb();
  seedPlans(db);
  exportAdoc({ db }, outA);
  exportAdoc({ db }, outB);
  db.close();
});

afterAll(async () => {
  await rm(outA, { recursive: true, force: true });
  await rm(outB, { recursive: true, force: true });
});

describe("A7-1 幂等：同库两次导出逐字节相等", () => {
  it("文件集合一致，且每个文件 Buffer 全等（不只比长度）", async () => {
    const filesA = await walk(outA);
    const filesB = await walk(outB);
    expect([...filesA.keys()].sort()).toEqual([...filesB.keys()].sort());
    for (const [rel, bytesA] of filesA) {
      const bytesB = filesB.get(rel)!;
      expect(bytesB.equals(bytesA), `${rel} 字节相等`).toBe(true);
    }
  });
});

describe("A7-2 无时间戳：产物里不出现导出时间", () => {
  it("不匹配 exported-at / 导出时间 / generated at，也不含当前年份串", async () => {
    const files = await walk(outA);
    for (const [rel, bytes] of files) {
      const text = bytes.toString("utf8");
      expect(text, rel).not.toMatch(/exported[-_ ]?at|导出时间|generated at/i);
      expect(text, rel).not.toContain("2026");
    }
  });
});

describe("A7-3 结构与排序", () => {
  it("四个状态目录都在；index 计数正确；todo 内按 scheduled→due→priority→sortKey 排序", async () => {
    for (const dir of ["todo", "in_progress", "testing", "done"]) {
      const entries = await readdir(join(outA, dir), { withFileTypes: true });
      expect(entries.length).toBeGreaterThanOrEqual(0); // 空目录也必须建出来
    }
    const index = (await readFile(join(outA, "index.adoc"), "utf8")).toString();
    expect(index).toContain("== todo（5）");
    expect(index).toContain("== in_progress（1）");
    expect(index).toContain("== testing（4）");
    expect(index).toContain("== done（1）");

    const todoLinks = [...index.matchAll(/^- link:(todo\/[^[]+)\[/gm)].map((m) => m![1]);
    // 排序：t-a → t-b → x-a → t-c → t-d（scheduled→due→priority→sortKey，空值排后）
    expect(todoLinks).toEqual([
      "todo/p-t-a.adoc",
      "todo/p-t-b.adoc",
      "todo/p-x-a.adoc",
      "todo/p-t-c.adoc",
      "todo/p-t-d.adoc",
    ]);
  });
});

describe("A7-4 文件名 slug", () => {
  it("非 a-z0-9 替换为 `-`、折叠连续 `-`、截 40 字符；空 slug 省略", async () => {
    const testingFiles = (await readdir(join(outA, "testing"))).filter((f) => f.endsWith(".adoc"));
    expect(testingFiles).toContain("p-s-a-hello-world.adoc");
    expect(testingFiles).toContain("p-s-empty.adoc");

    const longTitle = "abcdefghijklmnopqrstuvwxyz-abcdefghijklmnopqrstuvwxyz-1234567890";
    const expectedSlug = longTitle
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40);
    expect(testingFiles).toContain(`p-s-long-${expectedSlug}.adoc`);
    expect(expectedSlug.length).toBe(40);

    // 纯函数直测：大写转小写、非法字符替换、首尾 `-` 去除
    const plan = { planId: "x1", title: "  A B!C ", status: "todo" as PlanStatus, tz: "Asia/Shanghai" };
    expect(adocFileName(plan)).toBe("x1-a-b-c.adoc");
  });
});

describe("A7-5 时间格式：带 IANA 时区，不出现浮动时间", () => {
  it("有时间写 T HH:mm[tz]，只有日期写 日期[tz]；所有日期都带时区括号", async () => {
    const files = await walk(outA);
    const taName = [...files.keys()].find((k) => k.startsWith("todo/p-t-a"))!;
    const taText = files.get(taName)!.toString("utf8");
    expect(taText).toContain(":due: 2027-01-10T18:00[Asia/Shanghai]");
    expect(taText).toContain(":scheduled: 2027-01-05[Asia/Shanghai]");

    const tcName = [...files.keys()].find((k) => k.startsWith("todo/p-t-c"))!;
    const tcText = files.get(tcName)!.toString("utf8");
    expect(tcText).toContain(":due: 2027-01-03[Asia/Shanghai]");

    for (const [rel, bytes] of files) {
      const text = bytes.toString("utf8");
      // 带时刻的时间后面必须紧跟 [tz]，不许裸奔
      expect(text, rel).not.toMatch(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?!\[)/);
      // 日期后面必须跟 [tz] 或 T（带时刻的形态），不许裸奔
      expect(text, rel).not.toMatch(/\d{4}-\d{2}-\d{2}(?!\[)(?!T)/);
    }
  });
});

describe("A7-6 CLI 冒烟", () => {
  let cliDbDir: string;
  let cliOut: string;

  beforeAll(async () => {
    cliDbDir = await mkdtemp(join(tmpdir(), "op-cli-db-"));
    cliOut = await mkdtemp(join(tmpdir(), "op-cli-out-"));
    const db = openDb(join(cliDbDir, "openprism.db"));
    seedPlans(db);
    db.close();
  });

  afterAll(async () => {
    await rm(cliDbDir, { recursive: true, force: true });
    await rm(cliOut, { recursive: true, force: true });
  });

  const runCli = (args: string[]) =>
    runPnpmCli(["exec", "tsx", "src/app/cli.ts", ...args], {
      cwd: REPO_ROOT,
      env: { ...process.env, OP_DB: join(cliDbDir, "openprism.db") },
    });

  it("`export adoc --out <dir>` 退出码 0，文件数与库内计划数 + index 一致", () => {
    const res = runCli(["export", "adoc", "--out", cliOut]);
    expect(res.status, res.stderr ?? res.stdout).toBe(0);
    expect(res.stdout).toContain("导出完成：12 个文件");
  });

  it("缺 --out 参数：非零退出码 + 中文报错", () => {
    const res = runCli(["export", "adoc"]);
    expect(res.status).not.toBe(0);
    expect(res.stderr).toContain("--out");
  });
});
