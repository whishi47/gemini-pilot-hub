# Gemini Pilot Hub - five-minute health watchdog.
# SPDX-License-Identifier: AGPL-3.0-only
$ErrorActionPreference = 'Continue'
$ProgressPreference = 'SilentlyContinue'
$AppDir = Split-Path -Parent $PSScriptRoot
$CoreDir = Join-Path $AppDir 'core'
$ConfigPath = Join-Path $CoreDir 'config.json'
$LogsDir = Join-Path $CoreDir 'logs'
$UrlFile = Join-Path $CoreDir 'current-public-url.txt'
$Port = 28790
$DaemonTask = 'GeminiPilotDaemon'
$WatchdogTask = 'GeminiPilotWatchdog'

$LogFile = Join-Path $CoreDir 'watchdog.log'
if (-not (Test-Path $LogsDir)) { New-Item -ItemType Directory -Path $LogsDir -Force | Out-Null }
function Log([string]$msg, [string]$level = 'INFO') {
  $stamp = Get-Date -Format 'yyyy-MM-dd HH:mm:ss'
  Add-Content -Path $LogFile -Value "[$stamp] $msg" -Encoding UTF8
  if ($level -in @('WARN', 'ERROR')) {
    $today = Get-Date -Format 'yyyy-MM-dd'
    Add-Content -Path (Join-Path $LogsDir "errors-$today.log") -Value "[$stamp] [$level] [watchdog] $msg" -Encoding UTF8
  }
}
$healthOk = $false
try {
  $h = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/health" -TimeoutSec 5
  if ($h.ok) { $healthOk = $true }
} catch {}
if ($healthOk) { Log 'OK - local health' ; exit 0 }
Log 'WARN - local /health check failed' 'WARN'
$procs = @(Get-CimInstance Win32_Process -Filter "name='node.exe'" -ErrorAction SilentlyContinue |
  Where-Object { $_.CommandLine -like '*mcp-server.mjs*' })
foreach ($p in $procs) {
  Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue
  Log "killed unhealthy mcp-server.mjs (PID $($p.ProcessId)); daemon will restart" 'WARN'
}
