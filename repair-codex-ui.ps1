[CmdletBinding()]
param(
  [string]$Catalog = 'cockpit-model-catalog.json',
  [switch]$LocaleOnly
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$dataDir = Join-Path $root 'data'
$codexHome = if (-not [string]::IsNullOrWhiteSpace($env:CODEX_HOME)) {
  [System.IO.Path]::GetFullPath($env:CODEX_HOME)
} else {
  Join-Path $env:USERPROFILE '.codex'
}
$mainConfigPath = Join-Path $codexHome 'config.toml'
$activeProfileMarker = Join-Path $codexHome 'active-profile.txt'
$profilesDir = Join-Path $codexHome 'profiles'
$catalogPath = Join-Path $codexHome $Catalog
$localeRefreshScript = Join-Path $root 'refresh-codex-locale.ps1'

function Get-ActiveProfilePath {
  if (-not (Test-Path -LiteralPath $activeProfileMarker -PathType Leaf)) { return $null }
  $name = (Get-Content -LiteralPath $activeProfileMarker -Raw).Trim()
  if (-not $name -or $name -notmatch '^[A-Za-z0-9._-]+$') {
    throw 'active-profile.txt contains an invalid profile name.'
  }
  $path = Join-Path $profilesDir "$name.toml"
  if (Test-Path -LiteralPath $path -PathType Leaf) { return $path }
  return $null
}

function Set-AtomicUtf8([string]$Path, [string]$Content) {
  $tmp = "$Path.tmp-ui-$PID"
  $replacementBackup = "$Path.replace-backup-ui-$PID"
  $encoding = New-Object System.Text.UTF8Encoding($false)
  try {
    [System.IO.File]::WriteAllText($tmp, $Content, $encoding)
    if (Test-Path -LiteralPath $Path -PathType Leaf) {
      [System.IO.File]::Replace($tmp, $Path, $replacementBackup, $true)
      Remove-Item -LiteralPath $replacementBackup -Force -ErrorAction SilentlyContinue
    } else {
      Move-Item -LiteralPath $tmp -Destination $Path -Force
    }
  } finally {
    Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue
  }
}

function Set-TopLevelKey([string]$Content, [string]$Key, [string]$Value) {
  $newline = if ($Content.Contains("`r`n")) { "`r`n" } else { "`n" }
  $lines = [regex]::Split($Content, "`r`n|`n")
  $sectionStarted = $false
  $found = $false
  for ($i = 0; $i -lt $lines.Count; $i++) {
    if ($lines[$i] -match '^\s*\[') { $sectionStarted = $true }
    if (-not $sectionStarted -and $lines[$i] -match ('^\s*' + [regex]::Escape($Key) + '\s*=')) {
      $lines[$i] = "$Key = `"$Value`""
      $found = $true
      break
    }
  }
  if (-not $found) { $lines = @("$Key = `"$Value`"") + $lines }
  return ($lines -join $newline)
}

function Set-DesktopSettings([string]$Content) {
  $newline = if ($Content.Contains("`r`n")) { "`r`n" } else { "`n" }
  $lines = [regex]::Split($Content, "`r`n|`n")
  $out = New-Object System.Collections.Generic.List[string]
  $insideDesktop = $false
  $desktopFound = $false
  $found = $false
  $reasoningLevels = 'enabled-reasoning-efforts = ["low", "medium", "high", "xhigh", "max", "ultra"]'
  $ultraSlider = 'show-ultra-in-model-picker-slider = true'
  foreach ($line in $lines) {
    if ($line -match '^\s*\[') {
      if ($insideDesktop -and $line -notmatch '^\s*\[\s*desktop\s*\]\s*$') {
        if (-not $found) { [void]$out.Add('localeOverride = "zh-CN"') }
        if (-not $out.Exists([Predicate[string]]{ param($x) $x -match '^\s*enabled-reasoning-efforts\s*=' })) { [void]$out.Add($reasoningLevels) }
        if (-not $out.Exists([Predicate[string]]{ param($x) $x -match '^\s*show-ultra-in-model-picker-slider\s*=' })) { [void]$out.Add($ultraSlider) }
      }
      $insideDesktop = $line -match '^\s*\[\s*desktop\s*\]\s*$'
      if ($insideDesktop) { $desktopFound = $true }
    }
    if ($insideDesktop -and $line -match '^\s*localeOverride\s*=') {
      [void]$out.Add('localeOverride = "zh-CN"')
      $found = $true
    } elseif ($insideDesktop -and $line -match '^\s*enabled-reasoning-efforts\s*=') {
      [void]$out.Add($reasoningLevels)
    } elseif ($insideDesktop -and $line -match '^\s*show-ultra-in-model-picker-slider\s*=') {
      [void]$out.Add($ultraSlider)
    } else {
      [void]$out.Add($line)
    }
  }
  if ($insideDesktop) {
    if (-not $found) { [void]$out.Add('localeOverride = "zh-CN"') }
    if (-not $out.Exists([Predicate[string]]{ param($x) $x -match '^\s*enabled-reasoning-efforts\s*=' })) { [void]$out.Add($reasoningLevels) }
    if (-not $out.Exists([Predicate[string]]{ param($x) $x -match '^\s*show-ultra-in-model-picker-slider\s*=' })) { [void]$out.Add($ultraSlider) }
  }
  if (-not $desktopFound) {
    [void]$out.Add('')
    [void]$out.Add('[desktop]')
    [void]$out.Add('localeOverride = "zh-CN"')
    [void]$out.Add($reasoningLevels)
    [void]$out.Add($ultraSlider)
  }
  return ($out -join $newline)
}

if (-not (Test-Path -LiteralPath $mainConfigPath -PathType Leaf)) {
  throw "Codex config not found: $mainConfigPath"
}
if (-not $LocaleOnly -and -not (Test-Path -LiteralPath $catalogPath -PathType Leaf)) {
  throw "Model catalog not found: $catalogPath"
}

$targetModels = @()
if (-not $LocaleOnly) {
  $catalogJson = Get-Content -LiteralPath $catalogPath -Raw | ConvertFrom-Json
  $targetModels = @($catalogJson.models | Where-Object { $_.slug -in @('gpt-5.6-sol', 'gpt-6-astra') })
  foreach ($model in $targetModels) {
    $efforts = @($model.supported_reasoning_levels | ForEach-Object { $_.effort })
    if ('ultra' -notin $efforts) {
      throw "Model catalog does not expose ultra for $($model.slug): $catalogPath"
    }
  }
  if ($targetModels.Count -ne 2) {
    throw "Model catalog is missing one of the requested models: $catalogPath"
  }
}

$profilePath = Get-ActiveProfilePath
$targets = @($mainConfigPath)
if (-not $LocaleOnly -and $profilePath) { $targets += $profilePath }

$plans = foreach ($path in $targets) {
  $before = [System.IO.File]::ReadAllText($path)
  # [desktop] is host UI state. Keep it in the main config only; writing the
  # same section into an active profile can make profile switches look like a
  # locale change and leave the renderer with a stale fallback locale.
  $after = if ($path -eq $mainConfigPath) {
    $next = Set-DesktopSettings $before
    if (-not $LocaleOnly) { $next = Set-TopLevelKey $next 'model_catalog_json' $Catalog }
    $next
  } else {
    Set-TopLevelKey $before 'model_catalog_json' $Catalog
  }
  [pscustomobject]@{ Path = $path; Before = $before; After = $after }
}

$changed = @($plans | Where-Object { $_.Before -ne $_.After })
$backupRoot = Join-Path $dataDir ('config-repair-backups\' + (Get-Date -Format 'yyyyMMdd-HHmmss'))
New-Item -ItemType Directory -Force -Path $backupRoot | Out-Null
foreach ($plan in $plans) {
  Copy-Item -LiteralPath $plan.Path -Destination (Join-Path $backupRoot ([IO.Path]::GetFileName($plan.Path))) -Force
}

foreach ($plan in $plans) {
  if ($plan.Before -ne $plan.After) { Set-AtomicUtf8 $plan.Path $plan.After }
  $verified = [System.IO.File]::ReadAllText($plan.Path)
  if ($verified -ne $plan.After) { throw "Verification failed: $($plan.Path)" }
}

Write-Output "Codex UI configuration repaired without changing provider selection."
Write-Output ("Catalog: {0}" -f $(if ($LocaleOnly) { 'skipped (locale-only)' } else { $Catalog }))
Write-Output "Locale: zh-CN"
Write-Output "Files checked: $($targets.Count)"
Write-Output "Changed: $($changed.Count)"
Write-Output "Backup: $backupRoot"

# A running Codex desktop renderer does not necessarily reload an atomic TOML
# replacement. If the desktop exposes its app-server control socket, ask it to
# perform the official config/batchWrite so its locale listener refreshes
# menus/settings immediately. This is best-effort: current desktop builds may
# be stdio-only, in which case reopening Codex remains the fallback.
if (Test-Path -LiteralPath $localeRefreshScript -PathType Leaf) {
  $powershellPath = Join-Path $env:WINDIR 'System32\WindowsPowerShell\v1.0\powershell.exe'
  try {
    $refreshOutput = & $powershellPath -NoProfile -ExecutionPolicy Bypass -File $localeRefreshScript -CodexHome $codexHome -Locale 'zh-CN' 2>&1
    foreach ($line in @($refreshOutput)) { Write-Output ("Locale refresh: {0}" -f $line) }
  } catch {
    Write-Output ("Locale refresh: unavailable reason=helper_exception type={0}" -f $_.Exception.GetType().Name)
  }
} else {
  Write-Output 'Locale refresh: unavailable reason=helper_missing'
}
