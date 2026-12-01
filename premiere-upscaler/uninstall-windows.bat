@echo off
rem Faithful Upscale - removes the panel from Windows. Double-click to run.
set "DEST=%APPDATA%\Adobe\CEP\extensions\com.faithfulupscale.panel"
if exist "%DEST%" rmdir /s /q "%DEST%"
echo Faithful Upscale has been removed. Restart Premiere Pro.
pause
