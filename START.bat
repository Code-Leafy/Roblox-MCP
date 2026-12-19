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
echo loadstring(game:HttpGet("https://raw.githubusercontent.com/Code-Leafy/Roblox-MCP/main/roblox/bootstrapper.lua"))()|clip
echo.
echo  SERVER RUNNING - loader one-liner copied to clipboard.
echo  Paste in your executor with Ctrl+V, then Execute.
echo.
echo ----- COPY FROM HERE -----
echo I have Roblox-MCP installed in this folder - use it. Run: npm install, npm run build. Add MCP config pointing at dist\server.js in this folder (see mcp.example.json). Restart your client, tell me to paste the clipboard one-liner into my executor and Execute once per game session, then call executor_status and executor_capabilities before using any tools.
echo ----- COPY TO HERE -----
pause
