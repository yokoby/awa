# installs awa for this windows user, no admin and no internet. install.cmd and uninstall.cmd run this.
# the vault in %APPDATA%\awa is never touched, neither by install nor by uninstall.
# the folder parameters exist for test/e2e/install.js, which installs into throwaway folders only
param(
  [string]$Target = (Join-Path $env:LOCALAPPDATA 'Programs\awa'),
  [string]$StartMenuDir = [Environment]::GetFolderPath('Programs'),
  [string]$DesktopDir = [Environment]::GetFolderPath('Desktop'),
  # y or n skips the desktop question
  [string]$Desktop = '',
  [switch]$Uninstall
)
$ErrorActionPreference = 'Stop'

$source = Join-Path $PSScriptRoot 'awa-win32-x64'
$vault = Join-Path $env:APPDATA 'awa'
$Target = [IO.Path]::GetFullPath($Target)
$exe = Join-Path $Target 'awa.exe'
$shortcuts = @((Join-Path $StartMenuDir 'awa.lnk'), (Join-Path $DesktopDir 'awa.lnk'))

function Under([string]$path, [string]$root) {
  $p = [IO.Path]::GetFullPath($path).TrimEnd('\') + '\'
  $r = [IO.Path]::GetFullPath($root).TrimEnd('\') + '\'
  return $p.StartsWith($r, [StringComparison]::OrdinalIgnoreCase)
}

# the app folder gets deleted on update and uninstall, so it must never be or hold the vault
if ((Under $Target $vault) -or (Under $vault $Target)) { throw "refusing to use $Target, the vault lives in $vault" }
# only ever delete a folder that is an awa install
if ((Test-Path $Target) -and (Get-ChildItem $Target -Force | Select-Object -First 1) -and -not (Test-Path $exe)) {
  throw "$Target is not empty and holds no awa.exe, not touching it"
}

function Stop-Awa {
  $ours = @(Get-CimInstance Win32_Process -Filter "Name = 'awa.exe'" | Where-Object { $_.ExecutablePath -and (Under $_.ExecutablePath $Target) })
  if ($ours.Count -eq 0) { return }
  Write-Host 'closing the running awa first, it saves on close'
  foreach ($p in $ours) { Get-Process -Id $p.ProcessId -ErrorAction SilentlyContinue | ForEach-Object { $null = $_.CloseMainWindow() } }
  for ($i = 0; $i -lt 40; $i++) {
    if (-not (Get-CimInstance Win32_Process -Filter "Name = 'awa.exe'" | Where-Object { $_.ExecutablePath -and (Under $_.ExecutablePath $Target) })) { return }
    Start-Sleep -Milliseconds 250
  }
  # still there after 10 s: awa saves while you type, so at most the last few seconds are lost
  foreach ($p in $ours) { Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue }
  Start-Sleep -Milliseconds 500
}

if ($Uninstall) {
  Stop-Awa
  foreach ($p in @($Target, "$Target.new", "$Target.old")) { if (Test-Path $p) { Remove-Item $p -Recurse -Force } }
  foreach ($s in $shortcuts) { if (Test-Path $s) { Remove-Item $s -Force } }
  Write-Host "awa is removed. your notes are still in $vault"
  Write-Host 'delete that folder yourself if you want them gone too'
  exit 0
}

if (-not (Test-Path (Join-Path $source 'awa.exe'))) {
  throw "no awa-win32-x64 folder next to this script. extract the whole zip first, then run install.cmd from the extracted folder"
}

Stop-Awa
# copy next to the target first, so a failed copy leaves the old install as it was
$staging = "$Target.new"
if (Test-Path $staging) { Remove-Item $staging -Recurse -Force }
$null = New-Item -ItemType Directory -Force (Split-Path $Target)
Copy-Item $source $staging -Recurse -Force
# drops the downloaded-from-the-internet mark, else windows warns on every start
Get-ChildItem $staging -Recurse -File | Unblock-File
# the old install is moved away in one step, a file still in use fails here and leaves it whole
$old = "$Target.old"
if (Test-Path $old) { Remove-Item $old -Recurse -Force }
if (Test-Path $Target) { Rename-Item $Target (Split-Path $old -Leaf) }
Rename-Item $staging (Split-Path $Target -Leaf)
if (Test-Path $old) { Remove-Item $old -Recurse -Force }

$shell = New-Object -ComObject WScript.Shell
function New-Shortcut([string]$path) {
  $null = New-Item -ItemType Directory -Force (Split-Path $path)
  $link = $shell.CreateShortcut($path)
  $link.TargetPath = $exe
  $link.WorkingDirectory = $Target
  $link.IconLocation = "$exe,0"
  $link.Description = 'awa'
  $link.Save()
}
New-Shortcut $shortcuts[0]

$answer = $Desktop
while ($answer -notin @('y', 'n')) { $answer = (Read-Host 'desktop shortcut too? (y/n)').Trim().ToLower() }
if ($answer -eq 'y') { New-Shortcut $shortcuts[1] }
elseif (Test-Path $shortcuts[1]) { Remove-Item $shortcuts[1] -Force }

Write-Host "awa is installed in $Target"
Write-Host "start it from the start menu. your notes live in $vault, this install never touches them"
