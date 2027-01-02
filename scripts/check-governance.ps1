#requires -Version 7.4
<#
  治理文件自检（2026-12-12 接进验收入口，取代孤立的 tools/check-governance.py）：
  只查治理层那几个人为维护的文件，不跑测试、类型检查或构建。

  三条判定：
    1. 治理文件齐全且非空：FORK 说明、变更记录、PR 模板、依赖升级配置、验收工作流。
    2. 验收工作流声明最小权限（permissions: contents: read），且只引用可信来源的 action：
       官方组织（actions/、github/）之外，只额外放行 pnpm/ 与 dtolnay/ —— 装包工具与 Rust
       工具链自己的官方安装器，属于工具链本体，不是随便一个第三方 action。
    3. 依赖升级配置仍覆盖 github-actions 生态。

  刻意不做的：不再像 Python 版那样禁止 dependabot 写 npm 等生态。
  那条规则与 TASKS.md 的 T-03（把 npm/pnpm 侧依赖升级纳入自动跟踪）正面冲突，
  留着等于自己跟自己打架；这里只要求 github-actions 必须还在。
#>
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $false
$OutputEncoding = [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)

$root = Split-Path -Parent $PSScriptRoot
$failures = @()

$required = @(
  'docs/FORK.md',
  'CHANGELOG.md',
  '.github/pull_request_template.md',
  '.github/dependabot.yml',
  '.github/workflows/verify.yml'
)
foreach ($rel in $required) {
  $p = Join-Path $root $rel
  if (-not (Test-Path -LiteralPath $p)) { $failures += "缺少治理文件：$rel"; continue }
  if ((Get-Item -LiteralPath $p).Length -eq 0) { $failures += "治理文件为空：$rel" }
}

$dep = Join-Path $root '.github/dependabot.yml'
if (Test-Path -LiteralPath $dep) {
  if (-not (Select-String -LiteralPath $dep -Pattern 'package-ecosystem:\s*"github-actions"' -Quiet)) {
    $failures += 'dependabot.yml 未包含 github-actions 生态'
  }
}

$wf = Join-Path $root '.github/workflows/verify.yml'
if (Test-Path -LiteralPath $wf) {
  $text = Get-Content -LiteralPath $wf -Raw -Encoding UTF8
  if (-not $text.Contains('contents: read')) {
    $failures += 'verify.yml 未声明 permissions: contents: read'
  }
  $trustedOwners = @('actions/', 'github/', 'pnpm/', 'dtolnay/')
  foreach ($line in $text -split "`n") {
    $trimmed = $line.Trim()
    if (-not $trimmed.StartsWith('uses:')) { continue }
    $ref = $trimmed.Substring(5).Trim()
    $action = ($ref -split '@')[0]
    if (-not ($trustedOwners | Where-Object { $action.StartsWith($_) })) {
      $failures += "verify.yml 引用了可信清单之外的 action：$ref"
    }
  }
}

if ($failures.Count -gt 0) {
  [Console]::Error.WriteLine('治理自检失败：')
  foreach ($failure in $failures) { [Console]::Error.WriteLine("  - $failure") }
  exit 1
}

Write-Host 'check:governance 通过'
exit 0