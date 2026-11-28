[CmdletBinding()]
param(
  [string]$CodexHome = $env:CODEX_HOME,
  [string]$BackupDirectory
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
if ([string]::IsNullOrWhiteSpace($CodexHome)) { $CodexHome = Join-Path $env:USERPROFILE '.codex' }
$CodexHome = [System.IO.Path]::GetFullPath($CodexHome)
$mainPath = Join-Path $CodexHome 'config.toml'
$markerPath = Join-Path $CodexHome 'active-profile.txt'
$profilesPath = Join-Path $CodexHome 'profiles'
if ([string]::IsNullOrWhiteSpace($BackupDirectory)) { $BackupDirectory = Join-Path $root 'data\codex-config-backups' }
$localRoutingOwnershipPath = Join-Path $root 'data\local-routing.enabled'

function Get-TopLevelValue([string]$Content, [string]$Key) {
  $sectionStarted = $false
  $pattern = '^\s*' + [regex]::Escape($Key) + '\s*=\s*"([^"]*)"'
  foreach ($line in [regex]::Split($Content, "`r`n|`n")) {
    if ($line -match '^\s*\[') { $sectionStarted = $true }
    if (-not $sectionStarted -and $line -match $pattern) { return $Matches[1] }
  }
  return ''
}

function Get-ProviderBaseUrl([string]$Content, [string]$Provider) {
  $escaped = [regex]::Escape($Provider)
  $inside = $false
  foreach ($line in [regex]::Split($Content, "`r`n|`n")) {
    if ($line -match ('^\s*\[model_providers\.' + $escaped + '\]\s*(?:#.*)?$')) { $inside = $true; continue }
    if ($inside -and $line -match '^\s*\[') { break }
    if ($inside -and $line -match '^\s*base_url\s*=\s*"([^"]*)"') { return $Matches[1] }
  }
  return ''
}

function Get-ProviderBlock([string]$Content, [string]$Provider) {
  $escaped = [regex]::Escape($Provider)
  $lines = [regex]::Split($Content, "`r`n|`n")
  $block = New-Object System.Collections.Generic.List[string]
  $inside = $false
  foreach ($line in $lines) {
    if ($line -match ('^\s*\[model_providers\.' + $escaped + '\]\s*(?:#.*)?$')) {
      $inside = $true
      [void]$block.Add($line)
      continue
    }
    if ($inside -and $line -match '^\s*\[') { break }
    if ($inside) { [void]$block.Add($line) }
  }
  while ($block.Count -gt 0 -and [string]::IsNullOrWhiteSpace($block[$block.Count - 1])) {
    $block.RemoveAt($block.Count - 1)
  }
  return @($block)
}

function Set-ProviderBlock([string]$Content, [string]$Provider, [string[]]$ProviderBlock) {
  if (-not $ProviderBlock -or $ProviderBlock.Count -eq 0) { throw "Provider block is empty: $Provider" }
  $newline = if ($Content.Contains("`r`n")) { "`r`n" } else { "`n" }
  $lines = [regex]::Split($Content, "`r`n|`n")
  $escaped = [regex]::Escape($Provider)
  $out = New-Object System.Collections.Generic.List[string]
  $inside = $false
  $replaced = $false
  foreach ($line in $lines) {
    if (-not $inside -and $line -match ('^\s*\[model_providers\.' + $escaped + '\]\s*(?:#.*)?$')) {
      foreach ($blockLine in $ProviderBlock) { [void]$out.Add($blockLine) }
      $inside = $true
      $replaced = $true
      continue
    }
    if ($inside) {
      if ($line -match '^\s*\[') {
        $inside = $false
        [void]$out.Add($line)
      }
      continue
    }
    [void]$out.Add($line)
  }
  if (-not $replaced) {
    while ($out.Count -gt 0 -and [string]::IsNullOrWhiteSpace($out[$out.Count - 1])) {
      $out.RemoveAt($out.Count - 1)
    }
    [void]$out.Add('')
    foreach ($blockLine in $ProviderBlock) { [void]$out.Add($blockLine) }
    [void]$out.Add('')
  }
  return ($out -join $newline)
}

function Escape-TomlBasic([string]$Value) {
  return $Value.Replace('\', '\\').Replace('"', '\"')
}

function Set-TopLevelString([string]$Content, [string]$Key, [string]$Value) {
  $newline = if ($Content.Contains("`r`n")) { "`r`n" } else { "`n" }
  $lines = [regex]::Split($Content, "`r`n|`n")
  $out = New-Object System.Collections.Generic.List[string]
  $sectionStarted = $false
  $found = $false
  $pattern = '^\s*' + [regex]::Escape($Key) + '\s*='
  foreach ($line in $lines) {
    if ($line -match '^\s*\[') { $sectionStarted = $true }
    if (-not $sectionStarted -and $line -match $pattern) {
      [void]$out.Add(('{0} = "{1}"' -f $Key, (Escape-TomlBasic $Value)))
      $found = $true
    } else {
      [void]$out.Add($line)
    }
  }
  if (-not $found) {
    $out.Insert(0, ('{0} = "{1}"' -f $Key, (Escape-TomlBasic $Value)))
  }
  return ($out -join $newline)
}

function Write-AtomicUtf8([string]$Path, [string]$Content) {
  $tmp = "$Path.restore-$PID.tmp"
  $encoding = New-Object System.Text.UTF8Encoding($false)
  try {
    [System.IO.File]::WriteAllText($tmp, $Content, $encoding)
    Move-Item -LiteralPath $tmp -Destination $Path -Force
  } finally {
    if (Test-Path -LiteralPath $tmp -PathType Leaf) { Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue }
  }
}

if (-not (Test-Path -LiteralPath $mainPath -PathType Leaf)) { throw "Codex config not found: $mainPath" }
if (-not (Test-Path -LiteralPath $markerPath -PathType Leaf)) { throw 'active-profile.txt not found; refusing to guess the active profile.' }
$profileName = (Get-Content -LiteralPath $markerPath -Raw).Trim()
if ($profileName -notmatch '^[A-Za-z0-9._-]+$') { throw 'active-profile.txt contains an invalid profile name.' }
$profilePath = Join-Path $profilesPath "$profileName.toml"
if (-not (Test-Path -LiteralPath $profilePath -PathType Leaf)) { throw "Active profile not found: $profilePath" }

$main = [System.IO.File]::ReadAllText($mainPath)
$provider = Get-TopLevelValue $main 'model_provider'
$providerBaseUrl = Get-ProviderBaseUrl $main $provider
if (-not $provider -or $provider -ieq 'OpenAI' -or -not $providerBaseUrl -or $providerBaseUrl -match '^http://127\.0\.0\.1:17890(?:/|$)') {
  # Local routing owns the top-level provider while enabled. Cockpit keeps its
  # provider definition in the same config, so recover that explicit external
  # block instead of requiring Cockpit to win a config race first.
  foreach ($candidate in 'codex_local_access', 'custom') {
    $candidateBaseUrl = Get-ProviderBaseUrl $main $candidate
    if ($candidateBaseUrl -and $candidateBaseUrl -notmatch '^http://127\.0\.0\.1:17890(?:/|$)') {
      $provider = $candidate
      $providerBaseUrl = $candidateBaseUrl
      break
    }
  }
}
if (-not $provider -or $provider -ieq 'OpenAI' -or -not $providerBaseUrl -or $providerBaseUrl -match '^http://127\.0\.0\.1:17890(?:/|$)') {
  throw "No external Cockpit/CC Switch provider definition was found; provider=$provider base_url=$providerBaseUrl"
}

$profileBefore = [System.IO.File]::ReadAllText($profilePath)
$profileAfter = Set-TopLevelString $profileBefore 'model_provider' $provider
foreach ($key in 'model', 'review_model', 'model_reasoning_effort', 'service_tier') {
  $value = Get-TopLevelValue $main $key
  if ($value) { $profileAfter = Set-TopLevelString $profileAfter $key $value }
}
$providerBlock = @(Get-ProviderBlock $main $provider)
$profileAfter = Set-ProviderBlock $profileAfter $provider $providerBlock

$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$backupRoot = Join-Path $BackupDirectory "restore-cc-switch-$stamp"
New-Item -ItemType Directory -Force -Path $backupRoot | Out-Null
Copy-Item -LiteralPath $mainPath -Destination (Join-Path $backupRoot 'config.toml.before') -Force
Copy-Item -LiteralPath $profilePath -Destination (Join-Path $backupRoot "$profileName.toml.before") -Force
Copy-Item -LiteralPath $markerPath -Destination (Join-Path $backupRoot 'active-profile.txt.before') -Force
if ($profileAfter -ne $profileBefore) { Write-AtomicUtf8 $profilePath $profileAfter }
Remove-Item -LiteralPath $localRoutingOwnershipPath -Force -ErrorAction SilentlyContinue

Write-Output ("Restored active profile '{0}' to provider '{1}' at '{2}'. Backup: {3}" -f $profileName, $provider, $providerBaseUrl, $backupRoot)
