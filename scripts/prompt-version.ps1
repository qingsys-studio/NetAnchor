# 提交和打包共用：读出 package.json 里的上一个版本，允许改成新的 X.Y.Z 再写回。
# 写回必须发生在 electron-builder 之前，FileVersion 和产物文件名都从这里取。
param(
  [Parameter(Mandatory = $true)]
  [string]$OutFile,
  [switch]$KeepCurrent
)

$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
$pkgPath = Join-Path $repo 'package.json'
$utf8 = New-Object System.Text.UTF8Encoding $false
$raw = [System.IO.File]::ReadAllText($pkgPath, $utf8)
$quote = [char]34
$versionPattern = '{0}version{0}\s*:\s*{0}([^{0}]+){0}' -f $quote
$match = [regex]::Match($raw, $versionPattern)
if (-not $match.Success) {
  Write-Error 'package.json 缺少 version'
  exit 1
}
$current = $match.Groups[1].Value

if ($KeepCurrent) {
  $chosen = $current
}
else {
  Write-Host "上一个版本: v$current"
  while ($true) {
    $typed = Read-Host "请输入版本号（X.Y.Z，直接回车保持 v$current）"
    $text = ''
    if ($null -ne $typed) { $text = ([string]$typed).Trim().TrimStart('v', 'V') }
    if ([string]::IsNullOrWhiteSpace($text)) {
      $chosen = $current
      break
    }
    if ($text -notmatch '^\d+\.\d+\.\d+$') {
      Write-Host '版本号必须是 X.Y.Z，例如 0.1.1'
      continue
    }
    $chosen = ([version]$text).ToString()
    break
  }
  if ($chosen -ne $current) {
    $quote = [char]34
    $pattern = '{0}version{0}\s*:\s*{0}[^{0}]*{0}' -f $quote
    $replacement = '{0}version{0}: {0}{1}{0}' -f $quote, $chosen
    $updated = [regex]::Replace($raw, $pattern, $replacement, 1)
    [System.IO.File]::WriteAllText($pkgPath, $updated, $utf8)
    Write-Host "已写入 package.json: v$chosen"
  }
}

[System.IO.File]::WriteAllText($OutFile, $chosen, $utf8)
Write-Host "本次版本: v$chosen"
exit 0
