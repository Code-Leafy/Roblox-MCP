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
for /F %%a in ('echo prompt $E ^| cmd') do set "ESC=%%a"
echo.
echo %ESC%[1;96m  ============================================================%ESC%[0m
echo %ESC%[1;96m   SERVER RUNNING on port 8787.%ESC%[0m
echo %ESC%[1;96m  ============================================================%ESC%[0m
echo.
echo %ESC%[1;93m STEP 1 of 2 - IN YOUR ROBLOX EXECUTOR:%ESC%[0m
echo  The one-line loader is already on your clipboard.
echo  Join a game, open your executor, press Ctrl+V, then Execute.
echo  Paste this once per game session - re-pasting is safe.
echo.
echo    Clipboard contents:
echo %ESC%[92m   loadstring(game:HttpGet("https://raw.githubusercontent.com/Code-Leafy/Roblox-MCP/main/roblox/bootstrapper.lua"))()%ESC%[0m
echo.
echo %ESC%[1;93m STEP 2 of 2 - IN YOUR AI CHAT, not your executor:%ESC%[0m
echo  Copy the block below into your AI chat:
echo %ESC%[1;95m----- COPY FROM HERE -----%ESC%[0m
echo I have Roblox-MCP installed in this folder - use it. Run: npm install, npm run build. Add MCP config pointing at dist\server.js in this folder (see mcp.example.json). Restart your client, tell me to paste the clipboard one-liner into my executor and Execute once per game session, then call executor_status and executor_capabilities before using any tools.
echo %ESC%[1;95m----- COPY TO HERE -----%ESC%[0m
echo.
echo  You can close this window now - the server keeps running
echo  in the background. Run STOP.bat to stop it.
pause
