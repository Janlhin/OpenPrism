#requires -Version 7.4
<#
  脚本入口基线检查：禁止 .cmd / .bat，禁止在入口文件里用 cmd 语法或 Windows PowerShell 5.1。

  三条判定：
    1. 仓库里不得存在 .cmd / .bat（含历史遗留与包装器）。
    2. package.json 的 scripts、CI 工作流、.husky 薄壳里不得绕开 PowerShell 直调 cmd，
       也不得把 cmd 或 Windows PowerShell 5.1 配成 CI 的执行 shell。
    3. 所有 .ps1 必须带 #requires -Version 7.4，防止被 5.1 执行。

  本仓库的脚本基线约定：入口脚本一律用 Pwsh，不留 cmd 与 bat 包装器。
#>
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $false
$OutputEncoding = [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)

$root = Split-Path -Parent $PSScriptRoot
Push-Location $root
try {
  $failures = @()

  $forbidden = & git ls-files
  foreach ($f in $forbidden) {
    if ($f -match '\.(cmd|bat)$') { $failures += "禁止 cmd/bat 文件：$f" }
  }

  $pattern = 'cmd(\.exe)?\s+/c|powershell(\.exe)?\s+-(File|Command|NoLogo)|shell:\s*(cmd|powershell)'
  $hits = & git grep -n -E -- $pattern -- '.github' 'package.json' 'scripts' '.husky' 2>$null
  $grepExit = $LASTEXITCODE
  if ($grepExit -eq 0) {
    foreach ($h in $hits) { $failures += "禁止的脚本基线用法：$h" }
  }
  elseif ($grepExit -gt 1) {
    $failures += "git grep 执行失败（exit $grepExit），脚本基线检查未完成"
  }

  $psFiles = & git ls-files '*.ps1'
  foreach ($f in $psFiles) {
    $firstLines = Get-Content -LiteralPath $f -TotalCount 3 -Encoding UTF8
    if (-not ($firstLines -join "`n").Contains('#requires -Version 7.4')) {
      $failures += "缺少 #requires -Version 7.4：$f"
    }
  }

  if ($failures.Count -gt 0) {
    [Console]::Error.WriteLine(($failures -join "`n"))
    exit 1
  }
  Write-Host 'check:baseline 通过'
  exit 0
}
finally {
  Pop-Location
}
