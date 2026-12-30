# 打包产物冒烟：用 win-unpacked 内置 JRE 起内置 jar，验 REST 端点（v1.4）。
# 改编自 .cache/pkg-smoke.ps1：去掉硬编码仓库根目录，日志/临时文件改到系统临时目录。
#
# 先决条件：先构建打包产物（cd desktop; npm run pack），默认检查 desktop/release/win-unpacked。
# 用法：
#   pwsh -NoProfile -File scripts/e2e/pkg-smoke.ps1 [-Pkg <win-unpacked 目录>] [-Port <端口>] [-KeepLogs]
# 退出码：0 全部通过；1 断言失败或前置条件缺失。
param(
  [string]$Pkg = '',
  [int]$Port = 0,
  [switch]$KeepLogs
)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
if (-not $Pkg) { $Pkg = Join-Path $root 'desktop\release\win-unpacked' }
if (-not (Test-Path -LiteralPath $Pkg)) {
  Write-Host "FAIL 缺少打包目录: $Pkg"
  Write-Host '提示：先执行 cd desktop; npm run pack（electron-builder --dir，产物在 desktop/release/win-unpacked）'
  exit 1
}
$pkg = (Resolve-Path -LiteralPath $Pkg).Path
$java = Join-Path $pkg 'resources\runtime\bin\java.exe'
$jar = Join-Path $pkg 'resources\mewcode.jar'
if ($Port -le 0) { $Port = 19300 + (Get-Random -Maximum 100) }
$tmp = Join-Path ([System.IO.Path]::GetTempPath()) "mewcode-pkg-smoke-$Port"
New-Item -ItemType Directory -Path $tmp -Force | Out-Null
$log = Join-Path $tmp 'backend.log'
$bodyFile = Join-Path $tmp 'body.json'
$reqFile = Join-Path $tmp 'rewind-req.json'
$fail = 0

if (-not (Test-Path -LiteralPath $java)) { Write-Host "FAIL 缺少内置 java: $java"; exit 1 }
if (-not (Test-Path -LiteralPath $jar)) { Write-Host "FAIL 缺少内置 jar: $jar"; exit 1 }

Write-Host "pkg=$pkg port=$Port tmp=$tmp"
$proc = Start-Process -FilePath $java -ArgumentList '-jar', $jar, "--remote=$Port" -WorkingDirectory $root -RedirectStandardOutput $log -RedirectStandardError "$log.err" -WindowStyle Hidden -PassThru
try {
  $token = $null
  $deadline = (Get-Date).AddSeconds(40)
  while (-not $token -and (Get-Date) -lt $deadline) {
    Start-Sleep -Milliseconds 500
    if ($proc.HasExited) { break }
    $line = Select-String -Path $log -Pattern 'Remote UI' -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($line) { $token = ([regex]::Match($line.Line, 'token=([0-9a-f]+)')).Groups[1].Value }
  }
  if (-not $token) {
    $tail = if (Test-Path -LiteralPath $log) { (Get-Content -LiteralPath $log -Tail 8 -ErrorAction SilentlyContinue) -join ' | ' } else { '(无日志)' }
    throw "打包版后端未启动/未拿到 token；日志尾部: $tail"
  }
  $h = ([string](& curl.exe -s -o NUL -w '%{http_code}' --max-time 10 "http://127.0.0.1:$Port/healthz")).Trim()
  if ($h -eq '200') { Write-Host 'PASS healthz=200' } else { Write-Host "FAIL healthz=$h"; $fail++ }

  $hdr = @('-s', '-H', "Authorization: Bearer $token")
  $sessions = (& curl.exe @hdr --max-time 10 "http://127.0.0.1:$Port/sessions") | ConvertFrom-Json
  if ($sessions -isnot [array]) { $sessions = @($sessions) }
  $sid = ($sessions | Where-Object { $_ }).sessionId | Select-Object -First 1
  if (-not $sid) { throw '打包版没有会话 id' }
  Write-Host "session=$sid"

  $c = ([string](& curl.exe @hdr -o $bodyFile -w '%{http_code}' --max-time 10 "http://127.0.0.1:$Port/sessions/$sid/checkpoints")).Trim()
  $cj = Get-Content -LiteralPath $bodyFile -Raw -Encoding UTF8 | ConvertFrom-Json
  if ($c -eq '200' -and $null -ne $cj.checkpoints) { Write-Host 'PASS checkpoints 200' } else { Write-Host "FAIL checkpoints=$c"; $fail++ }

  $u = ([string](& curl.exe @hdr -o $bodyFile -w '%{http_code}' --max-time 10 "http://127.0.0.1:$Port/sessions/$sid/usage")).Trim()
  if ($u -eq '200' -or $u -eq '404') { Write-Host "PASS usage $u" } else { Write-Host "FAIL usage=$u"; $fail++ }

  $s = ([string](& curl.exe @hdr -o $bodyFile -w '%{http_code}' --max-time 10 "http://127.0.0.1:$Port/search?q=mewcode")).Trim()
  $sj = Get-Content -LiteralPath $bodyFile -Raw -Encoding UTF8 | ConvertFrom-Json
  if ($s -eq '200' -and $null -ne $sj.results) { Write-Host 'PASS search 200' } else { Write-Host "FAIL search=$s"; $fail++ }

  [System.IO.File]::WriteAllText($reqFile, '{"id":999999,"mode":"code_and_conversation"}', (New-Object System.Text.UTF8Encoding($false)))
  $rw = ([string](& curl.exe @hdr -X POST -H 'Content-Type: application/json' --data-binary "@$reqFile" -o $bodyFile -w '%{http_code}' --max-time 10 "http://127.0.0.1:$Port/sessions/$sid/rewind")).Trim()
  $rj = Get-Content -LiteralPath $bodyFile -Raw -Encoding UTF8 | ConvertFrom-Json
  if ($rw -eq '410' -and $rj.error -eq 'snapshot_expired') { Write-Host 'PASS rewind 410 snapshot_expired' } else { Write-Host "FAIL rewind=$rw body=$($rj | ConvertTo-Json -Compress)"; $fail++ }

  if ($fail -eq 0) { Write-Host 'PACKAGED-SMOKE 5/5 PASS' } else { Write-Host "PACKAGED-SMOKE FAILED ($fail)" }
}
finally {
  if ($proc -and -not $proc.HasExited) { Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue }
  Start-Sleep -Milliseconds 300
  if (-not $KeepLogs) { Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue } else { Write-Host "保留日志/临时文件: $tmp" }
}
if ($fail -ne 0) { exit 1 }
