#requires -Version 7.4
<#
  唯一验收入口。人工与 AI 都以本脚本的退出码判定「改完了」。

  顺序按「快 → 慢」排：最便宜的检查先跑，第一个非零退出码即终止。
  本仓库的门禁约定：任何改动都以本脚本的退出码为准，不另设第二套验收入口。

  用法：pwsh -NoLogo -NoProfile -File ./scripts/verify.ps1
#>
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
# 与手工 $LASTEXITCODE 检查二选一：这里取「不自动转终止错误」+ 手工判码，
# 否则非零退出会变成终止错误，下面的自定义错误信息永远打不出来。
$PSNativeCommandUseErrorActionPreference = $false
$OutputEncoding = [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)

$root = Split-Path -Parent $PSScriptRoot

$steps = @(
  @{ name = 'check:baseline'; args = @('exec', 'pwsh', '-NoLogo', '-NoProfile', '-File', 'scripts/check-script-baseline.ps1') },
  @{ name = 'check:root'; args = @('exec', 'pwsh', '-NoLogo', '-NoProfile', '-File', 'scripts/check-root-layout.ps1') },
  @{ name = 'check:governance'; args = @('exec', 'pwsh', '-NoLogo', '-NoProfile', '-File', 'scripts/check-governance.ps1') },
  @{ name = 'format:check'; args = @('exec', 'prettier', '--check', '**/*.{ts,tsx,json,yml,yaml,mjs}') },
  @{ name = 'lint'; args = @('exec', 'eslint', '.', '--max-warnings=0') },
  @{ name = 'stylelint'; args = @('exec', 'stylelint', 'web/src/**/*.{scss,css}') },
  @{ name = 'typecheck'; args = @('run', 'typecheck') },
  @{ name = 'typecheck:web'; args = @('run', 'typecheck:web') },
  @{ name = 'test'; args = @('run', 'test') },
  @{ name = 'build:web'; args = @('run', 'build:web') }
)

foreach ($step in $steps) {
  Write-Host "==> $($step.name)"
  & pnpm --dir $root @($step.args)
  if ($LASTEXITCODE -ne 0) {
    [Console]::Error.WriteLine("FAILED at $($step.name)（exit $LASTEXITCODE）")
    exit $LASTEXITCODE
  }
}

Write-Host 'verify: 全部通道通过'
exit 0
