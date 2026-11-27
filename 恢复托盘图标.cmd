@echo off
pwsh.exe -NoProfile -NonInteractive -File "%~dp0scripts\repair-windows-tray.ps1" %*
set "CODEY_TRAY_EXIT=%ERRORLEVEL%"
pause
exit /b %CODEY_TRAY_EXIT%
