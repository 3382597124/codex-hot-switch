[CmdletBinding()]
param(
  [int]$Port = 17890,
  [ValidateRange(0,65535)]
  [int]$HelmXPort = 0,
  [ValidateRange(1,65535)]
  [int]$HelmXBridgePort = 17891,
  [ValidateRange(5, 180)]
  [int]$HealthTimeoutSeconds = 45,
  [ValidateRange(1, 3600)]
  [int]$MonitorIntervalSeconds = 2,
  [switch]$ConfigureOnly,
  [switch]$NoWait,
  [switch]$Monitor,
  [switch]$ForceRestart
)

$ErrorActionPreference = 'Stop'

function Get-Sha256Hex([string]$FilePath) {
  $stream = [System.IO.File]::OpenRead($FilePath)
  $sha256 = [System.Security.Cryptography.SHA256]::Create()
  try {
    return [BitConverter]::ToString($sha256.ComputeHash($stream)).Replace('-', '')
  } finally {
    $sha256.Dispose()
    $stream.Dispose()
  }
}

$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$dataDir = Join-Path $root 'data'
$logPath = Join-Path $dataDir 'autostart.log'
$codexHome = if (-not [string]::IsNullOrWhiteSpace($env:CODEX_HOME)) {
  [System.IO.Path]::GetFullPath($env:CODEX_HOME)
} else {
  Join-Path $env:USERPROFILE '.codex'
}
$mainConfigPath = Join-Path $codexHome 'config.toml'
$profilesDir = Join-Path $codexHome 'profiles'
$activeProfileMarker = Join-Path $codexHome 'active-profile.txt'
$localBaseUrl = "http://127.0.0.1:$Port/v1"
$helmxPathFile = Join-Path $dataDir 'helmx.path'
$helmxHashFile = Join-Path $dataDir 'helmx.sha256'
$helmxGuiModeFile = Join-Path $dataDir 'helmx.gui-managed'
$helmxGuiMode = Test-Path -LiteralPath $helmxGuiModeFile -PathType Leaf
$helmxSettingsPath = Join-Path $env:APPDATA 'helmx.config.json'
if ($HelmXPort -eq 0) {
  $HelmXPort = 1800
  if ($helmxGuiMode -and (Test-Path -LiteralPath $helmxSettingsPath -PathType Leaf)) {
    try {
      $guiSettings = Get-Content -LiteralPath $helmxSettingsPath -Raw | ConvertFrom-Json
      $configuredPort = [int]$guiSettings.listen_port
      if ($configuredPort -ge 1 -and $configuredPort -le 65535) { $HelmXPort = $configuredPort }
    } catch { throw "Could not read GUI-owned helm-x listen_port from $helmxSettingsPath`: $($_.Exception.Message)" }
  }
}
$helmxBridgeBaseUrl = "http://127.0.0.2:$HelmXBridgePort/v1"
$helmxBridgeScript = Join-Path $root 'helmx-upstream-bridge.js'
$helmxBridgeStdout = Join-Path $dataDir 'helmx-upstream-bridge.stdout.log'
$helmxBridgeStderr = Join-Path $dataDir 'helmx-upstream-bridge.stderr.log'
$helmxStdoutLog = Join-Path $dataDir 'helmx.stdout.log'
$helmxStderrLog = Join-Path $dataDir 'helmx.stderr.log'
$helmxPath = $null
$helmxCandidate = $null
if (Test-Path -LiteralPath $helmxPathFile -PathType Leaf) {
  $helmxCandidate = [System.IO.File]::ReadAllText($helmxPathFile).Trim()
}
if (-not [string]::IsNullOrWhiteSpace($helmxCandidate)) {
  if (-not [System.IO.Path]::IsPathRooted($helmxCandidate)) {
    $helmxCandidate = Join-Path $root $helmxCandidate
  }
  $helmxPath = [System.IO.Path]::GetFullPath($helmxCandidate)
  if (-not (Test-Path -LiteralPath $helmxPath -PathType Leaf)) {
    throw "Configured helmx.exe was not found: $helmxPath"
  }
  if (-not (Test-Path -LiteralPath $helmxHashFile -PathType Leaf)) {
    throw "helmx SHA-256 pin is missing: $helmxHashFile. Run configure-helmx.ps1 to register the executable."
  }
  $expectedHelmXHash = [IO.File]::ReadAllText($helmxHashFile).Trim().ToUpperInvariant()
  if ($expectedHelmXHash -notmatch '^[A-F0-9]{64}$') { throw "Invalid helmx SHA-256 pin: $helmxHashFile" }
  $actualHelmXHash = (Get-Sha256Hex $helmxPath).ToUpperInvariant()
  if ($actualHelmXHash -ne $expectedHelmXHash) { throw "helmx SHA-256 does not match the registered pin: $helmxPath" }
}
$helmxProcessName = if ($helmxPath) { [IO.Path]::GetFileName($helmxPath) } else { '' }
$helmxBaseUrl = "http://127.0.0.1:$HelmXPort/v1"
$codexBaseUrl = if ($helmxGuiMode) { $helmxBridgeBaseUrl } elseif ($helmxPath) { $helmxBaseUrl } else { $localBaseUrl }
$healthUrl = "http://127.0.0.1:$Port/health"
$monitorLockPath = Join-Path $dataDir "autostart-monitor-$Port.lock"
$localRoutingOwnershipPath = Join-Path $dataDir 'local-routing.enabled'
$uiRepairScript = Join-Path $root 'repair-codex-ui.ps1'
$script:lastLocaleEnsureAt = [DateTime]::MinValue

New-Item -ItemType Directory -Force -Path $dataDir | Out-Null

