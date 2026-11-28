[CmdletBinding()]
param(
  [switch]$Remove
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$vbsPath = Join-Path $root 'gui-start.vbs'
$desktop = [Environment]::GetFolderPath('Desktop')
$startMenu = Join-Path ([Environment]::GetFolderPath('Programs')) 'Codex 热切换'
$desktopShortcutPath = Join-Path $desktop 'Codex 热切换一键启动.lnk'
$menuShortcutPath = Join-Path $startMenu 'Codex 热切换一键启动.lnk'

if ($Remove) {
  Remove-Item -LiteralPath $desktopShortcutPath -Force -ErrorAction SilentlyContinue
  Remove-Item -LiteralPath $menuShortcutPath -Force -ErrorAction SilentlyContinue
  Remove-Item -LiteralPath $startMenu -Force -Recurse -ErrorAction SilentlyContinue
  Write-Host 'Removed Codex Hot Switch launcher shortcuts.'
  exit 0
}

if (-not (Test-Path -LiteralPath $vbsPath -PathType Leaf)) {
  throw "Launcher script not found: $vbsPath"
}

New-Item -ItemType Directory -Force -Path $startMenu | Out-Null
$wscriptPath = Join-Path $env:WINDIR 'System32\wscript.exe'
$shell = New-Object -ComObject WScript.Shell

function New-LauncherShortcut([string]$Path) {
  $shortcut = $shell.CreateShortcut($Path)
  $shortcut.TargetPath = $wscriptPath
  $shortcut.Arguments = '"' + $vbsPath + '"'
  $shortcut.WorkingDirectory = $root
  $shortcut.Description = '启动 Codex 热切换当前项目管理窗体'
  $shortcut.WindowStyle = 1
  $shortcut.Save()
}

New-LauncherShortcut $desktopShortcutPath
New-LauncherShortcut $menuShortcutPath
Write-Host "Desktop launcher: $desktopShortcutPath"
Write-Host "Start menu launcher: $menuShortcutPath"
