@echo off
rem Faithful Upscale - installer for Windows. Double-click to run.
rem Copies the panel into your personal Adobe extensions folder and lets
rem Premiere Pro load it. Nothing outside your user account is changed.
setlocal
set "SRC=%~dp0extension"
set "DEST=%APPDATA%\Adobe\CEP\extensions\com.faithfulupscale.panel"

if not exist "%SRC%\CSXS\manifest.xml" (
  echo The "extension" folder is missing. Keep this installer next to it and try again.
  pause
  exit /b 1
)

if exist "%DEST%" rmdir /s /q "%DEST%"
xcopy "%SRC%" "%DEST%\" /e /i /q /y >nul
if errorlevel 1 (
  echo Copying failed.
  pause
  exit /b 1
)

rem Premiere only loads extensions that are not from the Adobe store when
rem this setting is on. It is set for every version of Adobe's extension system.
for %%v in (9 10 11 12 13 14 15 16) do (
  reg add "HKCU\Software\Adobe\CSXS.%%v" /v PlayerDebugMode /t REG_SZ /d 1 /f >nul
)

echo.
echo Faithful Upscale is installed.
echo.
echo   1. Close Premiere Pro if it is open, then start it again.
echo   2. Choose Window ^> Extensions ^> Faithful Upscale.
echo.
where ffmpeg >nul 2>nul
if errorlevel 1 (
  echo One more thing: ffmpeg was not found. The panel will show you how to get it.
  echo.
)
pause