function Rotate-AutostartLog {
  if (-not (Test-Path -LiteralPath $logPath)) { return }
  if ((Get-Item -LiteralPath $logPath).Length -lt 5MB) { return }
  if (Test-Path -LiteralPath "$logPath.3") { Remove-Item -LiteralPath "$logPath.3" -Force }
  foreach ($suffix in 2, 1) {
    $source = "$logPath.$suffix"
    if (Test-Path -LiteralPath $source) {
      Move-Item -LiteralPath $source -Destination "$logPath.$($suffix + 1)" -Force
    }
  }
  Move-Item -LiteralPath $logPath -Destination "$logPath.1" -Force
}

function Write-AutostartLog([string]$Message) {
  Rotate-AutostartLog
  "$(Get-Date -Format o) $Message" | Add-Content -LiteralPath $logPath -Encoding UTF8
}

function Test-LocalRoutingOwnership {
  return Test-Path -LiteralPath $localRoutingOwnershipPath -PathType Leaf
}

function Enable-LocalRoutingOwnership {
  $content = [ordered]@{
    mode = 'local'
    port = $Port
    baseUrl = $codexBaseUrl
    enabledAt = (Get-Date).ToString('o')
  } | ConvertTo-Json -Compress
  Write-AtomicUtf8 $localRoutingOwnershipPath ($content + "`n")
  Write-AutostartLog "local_routing_ownership_enabled path=$localRoutingOwnershipPath base_url=$codexBaseUrl"
}

function Get-ActiveProfilePath {
  if (-not (Test-Path -LiteralPath $activeProfileMarker -PathType Leaf)) {
    return $null
  }
  $name = (Get-Content -LiteralPath $activeProfileMarker -Raw).Trim()
  if (-not $name -or $name -notmatch '^[A-Za-z0-9._-]+$') {
    throw "active-profile.txt contains an invalid profile name."
  }
  $path = Join-Path $profilesDir "$name.toml"
  if (Test-Path -LiteralPath $path -PathType Leaf) { return $path }
  return $null
}

function Test-ProjectHealth {
  $listener = Get-ProjectListenerInfo
  if (-not $listener -or -not $listener.IsProject) {
    return $false
  }
  try {
    $response = Invoke-WebRequest -UseBasicParsing -Uri $healthUrl -TimeoutSec 3
    return ($response.StatusCode -eq 200)
  } catch {
    return $false
  }
}

function Get-HelmXProxyProcesses {
  if (-not $helmxPath) { return @() }
  $pathPattern = [regex]::Escape($helmxPath)
  $upstreamPattern = [regex]::Escape($localBaseUrl)
  $listenPattern = '(?i)--listen(?:\s+|=)' + [regex]::Escape([string]$HelmXPort) + '(?:\s|$)'
  $upstreamArgPattern = '(?i)--upstream(?:\s+|=)["'']?' + $upstreamPattern + '(?:["'']?\s|$)'
  @(
    Get-CimInstance Win32_Process -ErrorAction SilentlyContinue |
      Where-Object {
        $_.Name -ieq $helmxProcessName -and $_.CommandLine -and
        (($_.ExecutablePath -and $_.ExecutablePath -ieq $helmxPath) -or ($_.CommandLine -match $pathPattern)) -and
        $_.CommandLine -match '(?i)(^|\s)proxy(\s|$)' -and
        $_.CommandLine -match $listenPattern -and
        $_.CommandLine -match $upstreamArgPattern -and
        $_.CommandLine -match '(?i)(^|\s)--passthrough(\s|$)'
      }
  )
}

function Get-HelmXListener {
  Get-NetTCPConnection -LocalPort $HelmXPort -State Listen -ErrorAction SilentlyContinue |
    Select-Object -First 1
}

