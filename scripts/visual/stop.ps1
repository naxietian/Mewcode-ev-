<#
.SYNOPSIS
  停止 M6-A 视觉验收的预览服务（按端口 / PID / 全部）。

.DESCRIPTION
  预览服务由 scripts/visual/preview.ps1 启动，进程信息记录在 .cache/visual/<port>.json。
  本脚本会：
    1) 读取状态文件并结束其中记录的 java 进程；
    2) 兜底扫描仍在监听目标端口、且命令行包含 mewcode.jar 的进程；
    3) 删除对应状态文件。
  只会结束命令行包含 mewcode 的进程，不会误杀其他 java / node 进程。

.PARAMETER Port
  预览端口（对应 .cache/visual/<port>.json）。

.PARAMETER ProcessId
  直接按 PID 结束（同时清理指向该 PID 的状态文件）。

.PARAMETER All
  不传任何参数时等价于 -All：停止所有已知的预览服务。

.EXAMPLE
  pwsh -NoProfile -File scripts/visual/stop.ps1 -Port 19077
  pwsh -NoProfile -File scripts/visual/stop.ps1 -ProcessId 12345
  pwsh -NoProfile -File scripts/visual/stop.ps1
#>
[CmdletBinding()]
param(
    [int]$Port = 0,
    [int]$ProcessId = 0,
    [switch]$All
)

$ErrorActionPreference = 'Stop'
$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$CacheDir = Join-Path $RepoRoot '.cache\visual'

function Stop-Tree {
    param([int]$TargetId, [string]$Reason)
    $p = Get-Process -Id $TargetId -ErrorAction SilentlyContinue
    if (-not $p) { return $false }
    # 安全校验：能拿到命令行时要求带 mewcode；拿不到命令行（部分环境 CIM 拒绝访问）时仅当进程名是 java 才继续
    try {
        $cim = Get-CimInstance Win32_Process -Filter "ProcessId = $TargetId" -ErrorAction SilentlyContinue
        if ($cim -and $cim.CommandLine) {
            if ($cim.CommandLine -notmatch 'mewcode') {
                Write-Host "[stop][warn] PID $TargetId ($($p.ProcessName)) 命令行不含 mewcode，跳过：$($cim.CommandLine)" -ForegroundColor Yellow
                return $false
            }
        } elseif ($p.ProcessName -notmatch '^java') {
            Write-Host "[stop][warn] PID $TargetId 不是 java 进程（$($p.ProcessName)），跳过" -ForegroundColor Yellow
            return $false
        }
    } catch {
        # CIM 不可用：退化为进程名校验
        if ($p.ProcessName -notmatch '^java') {
            Write-Host "[stop][warn] PID $TargetId 不是 java 进程（$($p.ProcessName)），跳过" -ForegroundColor Yellow
            return $false
        }
    }
    try {
        Stop-Process -Id $TargetId -Force -ErrorAction Stop
        Start-Sleep -Milliseconds 300
        Write-Host "[stop] 已结束 PID $TargetId ($($p.ProcessName))（$Reason）"
        return $true
    } catch {
        Write-Host "[stop][warn] 结束 PID $TargetId 失败：$($_.Exception.Message)" -ForegroundColor Yellow
        return $false
    }
}

