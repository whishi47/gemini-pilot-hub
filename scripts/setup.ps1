param(
  [string]$PublicDomain = "",
  [string]$TunnelName = "gemini-pilot",
  [ValidateSet("", "tailscale-funnel", "cloudflare-quick", "cloudflare-named", "none")]
  [string]$TunnelMode = "",
  [ValidateSet("legacy", "oauth2")]
  [string]$AuthMode = "legacy",
  [string[]]$AllowedRoots = @($env:USERPROFILE),
  [string]$AgyStandardModel = "",
  [string]$AgyHeavyModel = "",
  [string[]]$EnableAgents = @(),
  [string[]]$DisableAgents = @(),
  [switch]$ScanAgents,
  [switch]$AllowAllPaths,
  [switch]$RegisterTask,
  [switch]$NoDesktopShortcut
)

$ErrorActionPreference = "Stop"
$RepoRoot = Split-Path -Parent $PSScriptRoot
$AppDir = Join-Path $RepoRoot "core"
$ConfigPath = Join-Path $AppDir "config.json"
$Utf8NoBom = New-Object System.Text.UTF8Encoding($false)

# Known local CLI agents Gemini can dispatch work to (users choose which ones to enable)
$KnownAgents = [ordered]@{
  agy      = @{ Label = "Antigravity CLI";   Commands = @("$env:LOCALAPPDATA\agy\bin\agy.exe", "agy") }
  gemini   = @{ Label = "Gemini CLI";        Commands = @("gemini") }
  claude   = @{ Label = "Claude Code CLI";   Commands = @("claude") }
  codex    = @{ Label = "OpenAI Codex CLI";  Commands = @("codex", "$env:LOCALAPPDATA\OpenAI\Codex\bin\*\codex.exe") }
  cline    = @{ Label = "Cline CLI";         Commands = @("cline-cli", "cline") }
  opencode = @{ Label = "OpenCode CLI";      Commands = @("opencode") }
  aider    = @{ Label = "Aider CLI";         Commands = @("aider") }
  dsh      = @{ Label = "DSH Headless CLI";  Commands = @("dsh") }
}

function Find-AgentCommand($cmds) {
  foreach ($c in $cmds) {
    if ($c -match '\*') {
      $hit = Get-ChildItem -Path $c -ErrorAction SilentlyContinue | Sort-Object LastWriteTime -Descending | Select-Object -First 1
      if ($hit) { return $hit.FullName }
    } elseif ($c -match '[\\/]') {
      if (Test-Path $c) { return (Resolve-Path $c).Path }
    } else {
      $hit = Get-Command $c -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
      if ($hit) { return $hit.Source }
    }
  }
  return $null
}

function Invoke-AgentScan {
  $rows = @()
  foreach ($id in $KnownAgents.Keys) {
    $path = Find-AgentCommand $KnownAgents[$id].Commands
    $rows += [pscustomobject]@{ id = $id; label = $KnownAgents[$id].Label; installed = [bool]$path; path = $path }
  }
  return $rows
}

Write-Host "[1/5] Installing Node.js dependencies in $RepoRoot..."
if (-not $ScanAgents) {
  Push-Location $RepoRoot
  npm install --no-fund --no-audit
  Pop-Location
} else {
  Write-Host "  (skipped: -ScanAgents)"
}

