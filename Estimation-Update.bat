@echo off
rem Trigon Estimation - one-click update for the office PC.
rem Keep this file in the app folder (the one with server.js, e.g. C:\Trigon-Estimation) and double-click it.
rem It backs up the data folder and the program files, downloads the latest version from GitHub (main), replaces the
rem program files (the data folder is never touched), restarts the app and checks that it answers. The ERP is not touched.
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
$stamp = Get-Date -Format 'yyyyMMdd-HHmm'
$url = 'https://github.com/MohanadAyyash/Trigon-Estimation/archive/refs/heads/main.zip'
$port = 3100
$runCmd = Join-Path $app 'run-server.cmd'
if (Test-Path $runCmd) { $m = Select-String -Path $runCmd -Pattern 'set PORT=(\d+)'; if ($m) { $port = [int]$m.Matches[0].Groups[1].Value } }
function Stop-Estimation {
  $task = Get-ScheduledTask -TaskName 'TrigonEstimation' -ErrorAction SilentlyContinue
  if ($task) { Stop-ScheduledTask -TaskName 'TrigonEstimation' }
  $ids = @()
  $full = Join-Path $app 'server.js'
  $ids += Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -and $_.CommandLine.Contains($full) } | Select-Object -ExpandProperty ProcessId
  $ids += Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue | Select-Object -ExpandProperty OwningProcess
  foreach ($id in ($ids | Sort-Object -Unique)) { $p = Get-Process -Id $id -ErrorAction SilentlyContinue; if ($p -and $p.ProcessName -eq 'node') { Stop-Process -Id $id -Force } }
  Start-Sleep -Seconds 2
}
try {
  Write-Host '1/4 Backing up the data and program files...'
  if (Test-Path "$app\data") {
    $bk = "$app\data-backup-$stamp"
    robocopy "$app\data" $bk /E /NFL /NDL /NJH /NJS /NP | Out-Null
    if ($LASTEXITCODE -ge 8) { throw 'Backup failed - nothing was changed.' }
    Write-Host "    saved to $bk"
  }
  $pb = "$app\app-backup-$stamp"
  robocopy $app $pb /E /XD data node_modules .git data-backup-* app-backup-* /NFL /NDL /NJH /NJS /NP | Out-Null
  if ($LASTEXITCODE -ge 8) { throw 'Program backup failed - nothing was changed.' }
  Write-Host "    program files saved to $pb"
  Get-ChildItem $app -Directory -Filter 'app-backup-*' | Sort-Object Name -Descending | Select-Object -Skip 3 | Remove-Item -Recurse -Force -ErrorAction SilentlyContinue
  Get-ChildItem $app -Directory -Filter 'data-backup-*' | Sort-Object Name -Descending | Select-Object -Skip 3 | Remove-Item -Recurse -Force -ErrorAction SilentlyContinue

  Write-Host '2/4 Downloading the latest version...'
  $zip = Join-Path $env:TEMP 'trigon-estimation-update.zip'
  $tmp = Join-Path $env:TEMP 'trigon-estimation-update'
  Remove-Item $tmp -Recurse -Force -ErrorAction SilentlyContinue
  [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
  Invoke-WebRequest -UseBasicParsing -Uri $url -OutFile $zip
  Expand-Archive -Path $zip -DestinationPath $tmp -Force
  $src = (Get-ChildItem $tmp -Directory | Select-Object -First 1).FullName
  if (-not (Test-Path "$src\server.js") -or -not (Test-Path "$src\modules\drawings.js")) { throw 'The download does not look right - nothing was changed.' }

  Write-Host '3/4 Stopping the app and replacing the program files...'
  Stop-Estimation
  robocopy $src $app /E /XD data node_modules .git /XF Estimation-Update.bat run-server.cmd run-backup.cmd /NFL /NDL /NJH /NJS /NP | Out-Null
  if ($LASTEXITCODE -ge 8) { throw 'Copying the new files failed. Your data is safe; run this again.' }

  Write-Host '4/4 Starting the app...'
  if (Get-ScheduledTask -TaskName 'TrigonEstimation' -ErrorAction SilentlyContinue) { Start-ScheduledTask -TaskName 'TrigonEstimation' }
  else { Start-Process -FilePath "$app\Estimation-Start.bat" -WorkingDirectory $app -WindowStyle Minimized }
  $ok = $false
  foreach ($i in 1..20) {
    Start-Sleep -Seconds 2
    try { if ((Invoke-WebRequest -UseBasicParsing "http://localhost:$port/api/status" -TimeoutSec 3).StatusCode -eq 200) { $ok = $true; break } } catch { }
  }
  Write-Host ''
  if ($ok) { Write-Host 'DONE - Trigon Estimation is updated and running.' -ForegroundColor Green }
  else { Write-Host 'Files updated, but the app has not answered yet. See data\server.log or restart the PC. Your data is safe.' -ForegroundColor Yellow }
} catch {
  Write-Host ''
  Write-Host ('Update stopped: ' + $_.Exception.Message) -ForegroundColor Red
}
