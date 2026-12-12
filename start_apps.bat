@echo off
rem Start control_app and robot_arm_monitor (Electron).
rem - Clears ELECTRON_RUN_AS_NODE (set permanently on this PC; Electron would run as plain Node).
rem - Skips an app that is already running (double start would fight over the IPC pipe / CAN adapter).
rem - "npm start" builds before launching, so code changes are picked up.
setlocal
set "ELECTRON_RUN_AS_NODE="
set "ROOT=%~dp0"

call :launch control_app
rem Give control_app a head start so the monitor connects on its first try.
timeout /t 3 /nobreak >nul
call :launch robot_arm_monitor

echo.
echo Done. This window closes in 5 seconds.
timeout /t 5 >nul
exit /b 0

:launch
powershell -NoProfile -Command "if (Get-CimInstance Win32_Process -Filter \"Name='electron.exe'\" | Where-Object { $_.CommandLine -notmatch '--type=' -and $_.CommandLine -match '\\%1\\' }) { exit 1 } else { exit 0 }"
if errorlevel 1 (
  echo [%1] already running - skipped
  exit /b 0
)
echo [%1] starting...
start "%1" /min /d "%ROOT%%1" cmd /c "npm start > ""%TEMP%\%1_start.log"" 2>&1"
exit /b 0
