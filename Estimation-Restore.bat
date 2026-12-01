@echo off
rem Trigon Estimation - restore the database from a backup (office PC).
rem Keep this file in the app folder (the one with server.js) and double-click it.
rem It stops the app, lets you choose a backup, checks that the backup is healthy, keeps the current database aside
rem (estimation-before-restore-...), copies back missing drawings from the backup mirror and starts the app again.
cd /d "%~dp0"
if not exist "server.js" ( echo This file must be inside the Trigon Estimation folder, next to server.js. & pause & exit /b 1 )
if not exist "modules\drawings.js" ( echo This is not the Trigon Estimation folder. & pause & exit /b 1 )
net session >nul 2>&1
if errorlevel 1 (
  echo Asking for administrator rights...
  powershell -NoProfile -Command "Start-Process -FilePath '%~f0' -Verb RunAs"
  exit /b
)
powershell -NoProfile -ExecutionPolicy Bypass -Command "$m = '#' + 'POWERSHELL-BELOW'; $code = ((Get-Content -LiteralPath '%~f0' -Raw -Encoding UTF8) -split [regex]::Escape($m), 2)[1]; Set-Location -LiteralPath '%~dp0'; Invoke-Expression $code"
echo.
pause
exit /b

#POWERSHELL-BELOW
$ErrorActionPreference = 'Stop'
$app = (Get-Location).Path
$bk = Join-Path $app 'data\backups'
$port = 3100
$runCmd = Join-Path $app 'run-server.cmd'
if (Test-Path $runCmd) { $m = Select-String -Path $runCmd -Pattern 'set PORT=(\d+)'; if ($m) { $port = [int]$m.Matches[0].Groups[1].Value } }
try {
  $files = @(Get-ChildItem -Path $bk -Filter 'estimation-*.db' -ErrorAction SilentlyContinue | Where-Object { $_.Name -match '^estimation-\d{8}\.db$' } | Sort-Object Name -Descending)
  if ($files.Count -eq 0) { throw "No backups found in $bk" }
  Write-Host 'Backups (newest first):'
  for ($i = 0; $i -lt [Math]::Min($files.Count, 30); $i++) { Write-Host ("  {0,2}) {1}   {2:N0} KB" -f ($i + 1), $files[$i].Name, ($files[$i].Length / 1KB)) }
  $n = Read-Host 'Number of the backup to restore (Enter = cancel)'
  if (-not $n) { Write-Host 'Cancelled. Nothing was changed.'; return }
  $pick = $files[[int]$n - 1]
  if (-not $pick) { throw 'No such backup.' }
  $sure = Read-Host ("Restore {0}? Everything entered after that backup will be replaced. Type YES" -f $pick.Name)
  if ($sure -ne 'YES') { Write-Host 'Cancelled. Nothing was changed.'; return }

  Write-Host '1/3 Stopping the app...'
  $task = Get-ScheduledTask -TaskName 'TrigonEstimation' -ErrorAction SilentlyContinue
  if ($task) { Stop-ScheduledTask -TaskName 'TrigonEstimation' }
  $ids = @()
  $full = Join-Path $app 'server.js'
  $ids += Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -and $_.CommandLine.Contains($full) } | Select-Object -ExpandProperty ProcessId
  $ids += Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue | Select-Object -ExpandProperty OwningProcess
  foreach ($id in ($ids | Sort-Object -Unique)) { $p = Get-Process -Id $id -ErrorAction SilentlyContinue; if ($p -and $p.ProcessName -eq 'node') { Stop-Process -Id $id -Force } }
  Start-Sleep -Seconds 2

  Write-Host '2/3 Restoring...'
  & node --no-warnings scripts\restore.js $pick.FullName
  $failed = $LASTEXITCODE -ne 0

  Write-Host '3/3 Starting the app...'
  if ($task) { Start-ScheduledTask -TaskName 'TrigonEstimation' }
  else { Start-Process -FilePath "$app\Estimation-Start.bat" -WorkingDirectory $app -WindowStyle Minimized }
  if ($failed) { throw 'The restore did not run - the database was left as it was.' }
  Write-Host 'Done. Open the app and check the data.'
} catch {
  Write-Host ''
  Write-Host ('ERROR: ' + $_.Exception.Message) -ForegroundColor Red
}
