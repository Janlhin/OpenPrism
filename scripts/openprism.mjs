#!/usr/bin/env node
/* global process */
// openprism CLI 薄壳：转发到 tsx 直跑仓库内 src/app/cli.ts，退出码透传。
// tsx 已是既有 devDependency，本壳不新增依赖；Windows 下由 node 直接拉起，不经过 cmd。

import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const cliEntry = resolve(here, "..", "src", "app", "cli.ts");

const result = spawnSync(process.execPath, ["--import", "tsx", cliEntry, ...process.argv.slice(2)], {
  stdio: "inherit",
  windowsHide: true,
});

process.exit(result.status ?? 1);