Write-Host "[2/5] Ensuring core/config.json exists with strong random secretPath..."
if (-not (Test-Path $ConfigPath)) {
  $bytes16 = New-Object byte[] 16
  $bytes24 = New-Object byte[] 24
  [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes16)
  [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes24)
  $secretHex = ($bytes16 | ForEach-Object { $_.ToString("x2") }) -join ""
  $tokenHex = ($bytes24 | ForEach-Object { $_.ToString("x2") }) -join ""

  $cfg = [ordered]@{
    host = "127.0.0.1"
    port = 28790
    secretPath = "/mcp-$secretHex"
    bearerToken = $tokenHex
    requireBearerHeader = $false
    authMode = $AuthMode
    secretShield = $true
    sensitivePathGuard = $true
    readOnlyMode = $false
    disableShell = $false
    allowAllPaths = [bool]$AllowAllPaths
    allowedRoots = $AllowedRoots
    defaultWorkspaceDir = $AllowedRoots[0]
    tunnelMode = $TunnelMode
    publicDomain = $PublicDomain
    tunnelName = $TunnelName
    tunnelProtocol = "http2"
    agyPath = "$env:LOCALAPPDATA\agy\bin\agy.exe"
    agyStandardModel = $AgyStandardModel
    agyHeavyModel = $AgyHeavyModel
    geminiCliPath = "gemini.cmd"
    geminiCliAuthMode = "auto"
    geminiCliDefaultModel = ""
    geminiCliApiKey = ""
    agents = [ordered]@{}
    cuaDriverPath = "$env:LOCALAPPDATA\Programs\Cua\cua-driver\bin\cua-driver.exe"
    chromeDevtoolsScript = ""
    chromeDevtoolsBrowserUrl = "auto"
    chromeDevtoolsWsEndpoint = ""
    chromeDevtoolsAutoConnect = $false
    chromeDevtoolsChannel = ""
    chromeDevtoolsUserDataDir = ""
    chromeDevtoolsIsolated = $false
    pythonPath = ""
    safeCleanupScript = ""
    memoryFilePath = ""
    geminiApiKey = ""
    visionGeminiApiKey = ""
    disableUpdateCheck = $false
    maxOutputChars = 32000
  }
  $json = $cfg | ConvertTo-Json -Depth 4
  [System.IO.File]::WriteAllText($ConfigPath, $json, (New-Object System.Text.UTF8Encoding($false)))
  Write-Host "  Created $ConfigPath (UTF-8 without BOM)"
  Write-Host "  Your private secretPath: /mcp-$secretHex (KEEP SECRET!)"
} else {
  Write-Host "  Keeping existing $ConfigPath"
}

Write-Host "[2b] Scanning this PC for local CLI agents Gemini can dispatch work to..."
$scan = Invoke-AgentScan
$scan | Format-Table id, label, installed, path -AutoSize | Out-String | Write-Host
$scanFile = Join-Path $AppDir "agents-detected.json"
[System.IO.File]::WriteAllText($scanFile, ($scan | ConvertTo-Json -Depth 4), $Utf8NoBom)
Write-Host "  Scan result saved to $scanFile"

if ($EnableAgents.Count -gt 0 -or $DisableAgents.Count -gt 0) {
  $cfgObj = Get-Content $ConfigPath -Raw -Encoding UTF8 | ConvertFrom-Json
  if (-not $cfgObj.PSObject.Properties["agents"] -or $null -eq $cfgObj.agents) {
    $cfgObj | Add-Member -NotePropertyName agents -NotePropertyValue ([pscustomobject]@{}) -Force
  }
  $enableSet = @($EnableAgents | ForEach-Object { $_ -split ',' } | ForEach-Object { $_.Trim().ToLower() } | Where-Object { $_ })
  $disableSet = @($DisableAgents | ForEach-Object { $_ -split ',' } | ForEach-Object { $_.Trim().ToLower() } | Where-Object { $_ })
  foreach ($id in $KnownAgents.Keys) {
    $existing = $cfgObj.agents.PSObject.Properties[$id]
    if (-not $existing) {
      $cfgObj.agents | Add-Member -NotePropertyName $id -NotePropertyValue ([pscustomobject]@{ enabled = $false }) -Force
      $existing = $cfgObj.agents.PSObject.Properties[$id]
    }
    $entry = $existing.Value
    if (-not $entry.PSObject.Properties["enabled"]) { $entry | Add-Member -NotePropertyName enabled -NotePropertyValue $false -Force }
    if ($enableSet -contains $id) { $entry.enabled = $true }
    if ($disableSet -contains $id) { $entry.enabled = $false }
  }
  foreach ($custom in $enableSet) {
    if (-not $KnownAgents.Contains($custom)) { Write-Warning "  '$custom' is not a built-in agent. Add it manually under config.json -> agents with a 'command' and 'args' template." }
  }
  [System.IO.File]::WriteAllText($ConfigPath, ($cfgObj | ConvertTo-Json -Depth 10), $Utf8NoBom)
  $enabledNow = @($KnownAgents.Keys | Where-Object { $cfgObj.agents.$_.enabled -eq $true })
  Write-Host "  Enabled agents for dispatch_agent: $($enabledNow -join ', ')" -ForegroundColor Green
} else {
  $installedIds = @($scan | Where-Object { $_.installed } | ForEach-Object { $_.id })
  Write-Host "  Detected installed agents: $($installedIds -join ', ')" -ForegroundColor Cyan
  Write-Host "  None are enabled automatically. Re-run with e.g. -EnableAgents claude,gemini to let Gemini dispatch work to them."
}

