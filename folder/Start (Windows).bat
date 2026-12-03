@echo off
rem Starts LanceroCRM from this folder and opens it in your browser. Keep this window open while you use it.
setlocal
title LanceroCRM
cd /d "%~dp0"
set "MPCRM_FOLDER=1"
set "MPCRM_DATA_DIR=%~dp0Data"
set "NODE=%~dp0Program\runtime\win-x64\node.exe"
if not exist "%NODE%" (
  echo Can't find the CRM's program files in "%~dp0Program".
  echo Unzip the whole LanceroCRM folder first, then double-click this file again.
  pause
  exit /b 1
)
"%NODE%" "%~dp0Program\app\dist\server\main.js"
echo.
echo LanceroCRM has stopped. You can close this window.
pause
