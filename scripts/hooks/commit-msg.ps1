#requires -Version 7.4
<#
  提交信息钩子业务：把提交信息文件交给 commitlint 校验。
  .husky/commit-msg 薄壳把信息文件路径透传成 $MsgFile。
#>
param([string]$MsgFile)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $false
$OutputEncoding = [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)

# 自己推到仓库顶层，不依赖调用方当前目录：本脚本在 <root>/scripts/hooks 下，往上两级即根
$root = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
Push-Location $root
try {
  & pnpm exec commitlint --edit $MsgFile
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

  exit 0
}
finally {
  Pop-Location
}
