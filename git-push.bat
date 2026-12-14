@echo off
chcp 65001 >nul
echo off
cd /d "%~dp0"
setlocal EnableExtensions

rem 双击查看结果时暂停；参数里带 --nopause 时给自动化调用，不挂起
set "EXIT_CODE=0"
set "NO_PAUSE=0"
for %%A in (%*) do if /I "%%~A"=="--nopause" set "NO_PAUSE=1"

set "STATUS_FILE=%TEMP%\netanchor-git-status.txt"
set "GATE_FILE=%TEMP%\netanchor-git-gate.txt"
if exist "%STATUS_FILE%" del /q "%STATUS_FILE%"
if exist "%GATE_FILE%" del /q "%GATE_FILE%"

git rev-parse --is-inside-work-tree >nul 2>&1
if errorlevel 1 (
  set "FAIL_MSG=[错误] 当前目录不是 Git 仓库，无法提交。"
  goto :fail
)

git remote get-url origin >nul 2>&1
if errorlevel 1 (
  set "FAIL_MSG=[错误] 未配置 origin 远程仓库。请先添加 origin 后再运行本脚本。"
  goto :fail
)

rem 一次取出完整文件列表再匹配。逐行 echo 进 findstr 会在命令回显打开时把每个源码文件刷满屏幕。
rem -uall 必须保留：未跟踪目录默认折叠成目录名，netanchor.db 不会出现在列表里。
git status --porcelain -uall > "%STATUS_FILE%"
if errorlevel 1 (
  set "FAIL_MSG=[错误] 无法读取待提交列表，已中止。"
  goto :fail
)

findstr /I /C:"netanchor.db" /C:"active_config.json" /C:"sing-box.exe" "%STATUS_FILE%" > "%GATE_FILE%"
if not errorlevel 1 (
  echo [拦截] 待提交列表包含敏感文件：
  type "%GATE_FILE%"
  set "FAIL_MSG=[错误] 安全门禁未通过，已中止提交。待提交路径包含 netanchor.db、active_config.json 或 sing-box.exe。"
  goto :fail
)

rem 版本号先写入 package.json，再判断工作区是否还有改动。只改版本时也要能提交。
set "VER_FILE=%TEMP%\netanchor-version.txt"
if exist "%VER_FILE%" del /q "%VER_FILE%"
if "%NO_PAUSE%"=="1" (
  powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\prompt-version.ps1" -KeepCurrent -OutFile "%VER_FILE%"
) else (
  echo.
  echo 安全检查已通过。
  powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\prompt-version.ps1" -OutFile "%VER_FILE%"
)
if errorlevel 1 (
  set "FAIL_MSG=[错误] 版本号未确认，已中止。"
  goto :fail
)
set "APP_VERSION="
set /p APP_VERSION=<"%VER_FILE%"
if not defined APP_VERSION (
  set "FAIL_MSG=[错误] 没有读到版本号，已中止。"
  goto :fail
)

git status --porcelain -uall > "%STATUS_FILE%"
if errorlevel 1 (
  set "FAIL_MSG=[错误] 无法读取待提交列表，已中止。"
  goto :fail
)
findstr /R "." "%STATUS_FILE%" >nul
if errorlevel 1 (
  echo 当前工作区干净，无需提交
  goto :finish
)

if "%NO_PAUSE%"=="1" (
  if "%~1"=="" (
    set "COMMIT_MSG=v%APP_VERSION%"
  ) else if /I "%~1"=="--nopause" (
    set "COMMIT_MSG=v%APP_VERSION%"
  ) else (
    set "COMMIT_MSG=%~1"
  )
) else (
  echo.
  set "COMMIT_MSG="
  set /p "COMMIT_MSG=请输入提交说明（直接回车使用 v%APP_VERSION%）: "
)
if not defined COMMIT_MSG set "COMMIT_MSG=v%APP_VERSION%"
if "%COMMIT_MSG%"=="" set "COMMIT_MSG=v%APP_VERSION%"

echo.
echo 提交说明: %COMMIT_MSG%
echo.

git add -A
if errorlevel 1 (
  set "FAIL_MSG=[错误] git add 失败，已中止。"
  goto :fail
)

git commit -m "%COMMIT_MSG%"
if errorlevel 1 (
  set "FAIL_MSG=[错误] git commit 失败，已中止。"
  goto :fail
)

git push origin HEAD
if errorlevel 1 (
  set "FAIL_MSG=[错误] git push 失败，已中止。"
  goto :fail
)

echo.
echo [完成] 已提交并推送到 origin。
goto :finish

:fail
set "HIGHLIGHT_MSG=%FAIL_MSG%"
powershell -NoProfile -Command "Write-Host $env:HIGHLIGHT_MSG -ForegroundColor Red"
set "EXIT_CODE=1"
goto :finish

:finish
if exist "%STATUS_FILE%" del /q "%STATUS_FILE%"
if exist "%GATE_FILE%" del /q "%GATE_FILE%"
if exist "%VER_FILE%" del /q "%VER_FILE%"
if "%NO_PAUSE%"=="0" pause
exit /b %EXIT_CODE%
