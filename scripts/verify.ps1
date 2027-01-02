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

# Python 网关与桌面壳门禁：CI 的 verify.yml 已单独跑这两段，这里跳过以免重复（#380）。
if ($env:GITHUB_ACTIONS -eq 'true') {
  Write-Host '==> python:gateway / desktop:cargo-check（CI 由独立步骤执行，避免重复）'
}
else {
  # 语法检查在内存中编译，不落盘 __pycache__。
  Push-Location $root
  try {
    if (Test-Path -LiteralPath 'gateway') {
      Write-Host '==> python:gateway:syntax'
      & python -B -c "import pathlib; [compile(p.read_text(encoding='utf-8'), str(p), 'exec') for p in sorted(pathlib.Path('gateway').rglob('*.py'))]"
      if ($LASTEXITCODE -ne 0) {
        [Console]::Error.WriteLine("FAILED at python:gateway:syntax（exit $LASTEXITCODE）")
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
        Write-Host 'FAILED at python:gateway:unittest（gateway/tests 不存在）'
        exit 1
      }
    }
    else {
      Write-Host 'FAILED at python:gateway（gateway/ 不存在）'
      exit 1
    }
  }
  finally {
    Pop-Location
  }

  # 桌面壳为非阻断门禁：需要 Rust 1.95+ 与 MSVC / WebView2 工具链。
  Write-Host '==> desktop:cargo-check'
  if (Get-Command cargo -ErrorAction SilentlyContinue) {
    & cargo check --manifest-path (Join-Path $root 'src-tauri/Cargo.toml')
    if ($LASTEXITCODE -ne 0) {
      [Console]::Error.WriteLine("WARN at desktop:cargo-check（exit $LASTEXITCODE，非阻断）")
    }
  }
  else {
    [Console]::Error.WriteLine('WARN at desktop:cargo-check（未安装 cargo，非阻断）')
  }
}

Write-Host 'verify: 全部通道通过'
exit 0
