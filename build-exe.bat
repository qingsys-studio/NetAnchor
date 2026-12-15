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

set "VER_FILE=%TEMP%\netanchor-version.txt"
if exist "%VER_FILE%" del /q "%VER_FILE%"
echo.
if "%NO_PAUSE%"=="1" (
  powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\prompt-version.ps1" -KeepCurrent -OutFile "%VER_FILE%"
) else (
  powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\prompt-version.ps1" -OutFile "%VER_FILE%"
)
if errorlevel 1 (
  set "FAIL_MSG=[错误] 版本号未确认，已中止打包。"
  goto :fail
)
set "APP_VERSION="
set /p APP_VERSION=<"%VER_FILE%"
if not defined APP_VERSION (
  set "FAIL_MSG=[错误] 没有读到版本号，已中止打包。"
  goto :fail
)
echo.
echo 打包版本: v%APP_VERSION%

rem makensis 直接覆盖已有安装包。文件被资源管理器预览、杀毒或上次安装程序占用时，
rem 编译器会非零退出，控制台只剩一长段 spawn 堆栈，真正原因在堆栈上面。
set "OUT_EXE=%DIST_DIR%\NetAnchor-Setup-%APP_VERSION%.exe"
if exist "%OUT_EXE%" (
  del /f /q "%OUT_EXE%" >nul 2>&1
  if exist "%OUT_EXE%" (
    set "FAIL_MSG=[错误] 无法覆盖 %OUT_EXE%。请先关闭正在打开的安装包、资源管理器预览窗口，或等杀毒扫描结束后再试。"
    goto :fail
  )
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
  echo.
  echo 请向上翻看以 ⨯ 开头的几行，那是 NSIS 编译器的原始错误，不是下面的 spawn 堆栈。
  set "FAIL_MSG=[错误] electron-builder 打包失败，已中止。"
  goto :fail
)

if not exist "%OUT_EXE%" (
  set "FAIL_MSG=[错误] 未生成 %OUT_EXE%。"
  goto :fail
)
if not exist "%DIST_DIR%\win-unpacked\runtime\bin\sing-box.exe" (
  set "FAIL_MSG=[错误] 安装包内缺少 sing-box.exe。"
  goto :fail
)
if not exist "%DIST_DIR%\win-unpacked\resources\icon.ico" (
  set "FAIL_MSG=[错误] 安装包内缺少 icon.ico。"
  goto :fail
)

rem 安装目录已存在时，用复制覆盖程序文件，跳过用户数据。
rem 必须在删除 win-unpacked 之前做，否则没有可复制的源目录。
if exist "D:\soft\NetAnchor\app\NetAnchor.exe" (
  echo.
  echo 正在更新 D:\soft\NetAnchor\app
  echo 保留 app\runtime\db、app\runtime\backups、app\runtime\logs
  call "%~dp0deploy-app.bat" --nopause
  if errorlevel 1 (
    set "FAIL_MSG=[错误] 覆盖 D:\soft\NetAnchor\app 失败，已保留 dist\win-unpacked 供重试。"
    goto :fail
  )
)

rem 交付物只留安装包。win-unpacked 是打包中间目录，旧的免安装 exe 不能再留下。
rmdir /s /q "%DIST_DIR%\win-unpacked" >nul 2>&1
del /q "%DIST_DIR%\*.yml" "%DIST_DIR%\*.yaml" "%DIST_DIR%\*.zip" "%DIST_DIR%\*.blockmap" >nul 2>&1
if exist "%DIST_DIR%\NetAnchor.exe" del /q "%DIST_DIR%\NetAnchor.exe" >nul 2>&1
for %%F in ("%DIST_DIR%\NetAnchor-*.exe") do (
  echo %%~nxF | findstr /I /B /C:"NetAnchor-Setup-" >nul
  if errorlevel 1 del /q "%%F" >nul 2>&1
)

echo.
echo 安装包: %OUT_EXE%
echo 双击后选择安装目录。
echo.
echo [完成] 打包成功。
goto :finish

:fail
set "HIGHLIGHT_MSG=%FAIL_MSG%"
powershell -NoProfile -Command "Write-Host $env:HIGHLIGHT_MSG -ForegroundColor Red"
set "EXIT_CODE=1"
goto :finish

:finish
if exist "%VER_FILE%" del /q "%VER_FILE%"
if "%NO_PAUSE%"=="0" pause
exit /b %EXIT_CODE%
