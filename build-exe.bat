@echo off
chcp 65001 >nul
echo off
cd /d "%~dp0"
setlocal EnableExtensions

rem 双击查看结果时暂停；参数里带 --nopause 时给自动化调用，不挂起
set "EXIT_CODE=0"
set "NO_PAUSE=0"
for %%A in (%*) do if /I "%%~A"=="--nopause" set "NO_PAUSE=1"

set "DIST_DIR=%~dp0dist"

rem 正在运行的程序会锁住 dist\win-unpacked 里的 exe
tasklist /FI "IMAGENAME eq NetAnchor.exe" /NH | findstr /I /C:"NetAnchor.exe" >nul
if not errorlevel 1 (
  set "FAIL_MSG=请先关闭正在运行的 NetAnchor 桌面程序后再执行打包更新"
  goto :fail
)
tasklist /FI "IMAGENAME eq sing-box.exe" /NH | findstr /I /C:"sing-box.exe" >nul
if not errorlevel 1 (
  set "FAIL_MSG=请先关闭正在运行的 NetAnchor 桌面程序后再执行打包更新"
  goto :fail
)

echo.
echo 正在执行 npm run build ...
call npm run build
if errorlevel 1 (
  set "FAIL_MSG=[错误] npm run build 失败，已中止打包。"
  goto :fail
)

echo.
echo 正在执行 electron-builder ...
call npx electron-builder --win --x64
if errorlevel 1 (
  set "FAIL_MSG=[错误] electron-builder 打包失败，已中止。"
  goto :fail
)

if not exist "%DIST_DIR%\NetAnchor.exe" (
  set "FAIL_MSG=[错误] 未生成 %DIST_DIR%\NetAnchor.exe。"
  goto :fail
)
if not exist "%DIST_DIR%\win-unpacked\runtime\bin\sing-box.exe" (
  set "FAIL_MSG=[错误] 安装包内缺少 sing-box.exe。"
  goto :fail
)

rem 交付物只留 dist\NetAnchor.exe。win-unpacked 是打包中间目录。
rmdir /s /q "%DIST_DIR%\win-unpacked" >nul 2>&1
del /q "%DIST_DIR%\*.yml" "%DIST_DIR%\*.yaml" "%DIST_DIR%\*.zip" "%DIST_DIR%\*.blockmap" >nul 2>&1

echo.
echo 程序: %DIST_DIR%\NetAnchor.exe
echo.
echo [完成] 打包成功。
goto :finish

:fail
set "HIGHLIGHT_MSG=%FAIL_MSG%"
powershell -NoProfile -Command "Write-Host $env:HIGHLIGHT_MSG -ForegroundColor Red"
set "EXIT_CODE=1"
goto :finish

:finish
if "%NO_PAUSE%"=="0" pause
exit /b %EXIT_CODE%
