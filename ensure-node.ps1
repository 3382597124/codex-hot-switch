[CmdletBinding()]
param(
  [string]$ProjectRoot = '',
  [switch]$AutoDownload
)

$ErrorActionPreference = 'Stop'
if ([string]::IsNullOrWhiteSpace($ProjectRoot)) {
  $ProjectRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
}
$ProjectRoot = [System.IO.Path]::GetFullPath($ProjectRoot)
$runtimeDir = Join-Path $ProjectRoot 'runtime'

function Get-TargetWindowsArch {
  $arch = [string]$env:PROCESSOR_ARCHITEW6432
  if ([string]::IsNullOrWhiteSpace($arch)) { $arch = [string]$env:PROCESSOR_ARCHITECTURE }
  if ($arch -match '(?i)arm64') { return 'arm64' }
  return 'x64'
}

$TargetArch = Get-TargetWindowsArch

# Pinned official Node.js v22 LTS Windows fallback (verified against nodejs.org SHASUMS256.txt).
$FallbackNodeVersion = 'v22.23.5'
$FallbackZipName = "node-$FallbackNodeVersion-win-$TargetArch.zip"
$FallbackSha256 = if ($TargetArch -eq 'arm64') { '' } else { '4a191082e9706866830379d577d2cc8a50c776fcd9436a8d061b063ed0d9a0e3' }

function Test-NodeBinary([string]$ExePath) {
  if ([string]::IsNullOrWhiteSpace($ExePath) -or -not (Test-Path -LiteralPath $ExePath -PathType Leaf)) {
    return $null
  }
  try {
    $verRaw = & $ExePath -p "process.versions.node" 2>$null
    if ($LASTEXITCODE -ne 0 -or -not $verRaw) { return $null }
    $verText = ([string]$verRaw).Trim()
    $parts = $verText.Split('.')
    if ($parts.Count -lt 2) { return $null }
    $major = [int]$parts[0]
    $minor = [int]$parts[1]
    if ($major -gt 20 -or ($major -eq 20 -and $minor -ge 3)) {
      return [pscustomobject]@{ Path = [System.IO.Path]::GetFullPath($ExePath); Version = $verText }
    }
  } catch {}
  return $null
}

function Find-ExistingNode {
  $candidates = New-Object System.Collections.Generic.List[string]
  [void]$candidates.Add((Join-Path $runtimeDir 'node.exe'))
  [void]$candidates.Add((Join-Path $runtimeDir "node-win-$TargetArch\node.exe"))
  [void]$candidates.Add((Join-Path $runtimeDir 'node-win-x64\node.exe'))

  try {
    $cmd = Get-Command node.exe -ErrorAction SilentlyContinue
    if ($cmd -and $cmd.Source) { [void]$candidates.Add($cmd.Source) }
  } catch {}

  foreach ($extra in @(
    (Join-Path $env:ProgramFiles 'nodejs\node.exe'),
    (Join-Path ${env:ProgramFiles(x86)} 'nodejs\node.exe'),
    (Join-Path $env:LOCALAPPDATA 'Programs\nodejs\node.exe'),
    (Join-Path $env:APPDATA 'nvm\current\node.exe'),
    'D:\node.exe',
    'D:\nodejs\node.exe'
  )) {
    if ($extra) { [void]$candidates.Add($extra) }
  }

  $seen = @{}
  foreach ($candidate in $candidates) {
    if ([string]::IsNullOrWhiteSpace($candidate)) { continue }
    try { $full = [System.IO.Path]::GetFullPath($candidate) } catch { continue }
    if ($seen.ContainsKey($full.ToLowerInvariant())) { continue }
    $seen[$full.ToLowerInvariant()] = $true
    $ok = Test-NodeBinary $full
    if ($ok) { return $ok }
  }
  return $null
}

