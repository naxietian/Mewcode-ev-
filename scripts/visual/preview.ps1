<#
.SYNOPSIS
  M6-A 视觉验收预览服务（PowerShell 薄封装，实际实现见 scripts/visual/preview.mjs）。

.DESCRIPTION
  一条命令完成：前端构建（npm run build）+ 后端 jar（gradlew.bat shadowJar）+
  种子会话（seed-sessions.mjs）+ 后台启动 `java -jar build\libs\mewcode.jar --remote=<Port> <config>`
  （WorkingDirectory=.cache\visual\workdir，通过 MEWCODE_CONFIG 指向仓库 .mewcode\config.yaml）+
  /healthz 与 /sessions 冒烟校验；打印 URL/URL_LIGHT/URL_DARK/PORT/PID/LOG/STATE 并写
  .cache\visual\<Port>.json。退出码 0 表示已就绪，java 进程保持后台运行。

  构建与启动命令通过 cmd 重定向到日志文件执行，退出码稳定；java 以独立进程后台运行。
  注意：在受限（workspace-write）沙箱里，PowerShell 再启动 pwsh.exe 可能被拒（named pipe denied），
  此时请直接运行 Node 版：`node scripts/visual/preview.mjs --port 19077 --fresh`（功能完全相同）。

.PARAMETER Port
  预览端口，默认 19077。服务只监听 127.0.0.1。

.PARAMETER SkipBuild
  跳过前端构建与 gradle，直接用现有 frontend/dist 与 build/libs/mewcode.jar；
  dist 或 jar 比源码旧、或 jar 内嵌的 web/index.html 与 dist 不一致时会给出明显警告。

.PARAMETER Fresh
  清空重建种子工作目录（.cache/visual/workdir）。

.PARAMETER Stop
  只停止该端口上的预览服务（等价于 stop.ps1 -Port <Port>），不启动。

.PARAMETER WaitSeconds
  等待 token + /healthz 的最长秒数，默认 75。

.PARAMETER Java
  运行 jar 的 Java 21+（java.exe 路径或 JDK 目录，如 D:\develop\jdk-21.0.13.1）。
  不传时由 preview.mjs 自动选择：MEWCODE_JAVA → JAVA_HOME（仅当 ≥21）→ 扫描已知 JDK 位置 → PATH。
  注意：本机 JAVA_HOME 可能指向 Java 17，此时会被跳过；jar 以 Java 21 编译，必须用 21+ 运行。

.EXAMPLE
  pwsh -NoProfile -File scripts/visual/preview.ps1 -Port 19077
  pwsh -NoProfile -File scripts/visual/preview.ps1 -Port 19077 -SkipBuild -Fresh
  pwsh -NoProfile -File scripts/visual/preview.ps1 -Port 19077 -SkipBuild -Java D:\develop\jdk-21.0.13.1
  pwsh -NoProfile -File scripts/visual/preview.ps1 -Port 19077 -Stop
  node scripts/visual/preview.mjs --port 19077 --fresh
#>
[CmdletBinding()]
param(
    [int]$Port = 19077,
    [switch]$SkipBuild,
    [switch]$Fresh,
    [switch]$Stop,
    [int]$WaitSeconds = 75,
    [string]$Java = ''
)

$ErrorActionPreference = 'Stop'
$mjs = Join-Path $PSScriptRoot 'preview.mjs'
if (-not (Test-Path -LiteralPath $mjs)) {
    Write-Host "[preview][error] 缺少 $mjs" -ForegroundColor Red
    exit 1
}
$nodeCmd = Get-Command node -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not $nodeCmd) {
    Write-Host '[preview][error] 找不到 node，请确认 PATH。' -ForegroundColor Red
    exit 1
}
$nodeArgs = @($mjs, '--port', "$Port", '--wait', "$WaitSeconds")
if ($SkipBuild) { $nodeArgs += '--skip-build' }
if ($Fresh) { $nodeArgs += '--fresh' }
if ($Stop) { $nodeArgs += '--stop' }
if ($Java) {
    $env:MEWCODE_JAVA = $Java
    $nodeArgs += @('--java', $Java)
}
& $nodeCmd.Source @nodeArgs
exit $LASTEXITCODE
