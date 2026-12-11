# Gemini Pilot Hub - register local scheduled tasks.
# SPDX-License-Identifier: AGPL-3.0-only
$ErrorActionPreference = 'Stop'
$AppDir = Split-Path -Parent $PSScriptRoot
$CoreDir = Join-Path $AppDir 'core'
$DaemonPath = Join-Path $CoreDir 'daemon.mjs'
$WatchdogPath = Join-Path $PSScriptRoot 'watchdog.ps1'
if (-not (Test-Path $DaemonPath)) { throw "Missing $DaemonPath" }
if (-not (Test-Path $WatchdogPath)) { throw "Missing $WatchdogPath" }

$action1 = New-ScheduledTaskAction -Execute 'node.exe' -Argument "`"$DaemonPath`"" -WorkingDirectory $AppDir
$trigger1 = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$principal1 = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType Interactive -RunLevel Limited
$settings1 = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Days 0)
Register-ScheduledTask -TaskName 'GeminiPilotDaemon' -Action $action1 -Trigger $trigger1 -Principal $principal1 -Settings $settings1 -Force | Out-Null

$action2 = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$WatchdogPath`"" -WorkingDirectory $AppDir
$trigger2 = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 5)
$settings2 = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Minutes 2) -StartWhenAvailable
Register-ScheduledTask -TaskName 'GeminiPilotWatchdog' -Action $action2 -Trigger $trigger2 -Principal $principal1 -Settings $settings2 -Force | Out-Null
Write-Host "Registered GeminiPilotDaemon and GeminiPilotWatchdog." -ForegroundColor Green
