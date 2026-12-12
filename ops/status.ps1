# Gemini Pilot Hub - local service status.
# SPDX-License-Identifier: AGPL-3.0-only
$ErrorActionPreference = 'Continue'
$ProgressPreference = 'SilentlyContinue'
$AppDir = Split-Path -Parent $PSScriptRoot
$CoreDir = Join-Path $AppDir 'core'
$ConfigPath = Join-Path $CoreDir 'config.json'
$LogsDir = Join-Path $CoreDir 'logs'
$UrlFile = Join-Path $CoreDir 'current-public-url.txt'
$QuotaUrlFile = Join-Path $CoreDir 'current-quota-panel-url.txt'
$Port = 28790
$DaemonTask = 'GeminiPilotDaemon'
$WatchdogTask = 'GeminiPilotWatchdog'

Write-Host ''
Write-Host '=== 1. Local MCP service ===' -ForegroundColor Cyan
try {
  $h = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/health" -TimeoutSec 5
  Write-Host ('  OK  ' + $h.service + ' v' + $h.version) -ForegroundColor Green
  $flags = @()
  if ($h.PSObject.Properties['authMode']) { $flags += "auth=$($h.authMode)" }
  if ($h.PSObject.Properties['secretShield']) { $flags += "SecretShield=$($h.secretShield)" }
  if ($h.PSObject.Properties['sensitivePathGuard']) { $flags += "PathGuard=$($h.sensitivePathGuard)" }
  if ($flags.Count -gt 0) { Write-Host ('       ' + ($flags -join '  ')) -ForegroundColor DarkGray }
} catch {
  Write-Host "  FAIL  local service not responding (:$Port)" -ForegroundColor Red
}

Write-Host ''
Write-Host '=== 2. MCP endpoint ===' -ForegroundColor Cyan
$Url = ''
if (Test-Path $ConfigPath) {
  try {
    $cfg = Get-Content $ConfigPath -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($cfg.publicDomain -and $cfg.secretPath) { $Url = "https://$($cfg.publicDomain)$($cfg.secretPath)" }
  } catch {}
}
if (-not $Url -and (Test-Path $UrlFile)) { $Url = (Get-Content $UrlFile -Raw -Encoding UTF8).Trim() }
if ($Url) { Write-Host ('  ' + $Url) } else { Write-Host '  No public endpoint configured (local only).' -ForegroundColor DarkGray }

Write-Host ''
Write-Host '=== 2b. Cross-platform quota panel ===' -ForegroundColor Cyan
$QuotaUrl = ''
if (Test-Path $ConfigPath) {
  try {
    if ($cfg.authMode -eq 'oauth2') {
      if ($cfg.publicDomain) { $QuotaUrl = "https://$($cfg.publicDomain)/quota-panel" }
    } elseif ($cfg.publicDomain -and $cfg.secretPath) {
      $QuotaUrl = "https://$($cfg.publicDomain)$($cfg.secretPath)/quota"
    }
  } catch {}
}
if (-not $QuotaUrl -and (Test-Path $QuotaUrlFile)) { $QuotaUrl = (Get-Content $QuotaUrlFile -Raw -Encoding UTF8).Trim() }
if ($QuotaUrl) { Write-Host ('  ' + $QuotaUrl) } else { Write-Host '  No public quota panel endpoint configured (local only).' -ForegroundColor DarkGray }

Write-Host ''
Write-Host '=== 3. Today logs ===' -ForegroundColor Cyan
$Today = Get-Date -Format 'yyyy-MM-dd'
$DaemonLog = Join-Path $LogsDir "daemon-$Today.log"
$ErrLog = Join-Path $LogsDir "errors-$Today.log"
if (Test-Path $DaemonLog) {
  $n = (Get-Content $DaemonLog -Encoding UTF8 | Measure-Object -Line).Lines
  Write-Host "  daemon-$Today.log ($n lines)" -ForegroundColor Gray
} else { Write-Host '  No daemon log yet.' -ForegroundColor DarkGray }
if (Test-Path $ErrLog) {
  $n = @(Get-Content $ErrLog -Encoding UTF8).Count
  Write-Host "  errors-$Today.log ($n lines)" -ForegroundColor Yellow
} else { Write-Host '  No error log yet.' -ForegroundColor Green }
Write-Host ''