function Stop-ByPort {
    param([int]$PortToStop)
    $statePath = Join-Path $CacheDir "$PortToStop.json"
    $killed = 0
    if (Test-Path -LiteralPath $statePath) {
        try {
            $state = Get-Content -LiteralPath $statePath -Raw -Encoding UTF8 | ConvertFrom-Json
            if ($state.pid) {
                if (Stop-Tree -TargetId ([int]$state.pid) -Reason "状态文件端口 $PortToStop") { $killed++ }
            }
        } catch {
            Write-Host "[stop][warn] 读取 $statePath 失败：$($_.Exception.Message)" -ForegroundColor Yellow
        }
        Remove-Item -LiteralPath $statePath -Force -ErrorAction SilentlyContinue
    }
    # 兜底：端口上仍在监听且命令行是 mewcode.jar 的进程
    try {
        $conns = @(Get-NetTCPConnection -LocalPort $PortToStop -State Listen -ErrorAction SilentlyContinue)
        foreach ($c in $conns) {
            $procId = [int]$c.OwningProcess
            if ($procId -le 0) { continue }
            $pInfo = Get-Process -Id $procId -ErrorAction SilentlyContinue
            $cmdLine = $null
            try {
                $cim = Get-CimInstance Win32_Process -Filter "ProcessId = $procId" -ErrorAction SilentlyContinue
                if ($cim) { $cmdLine = $cim.CommandLine }
            } catch { }
            if ($cmdLine -and ($cmdLine -match 'mewcode\.jar')) {
                if (Stop-Tree -TargetId $procId -Reason "监听端口 $PortToStop") { $killed++ }
            } elseif ($cmdLine) {
                Write-Host "[stop][warn] 端口 $PortToStop 被非预览进程 PID $procId 占用，未处理" -ForegroundColor Yellow
            } elseif ($pInfo -and ($pInfo.ProcessName -match '^java')) {
                # 拿不到命令行但确实是 java 在监听预览端口：按预览进程处理
                if (Stop-Tree -TargetId $procId -Reason "监听端口 $PortToStop（java）") { $killed++ }
            } else {
                Write-Host "[stop][warn] 端口 $PortToStop 被非预览进程 PID $procId 占用，未处理" -ForegroundColor Yellow
            }
        }
    } catch { }
    if ($killed -eq 0) { Write-Host "[stop] 端口 $PortToStop 上没有运行中的预览进程" }
    return $killed
}

if ($ProcessId -gt 0) {
    $ok = Stop-Tree -TargetId $ProcessId -Reason '指定 PID'
    if (-not $ok) { Write-Host "[stop] PID $ProcessId 不存在或未结束" }
    # 清理指向该 PID 的状态文件
    try {
        Get-ChildItem -LiteralPath $CacheDir -Filter '*.json' -ErrorAction SilentlyContinue |
            Where-Object { $_.Name -match '^\d+\.json$' } |
            ForEach-Object {
                try {
                    $s = Get-Content -LiteralPath $_.FullName -Raw -Encoding UTF8 | ConvertFrom-Json
                    if ([int]$s.pid -eq $ProcessId) { Remove-Item -LiteralPath $_.FullName -Force -ErrorAction SilentlyContinue }
                } catch { }
            }
    } catch { }
    exit 0
}

if ($Port -gt 0) {
    [void](Stop-ByPort -PortToStop $Port)
    exit 0
}

# -All（或未传参数）：先按状态文件逐个停，再兜底扫描所有带 --remote 的 mewcode.jar 进程
$states = @(Get-ChildItem -LiteralPath $CacheDir -Filter '*.json' -ErrorAction SilentlyContinue |
    Where-Object { $_.Name -match '^\d+\.json$' })
foreach ($f in $states) {
    [void](Stop-ByPort -PortToStop ([int]$f.BaseName))
}
# 兜底扫描仅依赖 CIM 命令行；部分环境 CIM 拒绝访问时跳过（状态文件已覆盖本脚本启动的服务）
$cimOk = $false
try {
    $probe = Get-CimInstance Win32_Process -Filter "ProcessId = $PID" -ErrorAction Stop
    if ($probe) { $cimOk = $true }
} catch { $cimOk = $false }
if ($cimOk) {
    try {
        $cims = @(Get-CimInstance Win32_Process -Filter "Name LIKE 'java%'" -ErrorAction SilentlyContinue |
            Where-Object { $_.CommandLine -match 'mewcode\.jar' -and $_.CommandLine -match '--remote' })
        foreach ($c in $cims) {
            [void](Stop-Tree -TargetId ([int]$c.ProcessId) -Reason '命令行匹配 mewcode.jar --remote')
        }
    } catch { }
}
Write-Host '[stop] 预览进程清理完成'
exit 0
