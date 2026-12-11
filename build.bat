@echo off
setlocal EnableExtensions
cd /d "%~dp0"

if exist "C:\Dev\SDK\Node\npm.cmd" set "PATH=C:\Dev\SDK\Node;%PATH%"
if exist "%ProgramFiles%\nodejs\npm.cmd" set "PATH=%ProgramFiles%\nodejs;%PATH%"

where npm >nul 2>&1
if errorlevel 1 (
  echo npm was not found.
  echo Install Node.js, or add its folder to PATH, then run this script again.
  pause
  exit /b 1
)

call :kill_release_app
call :unlock_win_unpacked

echo.
echo Building icon, pages, and the Windows package...
call npm run dist
if errorlevel 1 (
  echo.
  echo Build failed once. Waiting and retrying packaging...
  call :kill_release_app
  call :unlock_win_unpacked
  timeout /t 3 /nobreak >nul
  call npm run dist
)
if errorlevel 1 (
  echo.
  echo Build failed. Close all M windows including Task Manager / tray, then run again.
  echo If release\win-unpacked\m.exe is still running, quit it first.
  pause
  exit /b 1
)

echo.
echo Done. Files are in the release folder:
echo   release\M-Setup-0.1.0-x64.exe
echo   release\M-0.1.0-x64.exe
echo.
pause
exit /b 0

:kill_release_app
echo Stopping M and unlocking release\win-unpacked ...
taskkill /F /IM m.exe >nul 2>&1
taskkill /F /IM M.exe >nul 2>&1
powershell -NoProfile -ExecutionPolicy Bypass -Command "$root = (Resolve-Path '%~dp0release\win-unpacked' -ErrorAction SilentlyContinue); if (-not $root) { exit 0 }; $p = $root.Path.TrimEnd('\'); Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object { $_.ExecutablePath -and ($_.ExecutablePath.StartsWith($p, [StringComparison]::OrdinalIgnoreCase) -or $_.ExecutablePath -ieq ($p + '\m.exe')) } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }"
exit /b 0

:unlock_win_unpacked
set "EXE=%~dp0release\win-unpacked\m.exe"
if not exist "%EXE%" exit /b 0
for /L %%i in (1,1,15) do (
  del /f /q "%EXE%" >nul 2>&1
  if not exist "%EXE%" exit /b 0
  timeout /t 1 /nobreak >nul
)
echo Could not delete release\win-unpacked\m.exe — close M, Explorer preview, or antivirus scan on that folder.
exit /b 0