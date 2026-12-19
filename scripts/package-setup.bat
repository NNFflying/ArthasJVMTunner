@echo off
setlocal

powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -File "%~dp0package-setup.ps1"
set "RESULT=%ERRORLEVEL%"
echo.
if not "%RESULT%"=="0" (
  echo Packaging failed. Review the messages above.
) else (
  echo Packaging completed successfully.
)
pause
exit /b %RESULT%
