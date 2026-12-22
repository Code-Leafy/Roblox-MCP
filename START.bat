@echo off
title Roblox MCP - Starting...
cd /d "%~dp0"
for /F %%a in ('echo prompt $E ^| cmd') do set "ESC=%%a"
set "LIME=%ESC%[1;38;2;166;233;107m"
set "GREEN=%ESC%[1;38;2;40;185;73m"
set "LIME_N=%ESC%[38;2;166;233;107m"
set "GREEN_N=%ESC%[38;2;40;185;73m"
set "RED=%ESC%[1;91m"
set "RESET=%ESC%[0m"
echo           %LIME_N%.-:%RESET%
echo          %LIME_N%=####=%RESET%
echo        %LIME_N%.*######*:%RESET%
echo       %LIME_N%-##########=%RESET%
echo      %LIME_N%-############*%RESET%
echo     %LIME_N%-##############+%RESET%     %GREEN_N%::+++####*:%RESET%
echo    %LIME_N%:################%RESET%%GREEN_N%++#%%@@@@@@@@@@@+%RESET%
echo    %LIME_N%##############%RESET%%GREEN_N%@@@@@@@@@@@@@@@@@@+%RESET%
echo   %LIME_N%=############%RESET%%GREEN_N%@@@@@@@@@@@@@@@@@@@@-%RESET%
echo   %LIME_N%###########%RESET%%GREEN_N%@@@@@@@@@@@@@@@@@@@@@%%.%RESET%
echo   %LIME_N%#########%RESET%%GREEN_N%@@@@@@@@@@@@@@@@@@@@@@@+%RESET%
echo   %LIME_N%########%RESET%%GREEN_N%@@@@@@@@@@@@@@@@@@@@@@@#%RESET%
echo   %LIME_N%+######%RESET%%GREEN_N%@@@@@@@@@@@@@@@@@@@@@@@#.%RESET%
echo   %LIME_N%.######%RESET%%GREEN_N%@@@@@@@@@@@@@@@@@@@@@@*.%RESET%
echo    %LIME_N%.#####%RESET%%GREEN_N%@@@@@@@@@@@@@@@@@@@@%%:%RESET%
echo     %LIME_N%.+###%RESET%%GREEN_N%@@@@@@@@@@@@@@@@@@*-%RESET%
echo       %LIME_N%:+#%RESET%%GREEN_N%@@@@@@@@@@@@@@%%*-.%RESET%
echo         %LIME_N%.=%RESET%%GREEN_N%########++=:.%RESET%
echo.
echo %LIME%            Roblox-MCP%RESET%
echo %GREEN%          by Code-Leafy%RESET%
echo %GREEN_N%          https://github.com/Code-Leafy/Roblox-MCP%RESET%
echo.
echo %LIME%STEP 0 - CHECKING NODE.JS%RESET%
call :CheckNode
if not errorlevel 1 goto NodeReady
echo %RED%Node.js v22 or newer was not found.%RESET%
echo Trying fix 1 of 3: refreshing PATH from the registry and checking again.
call :RefreshPath
call :CheckNode
if not errorlevel 1 goto NodeReady
echo Fix 1 did not find a usable Node.js.
echo Trying fix 2 of 3: installing Node.js LTS with winget.
where winget >nul 2>&1
if errorlevel 1 goto WingetMissing
winget install --id OpenJS.NodeJS.LTS -e --accept-source-agreements --accept-package-agreements --silent
echo Winget finished with exit code %errorlevel%.
goto WingetDone
:WingetMissing
echo Winget was not found - skipping the winget install.
:WingetDone
call :RefreshPath
call :CheckNode
if not errorlevel 1 goto NodeReady
echo Fix 2 did not leave a usable Node.js.
echo Trying fix 3 of 3: downloading the latest LTS installer from nodejs.org.
powershell -NoProfile -ExecutionPolicy Bypass -Command "$ErrorActionPreference='Stop'; $idx=Invoke-RestMethod -Uri 'https://nodejs.org/dist/index.json' -TimeoutSec 30; $e=$idx | Where-Object { $_.lts } | Select-Object -First 1; if(-not $e){throw 'No LTS entry in index.json'}; $ver=$e.version; $msi=Join-Path $env:TEMP ('node-'+$ver+'-x64.msi'); $url='https://nodejs.org/dist/'+$ver+'/node-'+$ver+'-x64.msi'; Write-Host ('Downloading '+$url); Invoke-WebRequest -Uri $url -OutFile $msi -UseBasicParsing; Write-Host ('Installing '+$msi); $p=Start-Process msiexec -ArgumentList @('/i',$msi,'/quiet','/norestart') -Wait -PassThru; if($p.ExitCode -ne 0){throw ('msiexec exit '+$p.ExitCode)}; Write-Host 'Node.js MSI install finished.'"
if errorlevel 1 echo The direct download/install step reported an error - see the message above.
call :RefreshPath
call :CheckNode
if not errorlevel 1 goto NodeReady
echo.
echo %RED%Could not find or install Node.js v22 or newer.%RESET%
echo Tried: refreshing PATH from the registry; winget install OpenJS.NodeJS.LTS; direct LTS MSI download from nodejs.org.
echo Install Node.js LTS manually from https://nodejs.org then run START.bat again.
pause
exit /b 1
:NodeReady
echo %GREEN_N%Node %NODE_VER% found.%RESET%
echo.
echo %LIME%STEP 1 - INSTALLING DEPENDENCIES%RESET%
if exist "%~dp0package-lock.json" if not exist "%~dp0node_modules" goto DoCi
echo Installing dependencies with npm install...
call npm install
set "DEPS_EXIT=%errorlevel%"
goto DepsDone
:DoCi
echo No node_modules folder found but a lockfile is present - using npm ci for a clean exact install...
call npm ci
set "DEPS_EXIT=%errorlevel%"
:DepsDone
if "%DEPS_EXIT%"=="0" goto DepsOk
echo.
echo %RED%DEPENDENCY INSTALL FAILED - see errors above.%RESET%
pause
exit /b 1
:DepsOk
echo.
echo %LIME%STEP 2 - BUILDING MCP SERVER%RESET%
call npm run build
if errorlevel 1 (
  echo.
  echo BUILD FAILED - see errors above.
  pause
  exit /b 1
)
echo.
echo %LIME%STEP 3 - STARTING SERVER%RESET%
powershell -NoProfile -Command "if (Get-NetTCPConnection -LocalPort 8787 -State Listen -ErrorAction SilentlyContinue) { Write-Host 'Server already running on 8787.' } else { Start-Process node -ArgumentList 'dist/server.js' -WorkingDirectory '%~dp0' -WindowStyle Hidden; Write-Host 'Server started.' }"
ping -n 3 127.0.0.1 >nul
echo loadstring(game:HttpGet("https://raw.githubusercontent.com/Code-Leafy/Roblox-MCP/main/roblox/bootstrapper.lua"))()|clip
echo %GREEN%  ============================================================%RESET%
echo %LIME%   SERVER RUNNING on port 8787.%RESET%
echo %GREEN%  ============================================================%RESET%
powershell -NoProfile -Command "$ErrorActionPreference='SilentlyContinue'; try { $local=[string]((Get-Content -Raw -LiteralPath '%~dp0package.json')|ConvertFrom-Json).version; $rel=Invoke-RestMethod -Uri 'https://api.github.com/repos/Code-Leafy/Roblox-MCP/releases/latest' -TimeoutSec 5 -Headers @{'User-Agent'='Roblox-MCP-START'}; $remote=([string]$rel.tag_name).TrimStart('v'); $lp=@($local.Split('.')|ForEach-Object{[int]$_}); $rp=@($remote.Split('.')|ForEach-Object{[int]$_}); if(($lp.Count -ne 3)-or($rp.Count -ne 3)){throw 'badver'}; $newer=$false; for($i=0;$i -lt 3;$i++){if($rp[$i]-gt $lp[$i]){$newer=$true;break};if($rp[$i]-lt $lp[$i]){break}}; if($newer){$e=[char]27; Write-Host ($e+'[1;93m  UPDATE AVAILABLE: Roblox-MCP '+$remote+' is out (you have '+$local+').'+$e+'[0m'); Write-Host '  Update: git pull, npm install, npm run build, then re-run START.bat (zip install: re-download from the releases page).'; Write-Host '  Releases: https://github.com/Code-Leafy/Roblox-MCP/releases - this window started the current version anyway.'} } catch { }"
echo.
echo %LIME%STEP 4 of 5 - IN YOUR ROBLOX EXECUTOR:%RESET%
echo  The one-line loader is already on your clipboard.
echo  Join a game, open your executor, press Ctrl+V, then Execute.
echo  Paste this once per game session - re-pasting is safe.
echo.
echo    Clipboard contents:
echo %GREEN_N%   loadstring(game:HttpGet("https://raw.githubusercontent.com/Code-Leafy/Roblox-MCP/main/roblox/bootstrapper.lua"))()%RESET%
echo.
echo %LIME%STEP 5 of 5 - IN YOUR AI CHAT, not your executor:%RESET%
echo  Copy the block below into your AI chat:
echo %GREEN%----- COPY FROM HERE -----%RESET%
echo I have Roblox-MCP installed in this folder - use it. START.bat already installed Node/deps and built the server. Add MCP config pointing at dist\server.js in this folder (see mcp.example.json). Restart your client, tell me to paste the clipboard one-liner into my executor and Execute once per game session, then call executor_status and executor_capabilities before using any tools.
echo %GREEN%----- COPY TO HERE -----%RESET%
echo.
echo  You can close this window now - the server keeps running
echo  in the background. Run STOP.bat to stop it.
pause
exit /b 0

:CheckNode
set "NODE_VER="
set "NODE_MAJOR="
where node >nul 2>&1
if errorlevel 1 exit /b 1
for /F "delims=" %%v in ('node -v 2^>nul') do set "NODE_VER=%%v"
if not defined NODE_VER exit /b 1
set "NODE_NOV=%NODE_VER:v=%"
for /F "tokens=1 delims=." %%m in ("%NODE_NOV%") do set "NODE_MAJOR=%%m"
if not defined NODE_MAJOR exit /b 1
powershell -NoProfile -Command "if ('%NODE_MAJOR%' -match '^[0-9]+$') { exit 0 } else { exit 1 }"
if errorlevel 1 exit /b 1
if %NODE_MAJOR% lss 22 exit /b 1
exit /b 0

:RefreshPath
echo Refreshing PATH from the registry...
for /F "delims=" %%p in ('powershell -NoProfile -Command "$m=[Environment]::GetEnvironmentVariable('Path','Machine'); $u=[Environment]::GetEnvironmentVariable('Path','User'); [Console]::Out.Write($m+';'+$u)"') do set "REG_PATH=%%p"
if defined REG_PATH set "PATH=%REG_PATH%;%PATH%"
exit /b 0
