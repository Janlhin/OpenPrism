// 跑 `pnpm exec tsx src/app/cli.ts ...` 这类 CLI 用例时要先找到能真正启动的 pnpm 入口：
// - 本机（vite-plus 的 pnpm）是 pnpm.native.exe；
// - CI（pnpm/action-setup 用 npm 装）是 pnpm.cmd，Node 直接 spawn ".cmd" 会 EINVAL；
// - 裸 "pnpm" 在只有 .cmd 的机器上又解析不到（ENOENT，status 变 null）。
// 所以优先顺着 npm_execpath 拿真实入口：js 用当前 node 跑，二进制直接跑；都没有才退回 shell。

import { spawnSync, type SpawnSyncReturns } from "node:child_process";

export function runPnpmCli(
  args: string[],
  options: { cwd: string; env?: NodeJS.ProcessEnv },
): SpawnSyncReturns<string> {
  const opts = { ...options, stdio: "pipe" as const, encoding: "utf8" as const, windowsHide: true };
  const execPath = process.env.npm_execpath;
  if (execPath && /\.(c|m)?js$/i.test(execPath)) {
    return spawnSync(process.execPath, [execPath, ...args], opts);
  }
  if (execPath) {
    return spawnSync(execPath, args, opts);
  }
  return spawnSync("pnpm", args, { ...opts, shell: process.platform === "win32" });
}
