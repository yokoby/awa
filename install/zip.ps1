# npm run zip: puts the folder npm run pack made next to the install scripts and zips it to dist/awa-install.zip
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot
$packed = Join-Path $root 'dist\awa-win32-x64'
if (-not (Test-Path (Join-Path $packed 'awa.exe'))) { throw 'no packed awa, run npm run pack first' }

$staging = Join-Path $root 'dist\awa-install'
$zip = Join-Path $root 'dist\awa-install.zip'
foreach ($p in @($staging, $zip)) { if (Test-Path $p) { Remove-Item $p -Recurse -Force } }
$null = New-Item -ItemType Directory $staging
Copy-Item $packed (Join-Path $staging 'awa-win32-x64') -Recurse
foreach ($f in @('install.cmd', 'install.ps1', 'uninstall.cmd', 'INSTALL.txt')) { Copy-Item (Join-Path $PSScriptRoot $f) $staging }
# one awa-install folder at the top of the zip, so extracting it never spills files
Compress-Archive -Path $staging -DestinationPath $zip -CompressionLevel Optimal
Remove-Item $staging -Recurse -Force
Write-Host "made $zip"
