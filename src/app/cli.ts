// 任务模型 v2 · 第 5 片：命令行入口。
// 用法：openprism export adoc --out <目录>
// 库路径口径与 main.ts 一致：OP_DB 优先，否则取 OP_DATA（默认 ./data）下的 openprism.db；不另造一套打开逻辑。

import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { openDb } from "./db";
import { appPaths } from "./store";
import { exportAdoc } from "./plan-export";

interface CliArgs {
  out?: string;
}

/** 最小参数解析：支持 `--out <dir>` 与 `--out=<dir>` 两种写法。 */
function parseArgs(argv: string[]): CliArgs {
  const args: CliArgs = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--out") {
      args.out = argv[i + 1];
      i += 1;
    } else if (arg.startsWith("--out=")) {
      args.out = arg.slice("--out=".length);
    }
  }
  return args;
}

async function run(): Promise<number> {
  const argv = process.argv.slice(2);
  if (argv[0] !== "export" || argv[1] !== "adoc") {
    process.stderr.write("用法：openprism export adoc --out <目录>\n");
    return 1;
  }

  const { out } = parseArgs(argv.slice(2));
  if (!out) {
    process.stderr.write("错误：缺少 --out 参数（导出目录）\n");
    return 1;
  }
  const outDir = resolve(out);
  if (!existsSync(outDir)) {
    process.stderr.write(`错误：导出目录不存在：${outDir}\n`);
    return 1;
  }

  const dataRoot = resolve(process.env.OP_DATA ?? "./data");
  const dbFile = process.env.OP_DB ? resolve(process.env.OP_DB) : appPaths(dataRoot).dbFile;
  const db = openDb(dbFile);
  try {
    const result = exportAdoc({ db }, outDir);
    process.stdout.write(`导出完成：${result.files} 个文件 → ${outDir}\n`);
    return 0;
  } finally {
    db.close();
  }
}

run()
  .then((code) => process.exit(code))
  .catch((error: unknown) => {
    process.stderr.write(`导出失败：${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  });
