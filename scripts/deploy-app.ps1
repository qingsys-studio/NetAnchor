# 把 win-unpacked 覆盖到安装目录，但不动用户数据。
# /E 只覆盖同名程序文件，不用 /MIR，避免删掉目标里多出来的运行时文件。
param(
  [string]$Source = (Join-Path $PSScriptRoot '..\dist\win-unpacked'),
  [string]$Dest = 'D:\soft\NetAnchor\app'
)

$ErrorActionPreference = 'Stop'
$Source = [System.IO.Path]::GetFullPath($Source)
$Dest = [System.IO.Path]::GetFullPath($Dest)

if (-not (Test-Path (Join-Path $Source 'NetAnchor.exe'))) {
  Write-Error "未找到 $Source\NetAnchor.exe。请先完成 electron-builder，且不要提前删除 dist\win-unpacked。"
  exit 1
}

New-Item -ItemType Directory -Force -Path $Dest | Out-Null

$exclude = @(
  (Join-Path $Dest 'runtime\db'),
  (Join-Path $Dest 'runtime\backups'),
  (Join-Path $Dest 'runtime\logs')
)

& robocopy $Source $Dest /E /R:2 /W:1 /NFL /NDL /NP /XD $exclude[0] $exclude[1] $exclude[2]
$code = $LASTEXITCODE
if ($code -ge 8) {
  Write-Error "robocopy 失败，退出码 $code。目标目录里的数据库、备份和日志未作删除。"
  exit 1
}

Write-Output "已更新 $Dest"
Write-Output "已保留 runtime\db、runtime\backups、runtime\logs"
exit 0
