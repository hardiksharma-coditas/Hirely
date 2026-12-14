# Runs the production server and restarts it if it exits. Started at logon by the Startup-folder launcher.
$ErrorActionPreference = 'Continue'
$root = $PSScriptRoot
Set-Location $root
$log = Join-Path $root 'logs\server.log'
$lock = Join-Path $root 'logs\server.pid'

# Single instance: exit if another copy of this script is already running.
if (Test-Path $lock) {
  $old = Get-Content $lock -ErrorAction SilentlyContinue
  if ($old -and (Get-Process -Id $old -ErrorAction SilentlyContinue)) { exit 0 }
}
$PID | Set-Content $lock

while ($true) {
  Add-Content $log "[$(Get-Date -Format s)] starting server"
  & node (Join-Path $root 'node_modules\tsx\dist\cli.mjs') (Join-Path $root 'server\src\main.ts') 2>&1 | ForEach-Object { "$_" } | Out-File -Append -Encoding utf8 $log
  Add-Content $log "[$(Get-Date -Format s)] server exited with code $LASTEXITCODE; restarting in 5 s"
  Start-Sleep -Seconds 5
}
