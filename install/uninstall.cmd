@echo off
rem removes awa and its shortcuts, keeps the notes in %APPDATA%\awa, see install.ps1
if not exist "%~dp0install.ps1" (
  echo extract the whole zip first, then run this from the extracted folder
  pause
  exit /b 1
)
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0install.ps1" -Uninstall
pause
