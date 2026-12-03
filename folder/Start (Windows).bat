@echo off
rem Starts LanceroCRM from this folder and opens it in your browser. Keep this window open while you use it.
setlocal
title LanceroCRM
cd /d "%~dp0"
set "MPCRM_FOLDER=1"
set "MPCRM_DATA_DIR=%~dp0Data"
set "NODE=%~dp0Program\runtime\win-x64\node.exe"

:start
rem An update the CRM downloaded goes in now, while nothing in Program is running. The old Program is kept.
if not exist "Program-next\READY" goto run
if exist "Program-prev" rmdir /s /q "Program-prev"
move "Program" "Program-prev" >nul || goto run
move "Program-next" "Program" >nul || goto undoswap
ren "Program\READY" UPDATED
goto run
:undoswap
move "Program-prev" "Program" >nul

:run
if not exist "%NODE%" goto missing
"%NODE%" "%~dp0Program\app\dist\server\main.js"
set "CODE=%ERRORLEVEL%"
rem 76: restart (to install an update).
if "%CODE%"=="76" goto start
if "%CODE%"=="0" goto stopped
rem A new version that stopped with an error before it was up: put the one before it back.
if not exist "Program\UPDATED" goto stopped
if not exist "Program-prev" goto stopped
echo.
echo The new version didn't start. Going back to the version you had before.
if exist "Program-failed" rmdir /s /q "Program-failed"
move "Program" "Program-failed" >nul || goto stopped
move "Program-prev" "Program" >nul || goto stopped
type nul > "Program\ROLLED_BACK"
goto start

:missing
echo Can't find the CRM's program files in "%~dp0Program".
echo Unzip the whole LanceroCRM folder first, then double-click this file again.
pause
exit /b 1

:stopped
echo.
echo LanceroCRM has stopped. You can close this window.
pause
