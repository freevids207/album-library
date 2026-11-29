@echo off
title Album Library - start the site
cd /d "%~dp0site"

echo ============================================================
echo    Album Library - starting the site on this computer
echo ============================================================
echo.

where node >nul 2>nul
if errorlevel 1 (
  echo Node.js is not installed yet.
  echo.
  echo  1^) Go to  https://nodejs.org
  echo  2^) Download the big green LTS button and install it ^(Next, Next, Finish^)
  echo  3^) Double-click this file again
  echo.
  pause
  exit /b 1
)

if not exist node_modules (
  echo First start: downloading a helper program, one time only.
  echo This needs internet and takes about a minute...
  echo.
  call npm install --no-audit --no-fund
  if errorlevel 1 (
    echo.
    echo The download failed. Check the internet connection and try again.
    pause
    exit /b 1
  )
)

if not exist owner-private\super-master.json (
  echo This copy of the site has no owner account yet - you choose it now.
  echo.
  call npm run setup-owner
  if errorlevel 1 (
    echo.
    echo The owner account was not created, so the site was not started.
    pause
    exit /b 1
  )
  echo.
)

echo.
echo Opening the site in your browser at http://localhost:8788
echo Keep THIS window open while you use the site. Close it to stop the site.
echo.
start "" http://localhost:8788
call npx wrangler pages dev --port 8788

echo.
echo The site has stopped.
pause
