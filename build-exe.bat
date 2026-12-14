@echo off
chcp 65001 >nul
echo off
cd /d "%~dp0"
setlocal EnableExtensions

rem 双击查看结果时暂停；参数里带 --nopause 时给自动化调用，不挂起
set "EXIT_CODE=0"
set "NO_PAUSE=0"
for %%A in (%*) do if /I "%%~A"=="--nopause" set "NO_PAUSE=1"

set "STAGE_DIR=D:\soft\_na-pack-stage"
set "DEPLOY_DIR=D:\soft\NetAnchor"

rem 覆盖部署前先确认桌面程序和 sidecar 都已退出，否则 exe 会被占用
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

rem 打包产物放到工作区外，避开编辑器对 dist 目录的文件锁
if exist "%STAGE_DIR%" (
  echo 正在清理暂存目录 %STAGE_DIR%
  attrib -r "%STAGE_DIR%\*" /s /d >nul 2>&1
  rmdir /s /q "%STAGE_DIR%"
  if exist "%STAGE_DIR%" (
    set "FAIL_MSG=[错误] 无法删除暂存目录 %STAGE_DIR%。请关闭占用该目录的程序后重试。"
    goto :fail
  )
)
mkdir "%STAGE_DIR%"
if errorlevel 1 (
  set "FAIL_MSG=[错误] 无法创建暂存目录 %STAGE_DIR%。"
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
call npx electron-builder --win --x64 --config.directories.output=D:/soft/_na-pack-stage
if errorlevel 1 (
  set "FAIL_MSG=[错误] electron-builder 打包失败，已中止。"
  goto :fail
)

if not exist "%STAGE_DIR%\win-unpacked\NetAnchor.exe" (
  set "FAIL_MSG=[错误] 缺少产物 %STAGE_DIR%\win-unpacked\NetAnchor.exe，已中止部署。"
  goto :fail
)
if not exist "%STAGE_DIR%\win-unpacked\runtime\bin\sing-box.exe" (
  set "FAIL_MSG=[错误] 缺少产物 %STAGE_DIR%\win-unpacked\runtime\bin\sing-box.exe，已中止部署。"
  goto :fail
)

if not exist "D:\" (
  set "FAIL_MSG=[错误] 未检测到 D: 盘，无法部署到 %DEPLOY_DIR%。"
  goto :fail
)

echo.
echo 正在无损部署到 %DEPLOY_DIR% ...
rem robocopy 退出码 0-7 都表示成功，只有大于等于 8 才是失败
robocopy "%STAGE_DIR%\win-unpacked" "%DEPLOY_DIR%" /E /XD db logs backups configs /NFL /NDL /NJH /NJS
set "RC=%errorlevel%"
if %RC% GEQ 8 (
  set "FAIL_MSG=[错误] 部署复制失败，robocopy 退出码 %RC%。"
  goto :fail
)

if not exist "%DEPLOY_DIR%\NetAnchor.exe" (
  set "FAIL_MSG=[错误] 部署后未找到 %DEPLOY_DIR%\NetAnchor.exe。"
  goto :fail
)

echo.
echo 部署路径: D:\soft\NetAnchor\NetAnchor.exe
echo 压缩包归档: D:\soft\_na-pack-stage\NetAnchor-0.1.0-win.zip
echo.
echo [完成] 打包并部署成功。
goto :finish

:fail
set "HIGHLIGHT_MSG=%FAIL_MSG%"
powershell -NoProfile -Command "Write-Host $env:HIGHLIGHT_MSG -ForegroundColor Red"
set "EXIT_CODE=1"
goto :finish

:finish
if "%NO_PAUSE%"=="0" pause
exit /b %EXIT_CODE%
