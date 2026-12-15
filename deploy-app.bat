@echo off
chcp 65001 >nul
cd /d "%~dp0"
setlocal EnableExtensions

set "EXIT_CODE=0"
set "NO_PAUSE=0"
for %%A in (%*) do if /I "%%~A"=="--nopause" set "NO_PAUSE=1"

echo 覆盖 D:\soft\NetAnchor\app
echo 保留 app\runtime\db、app\runtime\backups、app\runtime\logs
echo.

powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\deploy-app.ps1"
if errorlevel 1 (
  echo.
  powershell -NoProfile -Command "Write-Host '[错误] 部署失败，用户数据目录未删除。' -ForegroundColor Red"
  set "EXIT_CODE=1"
) else (
  echo.
  echo [完成] 程序文件已更新，数据库、备份和日志仍在原处。
)

if "%NO_PAUSE%"=="0" pause
exit /b %EXIT_CODE%
