# Gemini Pilot Hub - safe restart.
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

& (Join-Path $PSScriptRoot 'stop.ps1')
Start-Sleep -Seconds 2
$daemonPath = Join-Path $CoreDir 'daemon.mjs'
$task = Get-ScheduledTask -TaskName $DaemonTask -ErrorAction SilentlyContinue
if ($task) {
  Start-ScheduledTask -TaskName $DaemonTask
  Write-Host "Started scheduled task $DaemonTask" -ForegroundColor Cyan
} else {
  Start-Process -FilePath 'node.exe' -ArgumentList "`"$daemonPath`" --local" -WorkingDirectory $AppDir -WindowStyle Hidden
  Write-Host 'Started daemon in background.' -ForegroundColor Cyan
}
for ($i = 1; $i -le 15; $i++) {
  Start-Sleep -Seconds 2
  try {
    $h = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/health" -TimeoutSec 2
    if ($h.ok) {
      Write-Host "  OK  local service ready (v$($h.version))" -ForegroundColor Green
      break
    }
  } catch {}
}