function Ensure-HelmXProxy {
  if (-not $helmxPath) { return $null }
  $existing = @(Get-HelmXProxyProcesses)
  if ($existing.Count -gt 1) {
    throw "Multiple matching helmx proxy processes are running on port $HelmXPort."
  }

  $listener = Get-HelmXListener
  if (-not $existing.Count -and $listener) {
    throw "helmx port $HelmXPort is occupied by an unrelated process pid=$($listener.OwningProcess)."
  }

  $proxyProcess = $null
  if ($existing.Count -eq 1) {
    $proxyPid = [int]$existing[0].ProcessId
    $proxyProcess = Get-Process -Id $proxyPid -ErrorAction SilentlyContinue
    if (-not $proxyProcess) { throw "Matching helmx process disappeared; pid=$proxyPid." }
  } else {
    $proxyProcess = Start-Process -FilePath $helmxPath -WorkingDirectory (Split-Path -Parent $helmxPath) `
      -WindowStyle Hidden -PassThru -ArgumentList @(
        'proxy', '--listen', [string]$HelmXPort,
        '--upstream', $localBaseUrl,
        '--passthrough'
      ) -RedirectStandardOutput $helmxStdoutLog -RedirectStandardError $helmxStderrLog
    Write-AutostartLog "started_helmx_proxy pid=$($proxyProcess.Id) listen_port=$HelmXPort upstream=$localBaseUrl mode=passthrough"
  }

  $deadline = (Get-Date).AddSeconds(20)
  do {
    if ($proxyProcess.HasExited) {
      throw "helmx proxy exited before port $HelmXPort became ready; exit_code=$($proxyProcess.ExitCode); see $helmxStderrLog"
    }
    $listener = Get-HelmXListener
    if ($listener -and [int]$listener.OwningProcess -eq [int]$proxyProcess.Id) {
      if (Test-CodexBaseUrl $helmxBaseUrl) { return $proxyProcess }
      throw "helmx is listening on port $HelmXPort, but the effective Codex profile does not point to $helmxBaseUrl. Run configure-helmx.ps1 to align it."
    }
    if ($listener) {
      throw "helmx port $HelmXPort became occupied by an unexpected process pid=$($listener.OwningProcess)."
    }
    Start-Sleep -Milliseconds 500
  } while ((Get-Date) -lt $deadline)

  throw "helmx proxy did not bind port $HelmXPort within 20 seconds; see $helmxStderrLog"
}

function Get-HelmXBridgeProcesses {
  if (-not $helmxGuiMode) { return @() }
  $scriptPattern = [regex]::Escape($helmxBridgeScript)
  $bridgeArgsPattern = '(?i)(?:^|\s)' + [regex]::Escape([string]$HelmXBridgePort) + '\s+' + [regex]::Escape([string]$Port) + '(?:\s|$)'
  @(
    Get-CimInstance Win32_Process -ErrorAction SilentlyContinue |
      Where-Object {
        $_.Name -match '(?i)^node(?:\.exe)?$' -and $_.CommandLine -and
        $_.CommandLine -match $scriptPattern -and $_.CommandLine -match $bridgeArgsPattern
      }
  )
}

function Get-HelmXBridgeListener {
  Get-NetTCPConnection -LocalAddress '127.0.0.2' -LocalPort $HelmXBridgePort -State Listen -ErrorAction SilentlyContinue |
    Select-Object -First 1
}

function Ensure-HelmXBridge {
  if (-not $helmxGuiMode) { return $null }
  if (-not (Test-Path -LiteralPath $helmxBridgeScript -PathType Leaf)) {
    throw "helmx GUI bridge script is missing: $helmxBridgeScript"
  }
  $existing = @(Get-HelmXBridgeProcesses)
  if ($existing.Count -gt 1) { throw "Multiple helmx upstream bridge processes are running for port $HelmXBridgePort." }
  $listener = Get-HelmXBridgeListener
  if (-not $existing.Count -and $listener) {
    throw "helmx upstream bridge port $HelmXBridgePort on 127.0.0.2 is occupied by an unrelated process pid=$($listener.OwningProcess)."
  }
  $bridgeProcess = $null
  if ($existing.Count -eq 1) {
    $bridgeProcess = Get-Process -Id ([int]$existing[0].ProcessId) -ErrorAction SilentlyContinue
    if (-not $bridgeProcess) { throw 'helmx upstream bridge process disappeared.' }
  } else {
    $ensureNodeScript = Join-Path $root 'ensure-node.ps1'
    $nodeSource = if (Test-Path -LiteralPath $ensureNodeScript -PathType Leaf) {
      (& $ensureNodeScript -ProjectRoot $root | Select-Object -Last 1).Trim()
    } else {
      (Get-Command node -ErrorAction Stop).Source
    }
    $bridgeProcess = Start-Process -FilePath $nodeSource -WorkingDirectory $root -WindowStyle Hidden -PassThru `
      -ArgumentList @($helmxBridgeScript, [string]$HelmXBridgePort, [string]$Port) `
      -RedirectStandardOutput $helmxBridgeStdout -RedirectStandardError $helmxBridgeStderr
    Write-AutostartLog "started_helmx_upstream_bridge pid=$($bridgeProcess.Id) listen=127.0.0.2:$HelmXBridgePort upstream=127.0.0.1:$Port"
  }
  $deadline = (Get-Date).AddSeconds(20)
  do {
    $bridgeProcess.Refresh()
    if ($bridgeProcess.HasExited) {
      throw "helmx upstream bridge exited before binding port $HelmXBridgePort; exit_code=$($bridgeProcess.ExitCode); see $helmxBridgeStderr"
    }
    $listener = Get-HelmXBridgeListener
    if ($listener -and [int]$listener.OwningProcess -eq [int]$bridgeProcess.Id) { return $bridgeProcess }
    if ($listener) { throw "helmx upstream bridge port $HelmXBridgePort was claimed by an unexpected process pid=$($listener.OwningProcess)." }
    Start-Sleep -Milliseconds 250
  } while ((Get-Date) -lt $deadline)
  throw "helmx upstream bridge did not bind 127.0.0.2:$HelmXBridgePort within 20 seconds; see $helmxBridgeStderr"
}

function Get-ProjectListenerInfo {
  $listener = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue |
    Select-Object -First 1
  if (-not $listener) { return $null }
  $node = Get-CimInstance Win32_Process -Filter "ProcessId=$($listener.OwningProcess)" -ErrorAction SilentlyContinue
  $parent = if ($node) {
    Get-CimInstance Win32_Process -Filter "ProcessId=$($node.ParentProcessId)" -ErrorAction SilentlyContinue
  }
  $rootPattern = [regex]::Escape($root)
  $isProject = $node -and ($node.CommandLine -match 'server\.js') -and (
    ($node.CommandLine -match $rootPattern) -or
    ($parent -and $parent.CommandLine -match $rootPattern)
  )
  return [pscustomobject]@{
    Listener = $listener
    Node = $node
    Parent = $parent
    IsProject = [bool]$isProject
  }
}

function Get-ProjectSupervisor {
  $supervisorPath = [regex]::Escape((Join-Path $root 'supervisor.ps1'))
  @(
    Get-CimInstance Win32_Process -ErrorAction SilentlyContinue |
      Where-Object {
        $_.Name -match '^(powershell|pwsh)(\.exe)?$' -and
        $_.CommandLine -match $supervisorPath
      }
  )
}

function Stop-ProjectSupervisors {
  foreach ($process in @(Get-ProjectSupervisor)) {
    try {
      Stop-Process -Id ([int]$process.ProcessId) -Force -ErrorAction SilentlyContinue
      Write-AutostartLog "stopped_supervisor pid=$($process.ProcessId) port=$Port"
    } catch {}
  }
  $deadline = (Get-Date).AddSeconds(10)
  while ((Get-Date) -lt $deadline) {
    if (@(Get-ProjectSupervisor).Count -eq 0) { break }
    Start-Sleep -Milliseconds 250
  }
}

function Ensure-ProjectSupervisor([switch]$Restart) {
  if ($Restart) { Stop-ProjectSupervisors }
  $existing = @(Get-ProjectSupervisor)
  if ($existing.Count -eq 0) {
    $supervisorPath = Join-Path $root 'supervisor.ps1'
    $powershellPath = Join-Path $env:WINDIR 'System32\WindowsPowerShell\v1.0\powershell.exe'
    Start-Process -FilePath $powershellPath -WorkingDirectory $root -WindowStyle Hidden -ArgumentList @(
      '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $supervisorPath, '-Port', [string]$Port
    ) | Out-Null
    Write-AutostartLog "started_supervisor port=$Port restart=$Restart"
  } else {
    return $existing[0]
  }
}

function Wait-ProjectHealth {
  $deadline = (Get-Date).AddSeconds($HealthTimeoutSeconds)
  while ((Get-Date) -lt $deadline) {
    if (Test-ProjectHealth) {
      Write-AutostartLog "health_ready url=$healthUrl"
      return $true
    }
    Start-Sleep -Seconds 1
  }
  Write-AutostartLog "health_timeout url=$healthUrl timeout_seconds=$HealthTimeoutSeconds"
  return $false
}

function Set-TopLevelModelProvider([string]$Content) {
  $newline = if ($Content.Contains("`r`n")) { "`r`n" } else { "`n" }
  $lines = [regex]::Split($Content, "`r`n|`n")
  $sectionStarted = $false
  $found = $false
  for ($i = 0; $i -lt $lines.Count; $i++) {
    if ($lines[$i] -match '^\s*\[') { $sectionStarted = $true }
    if (-not $sectionStarted -and $lines[$i] -match '^\s*model_provider\s*=\s*["'']([^"'']+)["'']') {
      # Cockpit may serialize the same provider as `openai`. Preserve that
      # harmless casing so the monitor does not mistake it for provider drift.
      if ($Matches[1] -ine 'OpenAI') { $lines[$i] = 'model_provider = "OpenAI"' }
      $found = $true
      break
    }
  }
  if (-not $found) {
    $lines = @('model_provider = "OpenAI"') + $lines
  }
  return ($lines -join $newline)
}

function Set-OpenAIBaseUrl([string]$Content, [string]$BaseUrl) {
  $newline = if ($Content.Contains("`r`n")) { "`r`n" } else { "`n" }
  $lines = [regex]::Split($Content, "`r`n|`n")
  $out = New-Object System.Collections.Generic.List[string]
  $inside = $false
  $found = $false
  $settings = @(
    ('base_url = "{0}"' -f $BaseUrl),
    'wire_api = "responses"',
    'requires_openai_auth = false',
    'supports_websockets = false'
  )
  foreach ($line in $lines) {
    if ($line -match '^\s*\[\s*model_providers\.(?:OpenAI|"OpenAI"|''OpenAI'')\s*\]\s*(?:#.*)?$') {
      $inside = $true
      $found = $true
      [void]$out.Add($line)
      foreach ($setting in $settings) { [void]$out.Add($setting) }
      continue
    }
    if ($line -match '^\s*\[') { $inside = $false }
    if ($inside -and $line -match '^\s*(base_url|wire_api|requires_openai_auth|supports_websockets)\s*=') { continue }
    [void]$out.Add($line)
  }
  if (-not $found) {
    if ($out.Count -gt 0 -and $out[$out.Count - 1] -ne '') { [void]$out.Add('') }
    [void]$out.Add('[model_providers.OpenAI]')
    [void]$out.Add('name = "OpenAI"')
    foreach ($setting in $settings) { [void]$out.Add($setting) }
  }
  return ($out -join $newline)
}

function Write-AtomicUtf8([string]$Path, [string]$Content) {
  $tmp = "$Path.tmp-$PID"
  $replacementBackup = "$Path.replace-backup-$PID"
  $encoding = New-Object System.Text.UTF8Encoding($false)
  try {
    [System.IO.File]::WriteAllText($tmp, $Content, $encoding)
    for ($attempt = 0; $attempt -lt 5; $attempt++) {
      try {
        if (Test-Path -LiteralPath $Path -PathType Leaf) {
          # Windows PowerShell/.NET rejects a null backup path; use a same-directory
          # temporary backup so the replacement remains atomic on the same volume.
          [System.IO.File]::Replace($tmp, $Path, $replacementBackup, $true)
          if (Test-Path -LiteralPath $replacementBackup -PathType Leaf) {
            Remove-Item -LiteralPath $replacementBackup -Force -ErrorAction SilentlyContinue
          }
        } else {
          Move-Item -LiteralPath $tmp -Destination $Path -Force
        }
        return
      } catch {
        if ($attempt -eq 4) { throw }
        Start-Sleep -Milliseconds 250
      }
    }
  } finally {
    if (Test-Path -LiteralPath $tmp -PathType Leaf) {
      Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue
    }
  }
}

function Configure-Codex {
  New-Item -ItemType Directory -Force -Path $codexHome | Out-Null
  $profilePath = Get-ActiveProfilePath
  $targets = @($mainConfigPath)
  if ($profilePath) { $targets += $profilePath }

  $plans = @()
  foreach ($path in $targets) {
    $exists = Test-Path -LiteralPath $path -PathType Leaf
    $before = if ($exists) { [System.IO.File]::ReadAllText($path) } else { '' }
    $after = Set-TopLevelModelProvider $before
    $after = Set-OpenAIBaseUrl $after $codexBaseUrl
    $plans += [pscustomobject]@{
      Path = $path
      Exists = $exists
      Before = $before
      After = $after
      Changed = ((-not $exists) -or ($after -ne $before))
    }
  }

  $changed = @($plans | Where-Object { $_.Changed })
  $existingPlans = @($plans | Where-Object { $_.Exists })
  if ($changed.Count -gt 0 -and $existingPlans.Count -gt 0) {
    $backupRoot = Join-Path $dataDir ('codex-config-backups\' + (Get-Date -Format 'yyyyMMdd-HHmmss'))
    New-Item -ItemType Directory -Force -Path $backupRoot | Out-Null
    foreach ($plan in $existingPlans) {
      Copy-Item -LiteralPath $plan.Path -Destination (Join-Path $backupRoot ([IO.Path]::GetFileName($plan.Path))) -Force
    }
    Write-AutostartLog "codex_config_backup path=$backupRoot"
  }

  foreach ($plan in $plans) {
    if ($plan.Changed) {
      Write-AtomicUtf8 $plan.Path $plan.After
      Write-AutostartLog "codex_config_updated path=$($plan.Path) provider=OpenAI base_url=$codexBaseUrl"
    } else {
      Write-AutostartLog "codex_config_already_current path=$($plan.Path) provider=OpenAI base_url=$codexBaseUrl"
    }
    $verified = [System.IO.File]::ReadAllText($plan.Path)
    if ($verified -ne $plan.After) {
      throw "Codex config verification failed after write: $($plan.Path)"
    }
    Write-AutostartLog "codex_config_verified path=$($plan.Path)"
  }
}

function Remove-ProfileProviderBaseUrlOverride([string]$Content) {
  $newline = if ($Content.Contains("`r`n")) { "`r`n" } else { "`n" }
  $providerPattern = '^\s*\[\s*model_providers\.(?:"OpenAI"|''OpenAI''|OpenAI)\s*\]\s*(?:#.*)?$'
  $insideOpenAIProvider = $false
  $out = New-Object System.Collections.Generic.List[string]
  foreach ($line in [regex]::Split($Content, "`r`n|`n")) {
    if ($line -match '^\s*\[') { $insideOpenAIProvider = $line -match $providerPattern }
    if ($insideOpenAIProvider -and $line -match '^\s*base_url\s*=') { continue }
    [void]$out.Add($line)
  }
  return ($out -join $newline)
}

function Stage-HelmXGuiUpstream {
  if (-not $helmxGuiMode) { throw 'GUI-managed mode has not been enabled.' }
  if (-not (Test-Path -LiteralPath $mainConfigPath -PathType Leaf)) { throw "Codex config not found: $mainConfigPath" }
  $plans = @()
  $mainBefore = [System.IO.File]::ReadAllText($mainConfigPath)
  $mainAfter = Set-TopLevelModelProvider $mainBefore
  $mainAfter = Set-OpenAIBaseUrl $mainAfter $helmxBridgeBaseUrl
  $plans += [pscustomobject]@{ Path = $mainConfigPath; Before = $mainBefore; After = $mainAfter; Changed = ($mainAfter -ne $mainBefore) }

  $profilePath = Get-ActiveProfilePath
  if ($profilePath) {
    $profileBefore = [System.IO.File]::ReadAllText($profilePath)
    $profileAfter = Remove-ProfileProviderBaseUrlOverride $profileBefore
    $plans += [pscustomobject]@{ Path = $profilePath; Before = $profileBefore; After = $profileAfter; Changed = ($profileAfter -ne $profileBefore) }
  }

  $changed = @($plans | Where-Object { $_.Changed })
  if ($changed.Count -gt 0) {
    $backupRoot = Join-Path $dataDir ('codex-config-backups\helmx-gui-upstream-' + (Get-Date -Format 'yyyyMMdd-HHmmss'))
    New-Item -ItemType Directory -Force -Path $backupRoot | Out-Null
    foreach ($plan in $changed) {
      $backupName = if ($plan.Path -ieq $mainConfigPath) { 'config.toml' } else { 'active-profile.toml' }
      Copy-Item -LiteralPath $plan.Path -Destination (Join-Path $backupRoot $backupName) -Force
    }
    $manifest = [ordered]@{
      createdAt = (Get-Date).ToString('o')
      mainConfigPath = $mainConfigPath
      profilePath = $profilePath
      mainConfigBackup = if ($changed | Where-Object { $_.Path -ieq $mainConfigPath }) { 'config.toml' } else { $null }
      profileBackup = if ($profilePath -and ($changed | Where-Object { $_.Path -ieq $profilePath })) { 'active-profile.toml' } else { $null }
    } | ConvertTo-Json -Depth 3
    Write-AtomicUtf8 (Join-Path $backupRoot 'manifest.json') ($manifest + "`n")
    Write-AutostartLog "helmx_gui_config_backup path=$backupRoot"
  }
  foreach ($plan in $changed) {
    Write-AtomicUtf8 $plan.Path $plan.After
    Write-AutostartLog "helmx_gui_config_staged path=$($plan.Path)"
  }
  if (-not (Test-CodexBaseUrl $helmxBridgeBaseUrl)) {
    throw "Could not stage the effective Codex upstream as $helmxBridgeBaseUrl."
  }
  if (-not $profilePath) {
    Write-AutostartLog 'helmx_gui_active_profile_not_found; main Codex provider remains staged'
  }
  Write-AutostartLog "helmx_gui_upstream_staged base_url=$helmxBridgeBaseUrl profile_inherits_provider_base_url=$([bool]$profilePath)"
}

function Repair-CodexUi {
  if (-not (Test-Path -LiteralPath $uiRepairScript -PathType Leaf)) {
    Write-AutostartLog "ui_repair_skipped reason=script_missing path=$uiRepairScript"
    return
  }
  $catalogPath = Join-Path $codexHome 'cockpit-model-catalog.json'
  $powershellPath = Join-Path $env:WINDIR 'System32\WindowsPowerShell\v1.0\powershell.exe'
  $repairArgs = @(
    '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $uiRepairScript,
    '-Catalog', 'cockpit-model-catalog.json'
  )
  $catalogAvailable = Test-Path -LiteralPath $catalogPath -PathType Leaf
  if (-not $catalogAvailable) {
    # Locale repair is independent of the optional model catalog. Keep the
    # switch self-healing even when Cockpit has not exported its catalog yet.
    $repairArgs += '-LocaleOnly'
    Write-AutostartLog "ui_repair_catalog_skipped reason=catalog_missing path=$catalogPath"
  }
  $repair = Start-Process -FilePath $powershellPath -WorkingDirectory $root -WindowStyle Hidden -PassThru -Wait -ArgumentList $repairArgs
  if ($repair.ExitCode -ne 0) {
    throw "Codex UI repair returned exit code $($repair.ExitCode)."
  }
  $mode = if ($catalogAvailable) { 'catalog+locale' } else { 'locale-only' }
  Write-AutostartLog "ui_repair_completed locale=zh-CN ultra=true mode=$mode"
}

function Get-DesktopLocale([string]$Content) {
  $insideDesktop = $false
  foreach ($line in [regex]::Split($Content, "`r`n|`n")) {
    if ($line -match '^\s*\[') {
      $insideDesktop = $line -match '^\s*\[\s*desktop\s*\]\s*$'
    }
    if ($insideDesktop -and $line -match '^\s*localeOverride\s*=\s*["'']([^"'']+)["'']') {
      return $Matches[1]
    }
  }
  return ''
}

function Test-CodexLocaleZhCn {
  if (-not (Test-Path -LiteralPath $mainConfigPath -PathType Leaf)) { return $false }
  try {
    $content = [System.IO.File]::ReadAllText($mainConfigPath)
    return ((Get-DesktopLocale $content) -ieq 'zh-CN')
  } catch {
    Write-AutostartLog "locale_check_error=$($_.Exception.Message)"
    return $false
  }
}

function Ensure-CodexLocale {
  if (Test-CodexLocaleZhCn) { return $true }

  # Cockpit can rewrite the main TOML while relay mode is active. Avoid making
  # a backup/write every monitor tick; one repair attempt per minute is enough
  # and the next tick will verify the result again.
  $now = Get-Date
  if (($now - $script:lastLocaleEnsureAt).TotalSeconds -lt 60) {
    Write-AutostartLog 'locale_repair_throttled reason=recent_attempt'
    return $false
  }
  $script:lastLocaleEnsureAt = $now

  if (-not (Test-Path -LiteralPath $uiRepairScript -PathType Leaf)) {
    Write-AutostartLog "locale_repair_skipped reason=script_missing path=$uiRepairScript"
    return $false
  }
  $powershellPath = Join-Path $env:WINDIR 'System32\WindowsPowerShell\v1.0\powershell.exe'
  try {
    $repair = Start-Process -FilePath $powershellPath -WorkingDirectory $root -WindowStyle Hidden -PassThru -Wait -ArgumentList @(
      '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $uiRepairScript,
      '-LocaleOnly'
    )
    if ($repair.ExitCode -ne 0) {
      Write-AutostartLog "locale_repair_failed exit_code=$($repair.ExitCode)"
      return $false
    }
    $ok = Test-CodexLocaleZhCn
    Write-AutostartLog "locale_repair_completed ok=$ok source=monitor"
    return $ok
  } catch {
    Write-AutostartLog "locale_repair_error=$($_.Exception.Message)"
    return $false
  }
}

function Get-ProviderBaseUrl([string]$Content, [string]$Provider) {
  if ([string]::IsNullOrWhiteSpace($Provider)) { return '' }
  $providerPattern = '^\s*\[\s*model_providers\.(?:"' + [regex]::Escape($Provider) + '"|''' + [regex]::Escape($Provider) + '''|' + [regex]::Escape($Provider) + ')\s*\]\s*(?:#.*)?$'
  $insideProvider = $false
  foreach ($line in [regex]::Split($Content, "`r`n|`n")) {
    if ($line -match '^\s*\[') { $insideProvider = $line -match $providerPattern }
    if ($insideProvider -and $line -match '^\s*base_url\s*=\s*["'']([^"'']*)["'']') {
      return $Matches[1]
    }
  }
  return ''
}

function Get-TopLevelModelProvider([string]$Content) {
  $sectionStarted = $false
  foreach ($line in [regex]::Split($Content, "`r`n|`n")) {
    if ($line -match '^\s*\[') { $sectionStarted = $true }
    if (-not $sectionStarted -and $line -match '^\s*model_provider\s*=\s*["'']([^"'']+)["'']') {
      return $Matches[1]
    }
  }
  return ''
}

function Get-EffectiveProviderInfo([string]$MainContent, [string]$ProfileContent = '') {
  $provider = Get-TopLevelModelProvider $MainContent
  $baseUrl = Get-ProviderBaseUrl $MainContent $provider
  $source = 'main'
  if (-not [string]::IsNullOrWhiteSpace($ProfileContent)) {
    $profileProvider = Get-TopLevelModelProvider $ProfileContent
    if (-not [string]::IsNullOrWhiteSpace($profileProvider)) {
      $provider = $profileProvider
      $source = 'profile'
      $profileBaseUrl = Get-ProviderBaseUrl $ProfileContent $profileProvider
      # A profile may only override model_provider while keeping the provider
      # block in the main config. Resolve that block before falling back to the
      # profile's own URL.
      $mainProviderBaseUrl = Get-ProviderBaseUrl $MainContent $profileProvider
      $baseUrl = if (-not [string]::IsNullOrWhiteSpace($profileBaseUrl)) {
        $profileBaseUrl
      } else {
        $mainProviderBaseUrl
      }
    }
  }
  [pscustomobject]@{ Provider = $provider; BaseUrl = $baseUrl; Source = $source }
}

function Test-CodexBaseUrl([string]$ExpectedBaseUrl) {
  if (-not (Test-Path -LiteralPath $mainConfigPath -PathType Leaf)) { return $false }
  try {
    $mainContent = [System.IO.File]::ReadAllText($mainConfigPath)
    $profileContent = ''
    $profilePath = Get-ActiveProfilePath
    if ($profilePath) { $profileContent = [System.IO.File]::ReadAllText($profilePath) }
    $effective = Get-EffectiveProviderInfo $mainContent $profileContent
    return ($effective.BaseUrl.TrimEnd('/') -ieq $ExpectedBaseUrl.TrimEnd('/'))
  } catch {
    Write-AutostartLog "config_read_only_check_error=$($_.Exception.Message)"
    return $false
  }
}

function Test-CodexConfigured {
  if (-not (Test-Path -LiteralPath $mainConfigPath -PathType Leaf)) {
    return $false
  }
  try {
    $profilePath = Get-ActiveProfilePath
    $targets = @($mainConfigPath)
    if ($profilePath) { $targets += $profilePath }
    foreach ($path in $targets) {
      $before = [System.IO.File]::ReadAllText($path)
      $after = Set-TopLevelModelProvider $before
      $after = Set-OpenAIBaseUrl $after $codexBaseUrl
      if ($after -ne $before) { return $false }
    }
    return $true
  } catch {
    Write-AutostartLog "config_check_error=$($_.Exception.Message)"
    return $false
  }
}

$monitorLock = $null
try {
  if ($Monitor) {
    try {
      $monitorLock = [System.IO.File]::Open(
        $monitorLockPath,
        [System.IO.FileMode]::OpenOrCreate,
        [System.IO.FileAccess]::ReadWrite,
        [System.IO.FileShare]::None
      )
    } catch {
      Write-AutostartLog "monitor_already_running port=$Port"
      exit 0
    }
  }

  if (-not $ConfigureOnly) {
    Ensure-ProjectSupervisor -Restart:$ForceRestart
    $healthReady = if ($NoWait) { Test-ProjectHealth } else { Wait-ProjectHealth }
    if (-not $healthReady) {
      throw "Hot-switch service did not become healthy; Codex config was not changed."
    }
  }
  if ($helmxPath -and $helmxGuiMode -and $ConfigureOnly) {
    Ensure-HelmXBridge | Out-Null
    $bridgeHealth = Invoke-RestMethod -Uri "http://127.0.0.2:$HelmXBridgePort/health" -Proxy $null -TimeoutSec 5
    if (-not $bridgeHealth.bridge -or -not $bridgeHealth.upstreamOk) {
      throw "helmx upstream bridge is not healthy; Node upstream $healthUrl did not pass through."
    }
    Stage-HelmXGuiUpstream
    Write-AutostartLog "helmx_gui_configured upstream=$helmxBridgeBaseUrl listen_port=$HelmXPort owner=gui"
  } elseif ($helmxPath -and $helmxGuiMode) {
    Ensure-HelmXBridge | Out-Null
    $bridgeHealth = Invoke-RestMethod -Uri "http://127.0.0.2:$HelmXBridgePort/health" -Proxy $null -TimeoutSec 5
    if (-not $bridgeHealth.bridge -or -not $bridgeHealth.upstreamOk) {
      throw "helmx upstream bridge is not healthy; Node upstream $healthUrl did not pass through."
    }
    $effectiveGuiUrl = if (Test-CodexBaseUrl $helmxBaseUrl) { $helmxBaseUrl } elseif (Test-CodexBaseUrl $helmxBridgeBaseUrl) { $helmxBridgeBaseUrl } else { '' }
    if (-not $effectiveGuiUrl) {
      Write-AutostartLog "helmx_gui_config_drift_detected expected_one_of=$helmxBridgeBaseUrl,$helmxBaseUrl action=observe_only"
    }
    $guiListener = Get-NetTCPConnection -LocalPort $HelmXPort -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($guiListener) {
      $guiOwner = Get-CimInstance Win32_Process -Filter "ProcessId=$($guiListener.OwningProcess)" -ErrorAction SilentlyContinue
      if (-not $guiOwner -or $guiOwner.Name -ine $helmxProcessName -or $guiOwner.ExecutablePath -ine $helmxPath -or $guiOwner.CommandLine -match '(?i)(^|\s)proxy(\s|$)') {
        throw "helmx GUI mode expects the GUI to own port $HelmXPort; found unexpected owner pid=$($guiListener.OwningProcess)."
      }
    }
    Write-AutostartLog "helmx_gui_ready config_owner=gui effective_base_url=$effectiveGuiUrl bridge=$helmxBridgeBaseUrl listen_port=$HelmXPort listener_pid=$(if ($guiListener) { $guiListener.OwningProcess } else { 'stopped' })"
  } elseif ($helmxPath -and $ConfigureOnly) {
    # ConfigureOnly is used by the explicit integration helper to align the
    # active Codex profile as well as the main config after helm-x writes its
    # own route. The caller must verify the local upstream before invoking it.
    Configure-Codex
    Write-AutostartLog "helmx_configured_active_profile base_url=$helmxBaseUrl"
  } elseif ($helmxPath) {
    Ensure-HelmXProxy | Out-Null
    if (-not (Test-CodexBaseUrl $helmxBaseUrl)) {
      throw "helmx is listening, but Codex config does not point to $helmxBaseUrl. See $helmxStdoutLog and $helmxStderrLog."
    }
    Write-AutostartLog "helmx_ready config_owner=helmx listen_port=$HelmXPort upstream=$localBaseUrl mode=passthrough"
  }
  if ($Monitor) {
    # Explicitly choosing "switch back to this project" creates a persistent
    # ownership marker. While it exists, this project owns the Codex provider
    # selection across desktop/app-server restarts. Without the marker, Cockpit
    # remains free to own provider selection.
    if ($helmxPath -and $helmxGuiMode) {
      Write-AutostartLog "monitor_config_guard_read_only owner=helmx-gui expected_base_url_one_of=$helmxBridgeBaseUrl,$helmxBaseUrl"
    } elseif ($helmxPath) {
      Write-AutostartLog "monitor_config_guard_read_only owner=helmx expected_base_url=$helmxBaseUrl"
    } elseif (Test-LocalRoutingOwnership) {
      if (-not (Test-CodexConfigured)) { Configure-Codex }
      Write-AutostartLog "monitor_config_guard_enabled owner=local base_url=$codexBaseUrl"
    } else {
      Write-AutostartLog 'monitor_config_guard_disabled owner=external'
    }
    if (-not $helmxPath) { Ensure-CodexLocale | Out-Null }
  } else {
    if (-not $helmxPath) {
      Configure-Codex
      Repair-CodexUi
    } else {
      Write-AutostartLog 'codex_config_writer_skipped owner=helmx'
    }
    Enable-LocalRoutingOwnership
  }
  Write-AutostartLog "complete port=$Port"

  if ($Monitor) {
    Write-AutostartLog "monitor_started port=$Port interval_seconds=$MonitorIntervalSeconds"
    $lastHealth = $true
    while ($true) {
      Start-Sleep -Seconds $MonitorIntervalSeconds
      try {
        $supervisors = @(Get-ProjectSupervisor)
        if ($supervisors.Count -eq 0) {
          Write-AutostartLog "monitor_missing_supervisor port=$Port"
          Ensure-ProjectSupervisor | Out-Null
        }

        $healthy = Test-ProjectHealth
        if ($healthy -ne $lastHealth) {
          Write-AutostartLog "monitor_health_changed ok=$healthy url=$healthUrl"
          $lastHealth = $healthy
        }

        if ($helmxPath -and $helmxGuiMode) {
          Ensure-HelmXBridge | Out-Null
          try {
            $bridgeHealth = Invoke-RestMethod -Uri "http://127.0.0.2:$HelmXBridgePort/health" -Proxy $null -TimeoutSec 5
            Write-AutostartLog "monitor_helmx_gui_bridge_health ok=$([bool]$bridgeHealth.upstreamOk) upstream_port=$Port"
          } catch {
            Write-AutostartLog "monitor_helmx_gui_bridge_health_error=$($_.Exception.Message)"
          }
          if (-not (Test-CodexBaseUrl $helmxBaseUrl) -and -not (Test-CodexBaseUrl $helmxBridgeBaseUrl)) {
            Write-AutostartLog "monitor_config_drift_detected owner=helmx-gui expected_base_url_one_of=$helmxBridgeBaseUrl,$helmxBaseUrl action=observe_only"
          }
          $guiListener = Get-NetTCPConnection -LocalPort $HelmXPort -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
          if ($guiListener) {
            $guiOwner = Get-CimInstance Win32_Process -Filter "ProcessId=$($guiListener.OwningProcess)" -ErrorAction SilentlyContinue
            if (-not $guiOwner -or $guiOwner.Name -ine $helmxProcessName -or $guiOwner.ExecutablePath -ine $helmxPath -or $guiOwner.CommandLine -match '(?i)(^|\s)proxy(\s|$)') {
              Write-AutostartLog "monitor_gui_listener_unexpected pid=$($guiListener.OwningProcess) action=observe_only"
            }
          }
        } elseif ($helmxPath) {
          Ensure-HelmXProxy | Out-Null
          if (-not (Test-CodexBaseUrl $helmxBaseUrl)) {
            Write-AutostartLog "monitor_config_drift_detected owner=helmx expected_base_url=$helmxBaseUrl action=observe_only"
          }
        } else {
          Ensure-CodexLocale | Out-Null

          if (-not (Test-CodexConfigured)) {
            if (Test-LocalRoutingOwnership) {
              Write-AutostartLog "monitor_config_drift_detected owner=local expected_provider=OpenAI expected_base_url=$codexBaseUrl"
              Configure-Codex
              continue
            }

           # Without local ownership, Cockpit may intentionally select a
           # non-local provider. Preserve that external selection.
           $currentContent = [System.IO.File]::ReadAllText($mainConfigPath)
            $profileContent = ''
            $profilePath = Get-ActiveProfilePath
            if ($profilePath) {
              try { $profileContent = [System.IO.File]::ReadAllText($profilePath) } catch {
                Write-AutostartLog "profile_provider_read_error path=$profilePath error=$($_.Exception.Message)"
              }
            }
            $effectiveProvider = Get-EffectiveProviderInfo $currentContent $profileContent
            $currentProvider = $effectiveProvider.Provider
            $currentBaseUrl = $effectiveProvider.BaseUrl
            $localBasePattern = '^' + [regex]::Escape($codexBaseUrl.TrimEnd('/')) + '(?:/|$)'
            $localOrUnsetBaseUrl = [string]::IsNullOrWhiteSpace($currentBaseUrl) -or
              $currentBaseUrl -match $localBasePattern
            if (-not $currentProvider -or ($currentProvider -ieq 'OpenAI' -and $localOrUnsetBaseUrl)) {
              Write-AutostartLog "monitor_config_drift_detected owner=external-compatible expected_provider=OpenAI expected_base_url=$codexBaseUrl source=$($effectiveProvider.Source)"
              Configure-Codex
            } else {
              Write-AutostartLog "monitor_config_preserved provider=$currentProvider base_url=$currentBaseUrl source=$($effectiveProvider.Source)"
            }
        }
        }
      } catch {
        Write-AutostartLog "monitor_cycle_error=$($_.Exception.Message)"
      }
    }
  }
} catch {
  Write-AutostartLog "error=$($_.Exception.Message)"
  throw
} finally {
  if ($monitorLock) { $monitorLock.Dispose() }
}
