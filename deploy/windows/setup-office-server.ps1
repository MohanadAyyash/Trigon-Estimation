<#
 Runs Trigon Estimation on the office PC the same way as the Trigon ERP:
   - starts the app automatically at boot (no login needed) and restarts it if it ever stops (task "TrigonEstimation")
   - runs a daily backup at 02:45 (database + drawings; optionally copied to another folder / drive / OneDrive)
   - stops the PC from sleeping, opens port 3100 for the office network (Private / Domain networks only)
 Run PowerShell AS ADMINISTRATOR, from the app folder (e.g. C:\Trigon-Estimation):
     powershell -ExecutionPolicy Bypass -File deploy\windows\setup-office-server.ps1
 Options:
     -AppDir "C:\Trigon-Estimation"     app folder (default C:\Trigon-Estimation)
     -BackupCopyTo "D:\Estimation-Backups"   also copy every backup here (external disk / network share / OneDrive folder)
     -RunAs "PC-NAME\user"              Windows account that runs the app (default: the user signed in now)
     -Port 3100                         the app's port (default 3100; the ERP uses 3000)
 Close any window where Trigon Estimation runs (Estimation-Start.bat) before running this. The ERP is not touched.
#>
#Requires -RunAsAdministrator
param([string]$AppDir = "C:\Trigon-Estimation", [string]$BackupCopyTo = "", [string]$RunAs = "", [int]$Port = 3100)
$ErrorActionPreference = "Stop"

if (-not (Test-Path (Join-Path $AppDir "server.js"))) { throw "server.js was not found in $AppDir. Pass -AppDir with the app folder." }
if (-not (Test-Path (Join-Path $AppDir "modules\drawings.js"))) { throw "$AppDir does not look like Trigon Estimation (modules\drawings.js is missing). Never point this at the ERP folder." }
$node = (Get-Command node -ErrorAction SilentlyContinue).Source
if (-not $node) { throw "Node.js is not installed (https://nodejs.org, version 22.5 or newer, LTS)." }
Write-Host "Using Node: $node ($(& $node -v))"
New-Item -ItemType Directory -Force -Path (Join-Path $AppDir "data") | Out-Null

# --- the app's own processes only, never the ERP's: node.exe started with THIS folder's server.js, or the one listening on
# this app's port (the ERP listens on 3000)
function Stop-Estimation {
  Stop-ScheduledTask -TaskName "TrigonEstimation" -ErrorAction SilentlyContinue
  $ids = @()
  $full = Join-Path $AppDir "server.js"
  $ids += Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -and $_.CommandLine.Contains($full) } | Select-Object -ExpandProperty ProcessId
  $ids += Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue | Select-Object -ExpandProperty OwningProcess
  foreach ($id in ($ids | Sort-Object -Unique)) {
    $p = Get-Process -Id $id -ErrorAction SilentlyContinue
    if ($p -and $p.ProcessName -eq 'node') { Stop-Process -Id $id -Force -ErrorAction SilentlyContinue }
  }
  Start-Sleep -Seconds 2
}

# --- launcher: restarts the app automatically if the process ever exits. HOST 0.0.0.0 = reachable from the office network
$run = @"
@echo off
cd /d "$AppDir"
set HOST=0.0.0.0
set PORT=$Port
:loop
"$node" --no-warnings "$AppDir\server.js" >> "$AppDir\data\server.log" 2>&1
timeout /t 5 /nobreak >nul
goto loop
"@
Set-Content -Path (Join-Path $AppDir "run-server.cmd") -Value $run -Encoding ASCII

