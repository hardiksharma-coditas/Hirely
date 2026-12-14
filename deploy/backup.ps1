# Daily backup: a consistent SQLite snapshot (VACUUM INTO, safe while the server runs) plus the
# encrypted file store and the .env (keys). Keeps the last 14 backups.
$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$dest = Join-Path $root "backups\$stamp"
New-Item -ItemType Directory -Force -Path $dest | Out-Null

$db = (Join-Path $root 'data\app.db') -replace '\\', '/'
$snap = (Join-Path $dest 'app.db') -replace '\\', '/'
$js = "const {DatabaseSync}=require('node:sqlite');const d=new DatabaseSync(process.argv[1]);d.exec(""VACUUM INTO '""+process.argv[2]+""'"");d.close();"
node -e $js $db $snap
if ($LASTEXITCODE -ne 0) { throw 'database snapshot failed' }

robocopy (Join-Path $root 'storage') (Join-Path $dest 'storage') /E /NFL /NDL /NJH /NJS /NP | Out-Null
if ($LASTEXITCODE -ge 8) { throw 'storage copy failed' }
Copy-Item (Join-Path $root '.env') (Join-Path $dest 'env.backup') -Force

Get-ChildItem (Join-Path $root 'backups') -Directory | Sort-Object Name -Descending | Select-Object -Skip 14 | Remove-Item -Recurse -Force
Add-Content (Join-Path $root 'logs\backup.log') "[$(Get-Date -Format s)] backup ok -> $dest"
