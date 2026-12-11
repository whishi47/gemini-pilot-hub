# Gemini Pilot Hub - stop local runtime processes.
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

$patterns = @('*daemon.mjs*', '*mcp-server.mjs*', '*widget.py*')
foreach ($p in (Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object {
  $cl = $_.CommandLine
  if (-not $cl) { $false } else { @($patterns | Where-Object { $cl -like $_ }).Count -gt 0 }
})) {
  Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue
  Write-Host "  stopped PID $($p.ProcessId)" -ForegroundColor Gray
}
$listeners = netstat -ano | Select-String ":$Port\s+.*LISTENING\s+(\d+)"
foreach ($m in $listeners) {
  $procId = [int]$m.Matches[0].Groups[1].Value
  if ($procId -gt 0) { Stop-Process -Id $procId -Force -ErrorAction SilentlyContinue }
}
$cfs = @(Get-Process cloudflared -ErrorAction SilentlyContinue)
foreach ($p in $cfs) { Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue }
Write-Host 'Stopped Gemini Pilot Hub local processes.' -ForegroundColor Green
