[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)][string]$BackupPath,
  [Parameter(Mandatory = $true)][string]$CatalogPath
)

$ErrorActionPreference = 'Stop'

function Resolve-ExistingFile([string]$InputPath, [string]$Label) {
  $resolved = (Resolve-Path -LiteralPath $InputPath -ErrorAction Stop).ProviderPath
  if (-not (Test-Path -LiteralPath $resolved -PathType Leaf)) { throw "$Label 必须是现有文件：$resolved" }
  return [System.IO.Path]::GetFullPath($resolved)
}

$source = Resolve-ExistingFile $BackupPath '备份文件'
$target = Resolve-ExistingFile $CatalogPath '目标目录'
if ([string]::Equals($source, $target, [System.StringComparison]::OrdinalIgnoreCase)) {
  throw '备份文件和目标目录必须是不同文件。'
}

$backupBytes = [System.IO.File]::ReadAllBytes($source)
try { $catalog = ([System.Text.UTF8Encoding]::new($false, $true).GetString($backupBytes)).TrimStart([char]0xFEFF) | ConvertFrom-Json -ErrorAction Stop }
catch { throw "备份文件不是有效 JSON：$source" }
if ($null -eq $catalog -or $null -eq $catalog.models -or $catalog.models -isnot [array]) {
  throw "备份文件缺少 models 数组：$source"
}

$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$id = [guid]::NewGuid().ToString('N')
$currentBackup = "$target.before-restore-$stamp-$id.json"
$temp = "$target.restore-$id.tmp"

try {
  [System.IO.File]::WriteAllBytes($temp, $backupBytes)
  [System.IO.File]::Replace($temp, $target, $currentBackup, $true)
} finally {
  if (Test-Path -LiteralPath $temp) { Remove-Item -LiteralPath $temp -Force }
}

Write-Output "Catalog restored: $target"
Write-Output "Previous catalog backup: $currentBackup"
