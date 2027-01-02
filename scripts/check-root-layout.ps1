#requires -Version 7.4
<#
  根目录布局门禁：仓库根一级只允许出现内联清单里登记过的目录与文件。

  比对口径：用 git ls-files 取已跟踪文件的根一级条目，和下面的批准清单对名字。
  清单外出现新条目即判失败并逐条打印；全部命中则通过。

  已知坑：git 默认 quotepath 会把中文路径加引号并转义，直接 split 会切出
  `"mydocs` 这种脏条目，所以这里显式加 -c core.quotepath=false。
#>
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
# 与手工 $LASTEXITCODE 检查二选一：这里取「不自动转终止错误」+ 手工判码
$PSNativeCommandUseErrorActionPreference = $false
$OutputEncoding = [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)

$root = Split-Path -Parent $PSScriptRoot

$approved = @(
  # 目录
  '.agents', '.claude', '.github', '.husky', 'deploy', 'docs', 'gateway', 'mydocs',
  'prototype', 'scripts', 'src', 'src-tauri', 'test', 'tools', 'web',
  # 文件
  '.editorconfig', '.gitattributes', '.gitignore', '.nvmrc', '.npmrc',
  '.prettierignore', '.prettierrc.json', 'AGENTS.md', 'CHANGELOG.md',
  'CLAUDE.md', 'CONTEXT.md', 'DECISIONS.md', 'LICENSE', 'MANIFEST.md',
  'README.md', 'TASKS.md', 'commitlint.config.js', 'eslint.config.js',
  'package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml',
  'rust-toolchain.toml', 'stylelint.config.mjs', 'tsconfig.json', 'vitest.config.ts'
)

$tracked = & git -C $root -c core.quotepath=false ls-files
$rootEntries = $tracked | ForEach-Object { ($_ -split '/')[0] } | Sort-Object -Unique

$outside = @($rootEntries | Where-Object { $approved -notcontains $_ })

if ($outside.Count -gt 0) {
  [Console]::Error.WriteLine('根目录出现批准清单之外的条目：')
  foreach ($entry in $outside) {
    [Console]::Error.WriteLine("  $entry")
  }
  exit 1
}

Write-Host 'check:root 通过'
exit 0
