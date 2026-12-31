#requires -Version 7.4
<#
  提交前钩子业务：先跑 lint-staged 对暂存文件做修复与格式化，再跑类型检查。
  任一步非零即原样退出该码；.husky/pre-commit 薄壳只负责转发到这里。
#>
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $false
$OutputEncoding = [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)

# 自己推到仓库顶层，不依赖调用方当前目录：本脚本在 <root>/scripts/hooks 下，往上两级即根
$root = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
Push-Location $root
try {
  & pnpm exec lint-staged
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

  & pnpm run typecheck:web
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

  exit 0
}
finally {
  Pop-Location
}