function Get-FileSha256Hex([string]$Path) {
  $sha = [System.Security.Cryptography.SHA256]::Create()
  $stream = [System.IO.File]::OpenRead($Path)
  try {
    return ([BitConverter]::ToString($sha.ComputeHash($stream)).Replace('-', '').ToLowerInvariant())
  } finally {
    $stream.Dispose()
    $sha.Dispose()
  }
}

function Resolve-PortableNodeRelease {
  [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
  $pattern = "^([a-fA-F0-9]{64})\s+(node-(v22\.\d+\.\d+)-win-$([regex]::Escape($TargetArch))\.zip)$"
  foreach ($sumsUrl in @(
    'https://nodejs.org/dist/latest-v22.x/SHASUMS256.txt',
    'https://npmmirror.com/mirrors/node/latest-v22.x/SHASUMS256.txt'
  )) {
    try {
      $resp = Invoke-WebRequest -UseBasicParsing -Uri $sumsUrl -TimeoutSec 10
      foreach ($line in ($resp.Content -split "`r?`n")) {
        if ($line -match $pattern) {
          return [pscustomobject]@{
            Version = $Matches[3]
            ZipName = $Matches[2]
            Sha256 = $Matches[1].ToLowerInvariant()
          }
        }
      }
    } catch {}
  }
  return [pscustomobject]@{
    Version = $FallbackNodeVersion
    ZipName = $FallbackZipName
    Sha256 = $FallbackSha256
  }
}

function Install-PortableNode {
  New-Item -ItemType Directory -Force -Path $runtimeDir | Out-Null
  $targetExe = Join-Path $runtimeDir 'node.exe'
  $release = Resolve-PortableNodeRelease
  $tmpRoot = Join-Path ([System.IO.Path]::GetTempPath()) ('codex-hotswitch-node-' + [guid]::NewGuid().ToString('N'))
  New-Item -ItemType Directory -Force -Path $tmpRoot | Out-Null
  $zipPath = Join-Path $tmpRoot $release.ZipName
  $extractDir = Join-Path $tmpRoot 'extract'

  try {
    $urls = @(
      "https://npmmirror.com/mirrors/node/$($release.Version)/$($release.ZipName)",
      "https://nodejs.org/dist/$($release.Version)/$($release.ZipName)"
    )
    $downloaded = $false
    $lastErr = ''
    foreach ($url in $urls) {
      try {
        $ProgressPreference = 'SilentlyContinue'
        Invoke-WebRequest -UseBasicParsing -Uri $url -OutFile $zipPath -TimeoutSec 180
        $actualSha = Get-FileSha256Hex $zipPath
        if ($actualSha -ne $release.Sha256) {
          Remove-Item -LiteralPath $zipPath -Force -ErrorAction SilentlyContinue
          throw "Node.js zip SHA-256 mismatch ($actualSha != $($release.Sha256))"
        }
        $downloaded = $true
        break
      } catch {
        $lastErr = $_.Exception.Message
      }
    }
    if (-not $downloaded) {
      throw "Failed to auto-download portable Node.js: $lastErr"
    }

    Expand-Archive -LiteralPath $zipPath -DestinationPath $extractDir -Force
    $extractedNode = Get-ChildItem -LiteralPath $extractDir -Recurse -Filter 'node.exe' | Select-Object -First 1
    if (-not $extractedNode) {
      throw 'node.exe was not found after extracting portable Node.js archive.'
    }
    Copy-Item -LiteralPath $extractedNode.FullName -Destination $targetExe -Force
    $verified = Test-NodeBinary $targetExe
    if (-not $verified) {
      throw 'Downloaded portable node.exe failed version self-check.'
    }
    return $verified
  } finally {
    Remove-Item -LiteralPath $tmpRoot -Recurse -Force -ErrorAction SilentlyContinue
  }
}

$found = Find-ExistingNode
if (-not $found -and $AutoDownload) {
  $found = Install-PortableNode
}
if (-not $found) {
  throw 'Node.js (>=20.3) not found. Launch via double-click script to auto-download portable Node.js, or install Node.js 20+.'
}

Write-Output $found.Path