if ($ScanAgents) {
  Write-Host "`n-ScanAgents specified: scan finished, skipping remaining setup steps."
  return
}

Write-Host "[3/5] Writing hidden interactive launchers..."
$cmdFile = Join-Path $AppDir "start-pilot-daemon.cmd"
$vbsFile = Join-Path $AppDir "start-pilot-daemon.vbs"
@"
@echo off
cd /d "$AppDir"
node "$AppDir\daemon.mjs" >> "$AppDir\pilot-daemon.log" 2>&1
"@ | Set-Content -Path $cmdFile -Encoding ASCII

@"
Set sh = CreateObject("WScript.Shell")
sh.CurrentDirectory = "$AppDir"
sh.Run """$cmdFile""", 0, False
"@ | Set-Content -Path $vbsFile -Encoding ASCII

if (-not $NoDesktopShortcut) {
  Write-Host "[4/5] Creating Desktop management launcher (Gemini Pilot Hub.cmd)..."
  $desktopDir = [Environment]::GetFolderPath("Desktop")
  if ($desktopDir -and (Test-Path $desktopDir)) {
    $desktopCmd = Join-Path $desktopDir "Gemini Pilot Hub.cmd"
    $panelTarget = Join-Path $RepoRoot "ops\panel.cmd"
    $launcherLines = @(
      "@echo off",
      "call `"$panelTarget`""
    )
    $gbk = [System.Text.Encoding]::GetEncoding(936)
    [System.IO.File]::WriteAllText($desktopCmd, ($launcherLines -join "`r`n") + "`r`n", $gbk)
    Write-Host "  Created Desktop launcher: $desktopCmd" -ForegroundColor Green
  } else {
    Write-Warning "  Desktop folder not found; skipped creating desktop .cmd launcher."
  }
} else {
  Write-Host "[4/5] Skipping Desktop .cmd launcher (-NoDesktopShortcut)."
}

if ($RegisterTask) {
  Write-Host "[5/5] Registering interactive Windows Scheduled Task 'GeminiPilotDaemon' (WinSta0\Default)..."
  $action = New-ScheduledTaskAction -Execute "wscript.exe" -Argument "`"$vbsFile`"" -WorkingDirectory $AppDir
  $trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
  $principal = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType Interactive -RunLevel Highest
  $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Days 0)
  Register-ScheduledTask -TaskName "GeminiPilotDaemon" -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null
  Start-ScheduledTask -TaskName "GeminiPilotDaemon"
  Write-Host "  Scheduled Task started on interactive desktop!"
} else {
  Write-Host "[5/5] Skipping Scheduled Task registration. Re-run with -RegisterTask to start on real interactive desktop."
}

Write-Host "`n[Tip] Local Agent Dispatch (user's choice):" -ForegroundColor Cyan
Write-Host "  Gemini can hand work to the local CLI agents YOU enable (dispatch_agent tool)."
Write-Host "  Enable/disable anytime: setup.ps1 -ScanAgents -EnableAgents claude,dsh  /  -DisableAgents agy"
Write-Host "  Or edit core/config.json -> agents.<id>.enabled / defaultModel / extraArgs (custom CLIs supported)."
Write-Host "`n[Tip] Antigravity Model Selection (Optional & Changeable Anytime):" -ForegroundColor Cyan
Write-Host "  Run 'agy models' to inspect available Antigravity model IDs on this machine."
Write-Host "  Set 'agyStandardModel' (routine tasks) and 'agyHeavyModel' (complex tasks) in core/config.json."
Write-Host "  Leave them empty to use your local agy.exe default model — you can change them anytime in config.json or per-task in chat."
Write-Host "`n[Tip] Zero-Domain Permanent HTTPS (Tailscale Funnel):" -ForegroundColor Cyan
Write-Host "  - Tailscale Funnel (no domain needed): node core/daemon.mjs --tailscale"
Write-Host "  - OAuth 2.1 endpoint for Gemini Web Custom Connector: https://<your-host>/mcp (leave Client ID & Secret blank)"
Write-Host "`nDone! Run 'node scripts/verify.mjs' after starting the daemon to verify all tools."
