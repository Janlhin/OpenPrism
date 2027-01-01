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
  @{ name = 'test:web'; args = @('run', 'test:web') },
  @{ name = 'typecheck:web'; args = @('run', 'typecheck:web') },
  @{ name = 'build:web'; args = @('run', 'build:web') }
)

foreach ($step in $steps) {
  Write-Host "==> $($step.name)"
  # 先展开为独立数组变量再做 PowerShell splatting，避免 @($step.args) 被 pnpm.cmd 合并成单个参数。
  $stepArgs = $step.args
  & pnpm -C $root @stepArgs
  if ($LASTEXITCODE -ne 0) {
    [Console]::Error.WriteLine("FAILED at $($step.name)（exit $LASTEXITCODE）")
    exit $LASTEXITCODE
  }
}

# Python 网关门禁：gateway/ 存在时校验语法并运行单元测试；不存在则跳过。
Push-Location $root
try {
  if (Test-Path -LiteralPath 'gateway') {
    Write-Host '==> python:gateway:compileall'
    & python -m compileall -q gateway
    if ($LASTEXITCODE -ne 0) {
      [Console]::Error.WriteLine("FAILED at python:gateway:compileall（exit $LASTEXITCODE）")
      exit $LASTEXITCODE
    }

    if (Test-Path -LiteralPath 'gateway/tests') {
      Write-Host '==> python:gateway:unittest'
      & python -m unittest discover -s gateway/tests -v
      if ($LASTEXITCODE -ne 0) {
        [Console]::Error.WriteLine("FAILED at python:gateway:unittest（exit $LASTEXITCODE）")
        exit $LASTEXITCODE
      }
    }
    else {
      Write-Host '==> python:gateway:unittest（跳过：gateway/tests 不存在）'
    }
  }
  else {
    Write-Host '==> python:gateway（跳过：gateway/ 不存在）'
  }
}
finally {
  Pop-Location
}

# 桌面壳 Rust 门禁：Rust 1.95.0 由根目录 rust-toolchain.toml 固定；四项全阻断（#383）。
$cargoManifest = Join-Path $root 'src-tauri/Cargo.toml'
$rustSteps = @(
  @{ name = 'desktop:fmt'; args = @('fmt', '--manifest-path', $cargoManifest, '--check') },
  @{ name = 'desktop:clippy'; args = @('clippy', '--manifest-path', $cargoManifest, '--', '-D', 'warnings') },
  @{ name = 'desktop:test'; args = @('test', '--manifest-path', $cargoManifest) },
  @{ name = 'desktop:cargo-check'; args = @('check', '--manifest-path', $cargoManifest) }
)

foreach ($step in $rustSteps) {
  Write-Host "==> $($step.name)"
  $stepArgs = $step.args
  & cargo @stepArgs
  if ($LASTEXITCODE -ne 0) {
    [Console]::Error.WriteLine("FAILED at $($step.name)（exit $LASTEXITCODE）")
    exit $LASTEXITCODE
  }
}

Write-Host 'verify: 全部通道通过'
exit 0
