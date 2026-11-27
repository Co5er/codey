@echo off
setlocal
where pwsh.exe >nul 2>nul
if errorlevel 1 (
  echo PowerShell 7 is required. Install PowerShell 7 and try again.
  pause
  exit /b 1
)
pwsh.exe -NoProfile -NonInteractive -File "%~dp0scripts\update-and-build.ps1" -OpenOutput %*
set "BUILD_EXIT=%ERRORLEVEL%"
if not "%BUILD_EXIT%"=="0" echo Build failed. See the error and log path above.
pause
exit /b %BUILD_EXIT%
