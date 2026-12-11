@echo off
chcp 936 >nul
title Gemini Pilot Hub - 运维面板
:menu
cls
echo ==========================================
echo   Gemini Pilot Hub 运维面板
echo ==========================================
echo   [1] 查看服务状态
echo   [2] 安全重启服务
echo   [3] 查看今日日志
echo   [4] 显示 MCP 接入地址
echo   [5] 切换额度浮窗开关
echo   [6] 查看 OAuth 2.1 一次性 PIN
echo   [7] 卸载开机计划任务
echo   [0] 退出
echo ==========================================
set /p choice=请选择: 
if "%choice%"=="1" powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0status.ps1" & pause & goto menu
if "%choice%"=="2" powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0restart.ps1" & pause & goto menu
if "%choice%"=="3" powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0logs.ps1" & pause & goto menu
if "%choice%"=="4" powershell -NoProfile -ExecutionPolicy Bypass -Command "$core='%~dp0..\core'; $p=Join-Path $core 'config.json'; $u=Join-Path $core 'current-public-url.txt'; if(Test-Path $p){$c=Get-Content $p -Raw -Encoding UTF8|ConvertFrom-Json; $port=if($c.port){$c.port}else{28790}; $isOAuth=($c.authMode -eq 'oauth2'); $suffix=if($isOAuth){'/mcp'}else{$c.secretPath}; Write-Host ('  Local  : http://127.0.0.1:'+$port+$suffix); if($c.publicDomain){Write-Host ('  Public : https://'+$c.publicDomain+$suffix)} elseif(Test-Path $u){Write-Host ('  Public : '+(Get-Content $u -Raw -Encoding UTF8).Trim())} else {Write-Host '  Public : (未检测到公网隧道地址)'}} else {Write-Host '  config.json 不存在，请先运行 scripts\setup.ps1'}" & pause & goto menu
if "%choice%"=="5" powershell -NoProfile -ExecutionPolicy Bypass -Command "$p='%~dp0..\core\config.json'; if(Test-Path $p){$c=Get-Content $p -Raw -Encoding UTF8|ConvertFrom-Json; $next=-not [bool]$c.hudWidget; if($c.PSObject.Properties['hudWidget']){$c.hudWidget=$next}else{$c|Add-Member -NotePropertyName hudWidget -NotePropertyValue $next}; [System.IO.File]::WriteAllText($p,($c|ConvertTo-Json -Depth 10),(New-Object System.Text.UTF8Encoding($false))); Write-Host ('  hudWidget='+$next+' (重启服务生效)')} else {Write-Host '  config.json 不存在'}" & pause & goto menu
if "%choice%"=="6" node "%~dp0..\core\mcp-server.mjs" --oauth-pin & pause & goto menu
if "%choice%"=="7" powershell -NoProfile -ExecutionPolicy Bypass -Command "Unregister-ScheduledTask -TaskName 'GeminiPilotDaemon','GeminiPilotWatchdog' -Confirm:$false -ErrorAction SilentlyContinue; Write-Host '  scheduled tasks removed'" & pause & goto menu
if "%choice%"=="0" exit /b 0
goto menu
