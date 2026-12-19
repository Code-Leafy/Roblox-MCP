@echo off
title Roblox MCP - Starting...
cd /d "%~dp0"
echo Building MCP server...
call npm run build
if errorlevel 1 (
  echo.
  echo BUILD FAILED - see errors above.
  pause
  exit /b 1
)
powershell -NoProfile -Command "if (Get-NetTCPConnection -LocalPort 8787 -State Listen -ErrorAction SilentlyContinue) { Write-Host 'Server already running on 8787.' } else { Start-Process node -ArgumentList 'dist/server.js' -WorkingDirectory '%~dp0' -WindowStyle Hidden; Write-Host 'Server started.' }"
ping -n 3 127.0.0.1 >nul
powershell -NoProfile -Command "Get-Content -Raw -LiteralPath '%~dp0roblox\loader.lua' | Set-Clipboard"
echo.
echo  SERVER RUNNING - loader copied to clipboard.
echo  Paste in your executor with Ctrl+V, then Execute.
echo.
echo ----- COPY FROM HERE -----
echo I have Roblox-MCP installed in this folder - use it. Run: npm install, npm run build. Add MCP config pointing at dist\server.js in this folder (OpenCode format: see opencode.json.example). Restart your client, tell me to paste roblox\loader.lua into my executor and Execute once per game session, then call executor_status and executor_capabilities before using any tools.
echo ----- COPY TO HERE -----
pause
