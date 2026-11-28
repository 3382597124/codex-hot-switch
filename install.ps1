# Codex Hot Switch - One-Line Windows Installer & Auto-Deployer
# Usage:
#   irm https://github.com/<owner>/<repo>/releases/latest/download/install.ps1 | iex

$ErrorActionPreference = 'Stop'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$Repo = if ($env:CODEX_HOTSWITCH_REPO) { $env:CODEX_HOTSWITCH_REPO } else { '3382597124/codex-hot-switch' }
$InstallDir = if ($env:CODEX_HOTSWITCH_DIR) {
  [System.IO.Path]::GetFullPath($env:CODEX_HOTSWITCH_DIR)
} else {
  Join-Path $env:LOCALAPPDATA 'CodexHotSwitch'
}
$ZipUrl = if ($env:CODEX_HOTSWITCH_ZIP_URL) {
  $env:CODEX_HOTSWITCH_ZIP_URL
} else {
  "https://github.com/$Repo/releases/latest/download/CodexHotSwitch-Portable.zip"
}

Write-Host ''
Write-Host '==================================================' -ForegroundColor Cyan
Write-Host '  Installing Codex Hot Switch (One-Click Deploy)  ' -ForegroundColor Cyan
Write-Host '==================================================' -ForegroundColor Cyan
Write-Host "Target Directory : $InstallDir" -ForegroundColor Gray
Write-Host "Download Package : $ZipUrl" -ForegroundColor Gray
Write-Host ''

$tmpRoot = Join-Path ([System.IO.Path]::GetTempPath()) ('codex-hotswitch-install-' + [guid]::NewGuid().ToString('N'))
$zipFile = Join-Path $tmpRoot 'CodexHotSwitch-Portable.zip'
$extractDir = Join-Path $tmpRoot 'extracted'

try {
  New-Item -ItemType Directory -Force -Path $tmpRoot | Out-Null
  New-Item -ItemType Directory -Force -Path $extractDir | Out-Null

  $ProgressPreference = 'SilentlyContinue'
  Invoke-WebRequest -UseBasicParsing -Uri $ZipUrl -OutFile $zipFile -TimeoutSec 120

  if (-not $env:CODEX_HOTSWITCH_ZIP_URL) {
    $sumsUrl = "https://github.com/$Repo/releases/latest/download/SHA256SUMS.txt"
    $expectedHash = ''
    try {
      $sumsText = [string](Invoke-RestMethod -Uri $sumsUrl -TimeoutSec 15)
      if ($sumsText -match '(?m)^([a-fA-F0-9]{64})\s+CodexHotSwitch-Portable\.zip\b') {
        $expectedHash = $Matches[1].ToLowerInvariant()
      }
    } catch {}
    if ($expectedHash) {
      $sha = [System.Security.Cryptography.SHA256]::Create()
      $stream = [System.IO.File]::OpenRead($zipFile)
      try {
        $actualHash = [BitConverter]::ToString($sha.ComputeHash($stream)).Replace('-', '').ToLowerInvariant()
      } finally {
        $stream.Dispose()
        $sha.Dispose()
      }
      if ($actualHash -ne $expectedHash) {
        throw "Downloaded zip SHA-256 mismatch ($actualHash != $expectedHash)."
      }
      Write-Host "Verified SHA-256: $actualHash" -ForegroundColor DarkGray
    }
  }

  Expand-Archive -LiteralPath $zipFile -DestinationPath $extractDir -Force

  New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null
  New-Item -ItemType Directory -Force -Path (Join-Path $InstallDir 'data') | Out-Null

  # Copy all application files while preserving any existing user routes in data\.
  foreach ($item in Get-ChildItem -LiteralPath $extractDir -Force) {
    if ($item.Name -ieq 'data') { continue }
    $dest = Join-Path $InstallDir $item.Name
    if ($item.PSIsContainer) {
      Copy-Item -LiteralPath $item.FullName -Destination $dest -Recurse -Force
    } else {
      Copy-Item -LiteralPath $item.FullName -Destination $dest -Force
    }
  }

  # Create Desktop & Start Menu shortcuts (100% ASCII-safe over irm | iex).
  $cnLauncher = "$([char]0x53CC)$([char]0x51FB)$([char]0x542F)$([char]0x52A8)Codex$([char]0x70ED)$([char]0x5207)$([char]0x6362).cmd"
  $cmdPath = Join-Path $InstallDir $cnLauncher
  if (-not (Test-Path -LiteralPath $cmdPath -PathType Leaf)) {
    $cmdPath = Join-Path $InstallDir 'launch-app.ps1'
  }
  $wsh = New-Object -ComObject WScript.Shell
  foreach ($shortcutDir in @(
    [Environment]::GetFolderPath('Desktop'),
    (Join-Path ([Environment]::GetFolderPath('Programs')) 'Codex Hot Switch')
  )) {
    if (-not $shortcutDir) { continue }
    New-Item -ItemType Directory -Force -Path $shortcutDir | Out-Null
    $lnk = $wsh.CreateShortcut((Join-Path $shortcutDir 'Codex Hot Switch.lnk'))
    $lnk.TargetPath = $cmdPath
    $lnk.WorkingDirectory = $InstallDir
    $lnk.Description = 'Open Codex Hot Switch Console'
    $lnk.Save()
  }

  Write-Host 'Package deployed and Desktop shortcut created!' -ForegroundColor Green

  if ($env:CODEX_HOTSWITCH_NO_LAUNCH -ne '1') {
    $powershellExe = Join-Path $env:WINDIR 'System32\WindowsPowerShell\v1.0\powershell.exe'
    & $powershellExe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $InstallDir 'launch-app.ps1')
  }
} finally {
  Remove-Item -LiteralPath $tmpRoot -Recurse -Force -ErrorAction SilentlyContinue
}
