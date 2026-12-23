@echo off
cd /d "%~dp0"
set PORT=%DASHBOARD_PORT%
if "%PORT%"=="" set PORT=3000
echo Starting YouTube Shorts Analytics Dashboard...
echo.
echo Dashboard will be available at: http://localhost:%PORT%
echo Press Ctrl+C to stop
echo.
node src/dashboard/server.js