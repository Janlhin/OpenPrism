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

    # 可选静态检查：本机按 gateway/requirements-dev.txt 安装 ruff/mypy 后执行并阻断；
    # 未安装只打 WARN（不阻断），保持网关零必需第三方依赖。
    Push-Location (Join-Path $root 'gateway')
    try {
      $pyTools = @(
        @{ name = 'ruff'; args = @('check', '.') },
        @{ name = 'mypy'; args = @('.') }
      )
      foreach ($tool in $pyTools) {
        # 用 importlib/shutil 探测，避免未安装时把 stderr 噪声打进验收日志。
        $probeCode = "import importlib.util, shutil, sys; name = '$($tool.name)'; sys.exit(0 if shutil.which(name) or importlib.util.find_spec(name) else 1)"
        & python -c $probeCode
        if ($LASTEXITCODE -ne 0) {
          Write-Host "WARN at python:gateway:$($tool.name)（未安装，跳过；启用请装 gateway/requirements-dev.txt，非阻断）"
          continue
        }
        Write-Host "==> python:gateway:$($tool.name)"
        $toolArgs = $tool.args
        & python -m $tool.name @toolArgs
        if ($LASTEXITCODE -ne 0) {
          [Console]::Error.WriteLine("FAILED at python:gateway:$($tool.name)（exit $LASTEXITCODE）")
          exit $LASTEXITCODE
        }
      }
    }
    finally {
      Pop-Location
    }
  }
  else {
    Write-Host '==> python:gateway（跳过：gateway/ 不存在）'
  }
}
finally {
  Pop-Location
}

# 桌面壳为非阻断门禁：需要 Rust 1.95+ 与 MSVC / WebView2 工具链。
Write-Host '==> desktop:cargo-check'
& cargo check --manifest-path (Join-Path $root 'src-tauri/Cargo.toml')
if ($LASTEXITCODE -ne 0) {
  [Console]::Error.WriteLine("WARN at desktop:cargo-check（需 Rust 1.95+ 与 MSVC/WebView2 工具链；exit $LASTEXITCODE，非阻断）")
}

Write-Host 'verify: 全部通道通过'
exit 0
