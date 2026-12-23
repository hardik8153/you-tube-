# YouTube Shorts Analytics Dashboard Launcher
# Run with: .\start-dashboard.ps1

Set-Location $PSScriptRoot
$port = $env:DASHBOARD_PORT ?? "3000"
Write-Host "Starting YouTube Shorts Analytics Dashboard..." -ForegroundColor Cyan
Write-Host "Dashboard will be available at: http://localhost:$port" -ForegroundColor Green
Write-Host "Press Ctrl+C to stop" -ForegroundColor Yellow
Write-Host ""

try {
    node src/dashboard/server.js
} catch {
    Write-Error "Failed to start dashboard. Make sure you've run 'npm install' first."
    exit 1
}