# --- backup launcher (+ optional copy of the whole backups folder, drawings included, to a second location)
$copy = if ($BackupCopyTo) { "robocopy `"$AppDir\data\backups`" `"$BackupCopyTo`" /E /NFL /NDL /NJH /NJS /NP >nul" } else { "rem (no copy target configured)" }
$bk = @"
@echo off
cd /d "$AppDir"
"$node" --no-warnings scripts\backup.js >> "$AppDir\data\backup.log" 2>&1
$copy
"@
Set-Content -Path (Join-Path $AppDir "run-backup.cmd") -Value $bk -Encoding ASCII

# --- scheduled tasks. The app runs as the signed-in Windows user (S4U: starts at boot with nobody signed in, no password
# stored), like the ERP. The backup runs as SYSTEM.
$principal = New-ScheduledTaskPrincipal -UserId "SYSTEM" -LogonType ServiceAccount -RunLevel Highest
if (-not $RunAs) { $RunAs = (Get-CimInstance Win32_ComputerSystem).UserName }
if (-not $RunAs) { $RunAs = "$env:USERDOMAIN\$env:USERNAME" }
$serverPrincipal = New-ScheduledTaskPrincipal -UserId $RunAs -LogonType S4U -RunLevel Highest
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1)
Stop-Estimation
Unregister-ScheduledTask -TaskName "TrigonEstimation" -Confirm:$false -ErrorAction SilentlyContinue
$serverAction = New-ScheduledTaskAction -Execute "cmd.exe" -Argument "/c `"$AppDir\run-server.cmd`"" -WorkingDirectory $AppDir
try {
  Register-ScheduledTask -TaskName "TrigonEstimation" -Principal $serverPrincipal -Settings $settings -Action $serverAction -Trigger (New-ScheduledTaskTrigger -AtStartup) | Out-Null
} catch {
  Write-Warning "Could not register the app task for user $RunAs ($($_.Exception.Message)). Falling back to the SYSTEM account."
  Register-ScheduledTask -TaskName "TrigonEstimation" -Principal $principal -Settings $settings -Action $serverAction -Trigger (New-ScheduledTaskTrigger -AtStartup) | Out-Null
  $RunAs = "SYSTEM"
}
Unregister-ScheduledTask -TaskName "TrigonEstimation-Backup" -Confirm:$false -ErrorAction SilentlyContinue
Register-ScheduledTask -TaskName "TrigonEstimation-Backup" -Principal $principal -Settings $settings `
  -Action (New-ScheduledTaskAction -Execute "cmd.exe" -Argument "/c `"$AppDir\run-backup.cmd`"" -WorkingDirectory $AppDir) -Trigger (New-ScheduledTaskTrigger -Daily -At 2:45am) | Out-Null

# --- the old "start with Windows sign-in" shortcut from Estimation-Autostart.bat would start a second copy: remove it
$startup = Join-Path ([Environment]::GetFolderPath('Startup')) "Trigon Estimation.lnk"
if (Test-Path $startup) { Remove-Item $startup -Force; Write-Host "Removed the old Startup shortcut (the scheduled task replaces it)." }

# --- keep the PC awake, allow the office network to reach the app port
powercfg /change standby-timeout-ac 0 | Out-Null
powercfg /change hibernate-timeout-ac 0 | Out-Null
powercfg /change disk-timeout-ac 0 | Out-Null
Get-NetFirewallRule -DisplayName "Trigon Estimation 3100" -ErrorAction SilentlyContinue | Remove-NetFirewallRule   # the README's manual rule
Get-NetFirewallRule -DisplayName "Trigon Estimation (office network)" -ErrorAction SilentlyContinue | Remove-NetFirewallRule
New-NetFirewallRule -DisplayName "Trigon Estimation (office network)" -Direction Inbound -Protocol TCP -LocalPort $Port -Profile Private, Domain -Action Allow | Out-Null

# --- first backup now, then start
& cmd.exe /c "`"$AppDir\run-backup.cmd`""
Start-ScheduledTask -TaskName "TrigonEstimation"
$ok = $false
foreach ($i in 1..15) {
  Start-Sleep -Seconds 2
  try { if ((Invoke-WebRequest -UseBasicParsing "http://localhost:$Port/api/status" -TimeoutSec 3).StatusCode -eq 200) { $ok = $true; break } } catch { }
}
$ips = Get-NetIPAddress -AddressFamily IPv4 | Where-Object { $_.IPAddress -notlike "127.*" -and $_.IPAddress -notlike "169.254.*" } | Select-Object -ExpandProperty IPAddress

Write-Host ""
Write-Host "=============================================================="
if ($ok) { Write-Host " Done. Trigon Estimation now starts with Windows and restarts if it stops." -ForegroundColor Green }
else { Write-Host " Installed, but the app has not answered yet. See $AppDir\data\server.log" -ForegroundColor Yellow }
Write-Host " On this PC:      http://localhost:$Port"
Write-Host " Office address(es):"; $ips | ForEach-Object { Write-Host "     http://${_}:$Port" }
Write-Host " The app runs as: $RunAs"
Write-Host " Logs: $AppDir\data\server.log   Backups: $AppDir\data\backups (daily 02:45)"
Write-Host " IMPORTANT: if the app is new, open it now and create the admin account before anyone else on the network does."
Write-Host "=============================================================="
