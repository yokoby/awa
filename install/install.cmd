@echo off
rem installs awa for this windows user, see install.ps1. bypass only applies to this one run of the script
if not exist "%~dp0install.ps1" (
  echo extract the whole zip first, then run this from the extracted folder
  pause
  exit /b 1
)
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0install.ps1"
pause
