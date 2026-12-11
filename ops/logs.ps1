# Gemini Pilot Hub - log viewer.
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

$Today = Get-Date -Format 'yyyy-MM-dd'
$DaemonLog = Join-Path $LogsDir "daemon-$Today.log"
$ErrLog = Join-Path $LogsDir "errors-$Today.log"
Write-Host "=== daemon-$Today.log (last 25) ===" -ForegroundColor Cyan
if (Test-Path $DaemonLog) { Get-Content $DaemonLog -Encoding UTF8 -Tail 25 } else { Write-Host '  none' -ForegroundColor DarkGray }
Write-Host "=== errors-$Today.log (last 30) ===" -ForegroundColor Yellow
if (Test-Path $ErrLog) { Get-Content $ErrLog -Encoding UTF8 -Tail 30 } else { Write-Host '  none' -ForegroundColor Green }
