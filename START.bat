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
powershell -NoProfile -Command "$ErrorActionPreference='SilentlyContinue'; try { $local=[string]((Get-Content -Raw -LiteralPath '%~dp0package.json')|ConvertFrom-Json).version; $rel=Invoke-RestMethod -Uri 'https://api.github.com/repos/Code-Leafy/Roblox-MCP/releases/latest' -TimeoutSec 5 -Headers @{'User-Agent'='Roblox-MCP-START'}; $remote=([string]$rel.tag_name).TrimStart('v'); $lp=@($local.Split('.')|ForEach-Object{[int]$_}); $rp=@($remote.Split('.')|ForEach-Object{[int]$_}); if(($lp.Count -ne 3)-or($rp.Count -ne 3)){throw 'badver'}; $newer=$false; for($i=0;$i -lt 3;$i++){if($rp[$i]-gt $lp[$i]){$newer=$true;break};if($rp[$i]-lt $lp[$i]){break}}; if($newer){$e=[char]27; Write-Host ($e+'[1;93m  UPDATE AVAILABLE: Roblox-MCP '+$remote+' is out (you have '+$local+').'+$e+'[0m'); Write-Host '  Update: git pull, npm install, npm run build, then re-run START.bat (zip install: re-download from the releases page).'; Write-Host '  Releases: https://github.com/Code-Leafy/Roblox-MCP/releases - this window started the current version anyway.'} } catch { }"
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
