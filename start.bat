@echo off
title Flux Server
cd /d "%~dp0"

set "PORT=3000"
set "URL=http://localhost:%PORT%"

echo ==============================================
echo   Flux v0.6.2 - Local Server
echo ==============================================
echo.

where node >nul 2>nul
if errorlevel 1 (
  echo [ERROR] Node.js is not installed or not in PATH.
  echo Please install Node.js v22.5+ ^(recommended v24+^).
  pause
  exit /b 1
)

set /p OPEN_BROWSER="Open Flux in your default browser at %URL%? [Y/N]: "
if /i "%OPEN_BROWSER%"=="Y" (
  start "" "%URL%"
)

echo.
echo Starting server on %URL% ...
echo Press Ctrl+C to stop.
echo.
node server/server.js
pause
