param(
  [int]$Port = 17890,
  [int]$MinRestartDelaySeconds = 2,
  [int]$MaxRestartDelaySeconds = 60,
  [int]$HealthyRunSeconds = 30,
  [string]$UpstreamProxy = $env:HOT_SWITCH_UPSTREAM_PROXY
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$dataDir = Join-Path $root 'data'
$nodeReportDir = Join-Path $dataDir 'node-reports'
$log = Join-Path $dataDir 'supervisor.log'
$lockPath = Join-Path $dataDir "supervisor-$Port.lock"
$script:nodeLogLineCount = 0
New-Item -ItemType Directory -Force -Path $dataDir | Out-Null
New-Item -ItemType Directory -Force -Path $nodeReportDir | Out-Null

function Write-SupervisorLog([string]$Message) {
  Rotate-Log
  "$(Get-Date -Format o) supervisor $Message" | Add-Content -LiteralPath $log -Encoding utf8
}

function Test-Listener {
  return [bool](Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1)
}

function Rotate-Log {
  if (-not (Test-Path $log)) { return }
  if ((Get-Item $log).Length -lt 10MB) { return }
  foreach ($suffix in 2, 1) {
    $source = "$log.$suffix"
    $target = "$log.$($suffix + 1)"
    if (Test-Path $source) { Move-Item -LiteralPath $source -Destination $target -Force | Out-Null }
  }
  Move-Item -LiteralPath $log -Destination "$log.1" -Force | Out-Null
}

function Get-ListenerInfo {
  $listener = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
  if (-not $listener) { return $null }
  $node = Get-CimInstance Win32_Process -Filter "ProcessId=$($listener.OwningProcess)" -ErrorAction SilentlyContinue
  $parent = if ($node) { Get-CimInstance Win32_Process -Filter "ProcessId=$($node.ParentProcessId)" -ErrorAction SilentlyContinue }
  $rootPattern = [regex]::Escape($root)
  $isProject = $node -and ($node.CommandLine -match 'server\.js') -and (($parent -and $parent.CommandLine -match $rootPattern) -or ($node.CommandLine -match $rootPattern))
  return [pscustomobject]@{ Listener = $listener; Node = $node; Parent = $parent; IsProject = [bool]$isProject }
}

function Append-NodeLine([object]$Line) {
  Add-Content -LiteralPath $log -Value ([string]$Line) -Encoding utf8
  $script:nodeLogLineCount += 1
  if (($script:nodeLogLineCount % 256) -eq 0) { Rotate-Log }
}

function Start-ProjectWatchdog([int]$ExpectedNodePid = 0) {
  $watchdogPath = Join-Path $root 'health-watchdog.ps1'
  $watchdogPattern = [regex]::Escape($watchdogPath)
  $portPattern = '(?i)(?:^|\s)-Port\s+["'']?' + [regex]::Escape([string]$Port) + '(?:["'']?\s|$)'
  $staleWatchdogs = @(
    Get-CimInstance Win32_Process -ErrorAction SilentlyContinue |
      Where-Object {
        $_.Name -match '^(powershell|pwsh)(\.exe)?$' -and
        $_.CommandLine -and
        $_.CommandLine -match $watchdogPattern -and
        $_.CommandLine -match $portPattern
      }
  )
  foreach ($process in $staleWatchdogs) {
    $stalePid = [int]$process.ProcessId
    if (Get-Process -Id $stalePid -ErrorAction SilentlyContinue) {
      try {
        Stop-Process -Id $stalePid -Force -ErrorAction Stop
      } catch {
        Write-SupervisorLog "stop_stale_watchdog_failed pid=$stalePid port=$Port error=$($_.Exception.Message)"
        throw
      }
    }
  }
  $watchdogStopDeadline = (Get-Date).AddSeconds(5)
  while ((Get-Date) -lt $watchdogStopDeadline) {
    $remaining = @($staleWatchdogs | Where-Object { Get-Process -Id ([int]$_.ProcessId) -ErrorAction SilentlyContinue })
    if ($remaining.Count -eq 0) { break }
    Start-Sleep -Milliseconds 100
  }
  $remaining = @($staleWatchdogs | Where-Object { Get-Process -Id ([int]$_.ProcessId) -ErrorAction SilentlyContinue })
  if ($remaining.Count -gt 0) {
    throw "stale watchdog did not exit; pid=$($remaining[0].ProcessId) port=$Port"
  }
  foreach ($process in $staleWatchdogs) {
    Write-SupervisorLog "stopped_stale_watchdog pid=$($process.ProcessId) port=$Port"
  }

  $arguments = @(
    '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $watchdogPath,
    '-Port', [string]$Port,
    '-SupervisorPid', [string]$PID
  )
  if ($ExpectedNodePid -gt 0) { $arguments += @('-ExpectedNodePid', [string]$ExpectedNodePid) }
  $process = Start-Process 'powershell.exe' -WindowStyle Hidden -PassThru -ArgumentList $arguments
  Start-Sleep -Milliseconds 200
  if ($process.HasExited) {
    throw "watchdog exited during startup; exit_code=$($process.ExitCode) port=$Port"
  }
  Write-SupervisorLog "started_watchdog pid=$($process.Id) port=$Port expected_node_pid=$ExpectedNodePid supervisor_pid=$PID"
  return $process
}

try {
  $lock = [System.IO.File]::Open($lockPath, [System.IO.FileMode]::OpenOrCreate, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::None)
} catch {
  exit 0
}

Push-Location -LiteralPath $root
try {
  $initial = Get-ListenerInfo
  if ($initial -and -not $initial.IsProject) {
    Write-SupervisorLog "port_conflict port=$Port pid=$($initial.Listener.OwningProcess); exiting"
    exit 2
  }
  $adoptExisting = [bool]$initial
  if ($adoptExisting) {
    Write-SupervisorLog "adopting_existing_node port=$Port pid=$($initial.Listener.OwningProcess)"
  }
  $delay = [Math]::Max(1, $MinRestartDelaySeconds)
  while ($true) {
    $existing = Get-ListenerInfo
    if ($existing) {
      if (-not $existing.IsProject) {
        Write-SupervisorLog "port_conflict port=$Port pid=$($existing.Listener.OwningProcess); exiting"
        exit 2
      }
      $started = Get-Date
      Write-SupervisorLog "monitoring_existing_node port=$Port pid=$($existing.Listener.OwningProcess)"
      $watchdogProcess = $null
      try {
        $watchdogProcess = Start-ProjectWatchdog -ExpectedNodePid ([int]$existing.Listener.OwningProcess)
        Wait-Process -Id $existing.Listener.OwningProcess -ErrorAction Stop
      } catch {
        Write-SupervisorLog "adopted_node_monitor_error=$($_.Exception.Message)"
      } finally {
        if ($watchdogProcess -and -not $watchdogProcess.HasExited) {
          Stop-Process -Id $watchdogProcess.Id -Force -ErrorAction SilentlyContinue
        }
      }
      $exitCode = 'adopted_exit'
      $runSeconds = [Math]::Round(((Get-Date) - $started).TotalSeconds, 1)
      if ($runSeconds -ge $HealthyRunSeconds) {
        $delay = [Math]::Max(1, $MinRestartDelaySeconds)
      } else {
        $delay = [Math]::Min($MaxRestartDelaySeconds, [Math]::Max($MinRestartDelaySeconds, $delay * 2))
      }
      Write-SupervisorLog "adopted_node_exit=$exitCode run_seconds=$runSeconds restart_delay_seconds=$delay"
      Start-Sleep -Seconds $delay
      continue
    }

    $started = Get-Date
    Write-SupervisorLog "starting node port=$Port"
    $oldHttpProxy = $env:HTTP_PROXY
    $oldHttpsProxy = $env:HTTPS_PROXY
    $oldNoProxy = $env:NO_PROXY
    $oldHost = $env:HOST
    $oldPort = $env:PORT
    $oldStreamResponseMode = $env:STREAM_RESPONSE_MODE
    $oldStreamMaxAttempts = $env:STREAM_MAX_ATTEMPTS
    $oldStreamTotalTimeoutMs = $env:STREAM_TOTAL_TIMEOUT_MS
    $oldStreamIdleTimeoutMs = $env:STREAM_IDLE_TIMEOUT_MS
    $oldUpstreamMaxAttempts = $env:UPSTREAM_MAX_ATTEMPTS
    $oldUpstreamRetryBaseDelayMs = $env:UPSTREAM_RETRY_BASE_DELAY_MS
    $oldUpstreamTotalTimeoutMs = $env:UPSTREAM_TOTAL_TIMEOUT_MS
    $useProxy = -not [string]::IsNullOrWhiteSpace($UpstreamProxy) -and $UpstreamProxy -notmatch '^(direct|none)$'
    if ($useProxy) {
      $env:HTTP_PROXY = $UpstreamProxy
      $env:HTTPS_PROXY = $UpstreamProxy
    } else {
      Remove-Item Env:HTTP_PROXY -ErrorAction SilentlyContinue
      Remove-Item Env:HTTPS_PROXY -ErrorAction SilentlyContinue
    }
    $env:NO_PROXY = if ($oldNoProxy) { "$oldNoProxy,localhost,127.0.0.1,::1" } else { 'localhost,127.0.0.1,::1' }
    $env:HOST = '127.0.0.1'
    $env:PORT = [string]$Port
    # All entry points stream immediately; buffering requires an explicit opt-in.
    $env:STREAM_RESPONSE_MODE = if ($env:HOT_SWITCH_FAST_MODE -eq '0') { 'buffered' } else { 'passthrough' }
    $env:STREAM_MAX_ATTEMPTS = if (-not [string]::IsNullOrWhiteSpace($oldStreamMaxAttempts)) { $oldStreamMaxAttempts } elseif ($env:HOT_SWITCH_FAST_MODE -eq '0') { '3' } else { '2' }
    $env:STREAM_TOTAL_TIMEOUT_MS = if (-not [string]::IsNullOrWhiteSpace($oldStreamTotalTimeoutMs)) { $oldStreamTotalTimeoutMs } elseif ($env:HOT_SWITCH_FAST_MODE -eq '0') { '900000' } else { '0' }
    $env:STREAM_IDLE_TIMEOUT_MS = if (-not [string]::IsNullOrWhiteSpace($oldStreamIdleTimeoutMs)) { $oldStreamIdleTimeoutMs } else { '300000' }
    $env:UPSTREAM_MAX_ATTEMPTS = if ($env:HOT_SWITCH_FAST_MODE -eq '0') { '' } else { '3' }
    $env:UPSTREAM_RETRY_BASE_DELAY_MS = if ($env:HOT_SWITCH_FAST_MODE -eq '0') { '' } else { '250' }
    $env:UPSTREAM_TOTAL_TIMEOUT_MS = if ($env:HOT_SWITCH_FAST_MODE -eq '0') { '' } else { '180000' }
    $proxyLabel = if ($useProxy) { $UpstreamProxy } else { 'direct' }
    Write-SupervisorLog "starting node port=$Port stream_mode=$($env:STREAM_RESPONSE_MODE) proxy=$proxyLabel"
    $watchdogProcess = $null
    try {
      $watchdogProcess = Start-ProjectWatchdog
      # Native stderr is expected for upstream failures. Do not let PowerShell
      # promote those lines into a terminating supervisor exception.
      $savedErrorActionPreference = $ErrorActionPreference
      $hasNativeErrorPreference = Test-Path -LiteralPath 'variable:PSNativeCommandUseErrorActionPreference'
      $savedNativeErrorPreference = if ($hasNativeErrorPreference) { $PSNativeCommandUseErrorActionPreference } else { $null }
      $ErrorActionPreference = 'Continue'
      if ($hasNativeErrorPreference) { $PSNativeCommandUseErrorActionPreference = $false }
      try {
        # Keep the absolute entry path in the process command line so a new
        # monitor can identify/adopt the project even if this supervisor is
        # terminated and Windows reparents the Node child.
        $nodeArguments = @()
        if ($useProxy) { $nodeArguments += '--use-env-proxy' }
        # The project may resolve to a bundled/portable Node runtime whose
        # report flags are unavailable. Runtime-independent diagnostics are
        # already recorded by server.js and the supervisor log; do not make
        # service startup depend on optional Node CLI flags.
        $ensureNodeScript = Join-Path $root 'ensure-node.ps1'
        $nodeExecutable = if (Test-Path -LiteralPath $ensureNodeScript -PathType Leaf) {
          (& $ensureNodeScript -ProjectRoot $root | Select-Object -Last 1).Trim()
        } else {
          'node'
        }
        $nodeArguments += (Join-Path $root 'server.js')
        & $nodeExecutable @nodeArguments 2>&1 | ForEach-Object { Append-NodeLine $_ }
        $exitCode = if ($null -ne $LASTEXITCODE) { $LASTEXITCODE } else { 0 }
      } finally {
        $ErrorActionPreference = $savedErrorActionPreference
        if ($hasNativeErrorPreference) { $PSNativeCommandUseErrorActionPreference = $savedNativeErrorPreference }
      }
    } catch {
      $exitCode = -1
      Write-SupervisorLog "node_start_error=$($_.Exception.Message)"
    } finally {
      if ($watchdogProcess -and -not $watchdogProcess.HasExited) {
        Stop-Process -Id $watchdogProcess.Id -Force -ErrorAction SilentlyContinue
      }
      if ($null -eq $oldHttpProxy) { Remove-Item Env:HTTP_PROXY -ErrorAction SilentlyContinue } else { $env:HTTP_PROXY = $oldHttpProxy }
      if ($null -eq $oldHttpsProxy) { Remove-Item Env:HTTPS_PROXY -ErrorAction SilentlyContinue } else { $env:HTTPS_PROXY = $oldHttpsProxy }
      if ($null -eq $oldNoProxy) { Remove-Item Env:NO_PROXY -ErrorAction SilentlyContinue } else { $env:NO_PROXY = $oldNoProxy }
      if ($null -eq $oldHost) { Remove-Item Env:HOST -ErrorAction SilentlyContinue } else { $env:HOST = $oldHost }
      if ($null -eq $oldPort) { Remove-Item Env:PORT -ErrorAction SilentlyContinue } else { $env:PORT = $oldPort }
      if ($null -eq $oldStreamResponseMode) { Remove-Item Env:STREAM_RESPONSE_MODE -ErrorAction SilentlyContinue } else { $env:STREAM_RESPONSE_MODE = $oldStreamResponseMode }
      if ($null -eq $oldStreamMaxAttempts) { Remove-Item Env:STREAM_MAX_ATTEMPTS -ErrorAction SilentlyContinue } else { $env:STREAM_MAX_ATTEMPTS = $oldStreamMaxAttempts }
      if ($null -eq $oldStreamTotalTimeoutMs) { Remove-Item Env:STREAM_TOTAL_TIMEOUT_MS -ErrorAction SilentlyContinue } else { $env:STREAM_TOTAL_TIMEOUT_MS = $oldStreamTotalTimeoutMs }
      if ($null -eq $oldStreamIdleTimeoutMs) { Remove-Item Env:STREAM_IDLE_TIMEOUT_MS -ErrorAction SilentlyContinue } else { $env:STREAM_IDLE_TIMEOUT_MS = $oldStreamIdleTimeoutMs }
      if ($null -eq $oldUpstreamMaxAttempts) { Remove-Item Env:UPSTREAM_MAX_ATTEMPTS -ErrorAction SilentlyContinue } else { $env:UPSTREAM_MAX_ATTEMPTS = $oldUpstreamMaxAttempts }
      if ($null -eq $oldUpstreamRetryBaseDelayMs) { Remove-Item Env:UPSTREAM_RETRY_BASE_DELAY_MS -ErrorAction SilentlyContinue } else { $env:UPSTREAM_RETRY_BASE_DELAY_MS = $oldUpstreamRetryBaseDelayMs }
      if ($null -eq $oldUpstreamTotalTimeoutMs) { Remove-Item Env:UPSTREAM_TOTAL_TIMEOUT_MS -ErrorAction SilentlyContinue } else { $env:UPSTREAM_TOTAL_TIMEOUT_MS = $oldUpstreamTotalTimeoutMs }
    }

    $runSeconds = [Math]::Round(((Get-Date) - $started).TotalSeconds, 1)
    if ($runSeconds -ge $HealthyRunSeconds) {
      $delay = [Math]::Max(1, $MinRestartDelaySeconds)
    } else {
      $delay = [Math]::Min($MaxRestartDelaySeconds, [Math]::Max($MinRestartDelaySeconds, $delay * 2))
    }
    Write-SupervisorLog "node_exit=$exitCode run_seconds=$runSeconds restart_delay_seconds=$delay"
    Start-Sleep -Seconds $delay
  }
} finally {
  Pop-Location
  if ($lock) { $lock.Dispose() }
}
