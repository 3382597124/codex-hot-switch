param(
  [int]$DelaySeconds = 45,
  [int]$Port = 17890,
  [int]$HealthWaitSeconds = 30,
  [int]$IdleStableSeconds = 2,
  [int]$MaxIdleWaitSeconds = 600,
  [int]$IdlePollMilliseconds = 500,
  [switch]$Force
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$log = Join-Path $root 'data\restart.log'
$rootPattern = [regex]::Escape($root)
$supervisorPath = Join-Path $root 'supervisor.ps1'
$supervisorPattern = [regex]::Escape($supervisorPath)
$monitorPath = Join-Path $root 'autostart-current-project.ps1'
$monitorPattern = [regex]::Escape($monitorPath)
$startCmdPattern = [regex]::Escape((Join-Path $root 'start.cmd'))
$watchdogPath = Join-Path $root 'health-watchdog.ps1'
$watchdogPattern = [regex]::Escape($watchdogPath)
$dataDir = Join-Path $root 'data'
New-Item -ItemType Directory -Force -Path $dataDir | Out-Null

function Rotate-RestartLog {
  if (-not (Test-Path -LiteralPath $log)) { return }
  if ((Get-Item -LiteralPath $log).Length -lt 5MB) { return }
  if (Test-Path -LiteralPath "$log.3") { Remove-Item -LiteralPath "$log.3" -Force }
  foreach ($suffix in 2, 1) {
    $source = "$log.$suffix"
    if (Test-Path -LiteralPath $source) {
      Move-Item -LiteralPath $source -Destination "$log.$($suffix + 1)" -Force
    }
  }
  Move-Item -LiteralPath $log -Destination "$log.1" -Force
}

function Write-RestartLog([string]$Message) {
  Rotate-RestartLog
  "$(Get-Date -Format o) $Message" | Add-Content -LiteralPath $log -Encoding UTF8
}

function Get-ProjectNodes {
  @(
    Get-CimInstance Win32_Process -ErrorAction SilentlyContinue |
      Where-Object {
        $_.Name -ieq 'node.exe' -and
        $_.CommandLine -and
        $_.CommandLine -match $rootPattern -and
        $_.CommandLine -match '(?i)server\.js'
      }
  )
}

function Get-ProjectSupervisors {
  @(
    Get-CimInstance Win32_Process -ErrorAction SilentlyContinue |
      Where-Object {
        $_.Name -match '^(powershell|pwsh)(\.exe)?$' -and
        $_.CommandLine -and
        $_.CommandLine -match $supervisorPattern
      }
  )
}

function Get-ProjectMonitors {
  @(
    Get-CimInstance Win32_Process -ErrorAction SilentlyContinue |
      Where-Object {
        $_.Name -match '^(powershell|pwsh)(\.exe)?$' -and
        $_.CommandLine -and
        $_.CommandLine -match $monitorPattern -and
        $_.CommandLine -match '(?i)(^|\s)-Monitor(\s|$)'
      }
  )
}

function Get-ProjectLaunchers {
  @(
    Get-CimInstance Win32_Process -ErrorAction SilentlyContinue |
      Where-Object {
        $_.Name -ieq 'cmd.exe' -and
        $_.CommandLine -and
        $_.CommandLine -match $startCmdPattern
      }
  )
}

function Get-ProjectWatchdogs {
  $portPattern = '(?i)(?:^|\s)-Port\s+["'']?' + [regex]::Escape([string]$Port) + '(?:["'']?\s|$)'
  @(
    Get-CimInstance Win32_Process -ErrorAction SilentlyContinue |
      Where-Object {
        $_.Name -match '^(powershell|pwsh)(\.exe)?$' -and
        $_.CommandLine -and
        $_.CommandLine -match $watchdogPattern -and
        $_.CommandLine -match $portPattern
      }
  )
}

function Stop-ProjectProcess([object]$Process, [string]$Role) {
  if (-not $Process) { return }
  try {
    $processId = [int]$Process.ProcessId
    Stop-Process -Id $processId -Force -ErrorAction Stop
    $stopDeadline = (Get-Date).AddSeconds(5)
    while ((Get-Date) -lt $stopDeadline -and (Get-Process -Id $processId -ErrorAction SilentlyContinue)) {
      Start-Sleep -Milliseconds 100
    }
    if (Get-Process -Id $processId -ErrorAction SilentlyContinue) {
      throw "process did not exit"
    }
    Write-RestartLog "stopped_$Role pid=$($Process.ProcessId)"
  } catch {
    Write-RestartLog "stop_failed role=$Role pid=$($Process.ProcessId) error=$($_.Exception.Message)"
    throw
  }
}

function Invoke-AdminAction([string]$Action) {
  $headers = @{}
  if (-not [string]::IsNullOrWhiteSpace($env:HOT_SWITCH_ADMIN_TOKEN)) {
    $headers['x-hot-switch-admin-token'] = $env:HOT_SWITCH_ADMIN_TOKEN
  }
  Invoke-RestMethod "http://127.0.0.1:$Port/api/admin/$Action" -Method Post -Headers $headers -Proxy $null -TimeoutSec 5
}

Start-Sleep -Seconds ([Math]::Max(0, $DelaySeconds))

$drainEnabled = $false
$stoppingStarted = $false
try {
  $listener = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue |
    Select-Object -First 1
  if ($listener) {
    $owner = Get-CimInstance Win32_Process -Filter "ProcessId=$($listener.OwningProcess)" -ErrorAction SilentlyContinue
    $ownerIsProject = $owner -and
      ($owner.Name -ieq 'node.exe') -and
      ($owner.CommandLine -match '(?i)server\.js') -and
      ($owner.CommandLine -match $rootPattern)
    if (-not $ownerIsProject) {
      Write-RestartLog "restart_skipped=port_$Port is occupied by an unrelated process pid=$($listener.OwningProcess)"
      exit 2
    }
  }

  if ($listener -and -not $Force) {
    try {
      $drain = Invoke-AdminAction 'drain'
      $drainEnabled = [bool]$drain.draining
      if ($drainEnabled) { Write-RestartLog "drain_enabled port=$Port active_requests=$($drain.activeProxyRequests)" }
    } catch {
      # Older service versions do not expose the drain endpoint. Continue with
      # the bounded idle wait so this updater can safely deploy that endpoint.
      Write-RestartLog "drain_unavailable port=$Port error=$($_.Exception.Message)"
    }
    $idleSince = $null
    $idleDeadline = (Get-Date).AddSeconds([Math]::Max(0, $MaxIdleWaitSeconds))
    Write-RestartLog "waiting_for_idle port=$Port stable_seconds=$IdleStableSeconds max_wait_seconds=$MaxIdleWaitSeconds"
    while ($true) {
      $activeRequests = $null
      $diagnosticPending = $null
      try {
        $healthBeforeRestart = Invoke-RestMethod "http://127.0.0.1:$Port/health" -Proxy $null -TimeoutSec 3
        if ($null -ne $healthBeforeRestart.runtime.activeProxyRequests) {
          $activeRequests = [int]$healthBeforeRestart.runtime.activeProxyRequests
        }
        if ($null -ne $healthBeforeRestart.runtime.diagnosticLog.pending) {
          $diagnosticPending = [int]$healthBeforeRestart.runtime.diagnosticLog.pending
        }
      } catch {
        Write-RestartLog "idle_probe_failed port=$Port error=$($_.Exception.Message)"
      }

      if ($null -ne $activeRequests -and $activeRequests -eq 0 -and ($null -eq $diagnosticPending -or $diagnosticPending -eq 0)) {
        if (-not $idleSince) { $idleSince = Get-Date }
        if (((Get-Date) - $idleSince).TotalSeconds -ge [Math]::Max(0, $IdleStableSeconds)) {
          Write-RestartLog "idle_confirmed port=$Port stable_seconds=$([Math]::Round(((Get-Date) - $idleSince).TotalSeconds, 1))"
          break
        }
      } else {
        $idleSince = $null
      }

      if ((Get-Date) -ge $idleDeadline) {
        if ($drainEnabled) {
          try { Invoke-AdminAction 'resume' | Out-Null; Write-RestartLog "drain_resumed port=$Port reason=idle_timeout" } catch {}
        }
        Write-RestartLog "restart_cancelled_busy port=$Port active_requests=$activeRequests waited_seconds=$MaxIdleWaitSeconds"
        exit 3
      }
      Start-Sleep -Milliseconds ([Math]::Max(100, $IdlePollMilliseconds))
    }
  } elseif ($listener -and $Force) {
    Write-RestartLog "force_restart_requested port=$Port active_requests=unknown"
  }

  # Do not rely on the Node parent PID. Windows can reparent a detached Node
  # child, leaving the old supervisor alive or invisible to a parent-chain check.
  # Stop every process that is unambiguously tied to this project, then start a
  # fresh supervisor with the current low-latency environment.
  $monitors = @(Get-ProjectMonitors)
  $supervisors = @(Get-ProjectSupervisors)
  $launchers = @(Get-ProjectLaunchers)
  $watchdogs = @(Get-ProjectWatchdogs)
  $nodes = @(Get-ProjectNodes)
  $stoppingStarted = $true
  foreach ($process in $monitors) { Stop-ProjectProcess $process 'monitor' }
  foreach ($process in $watchdogs) { Stop-ProjectProcess $process 'watchdog' }
  foreach ($process in $supervisors) { Stop-ProjectProcess $process 'supervisor' }
  foreach ($process in $launchers) { Stop-ProjectProcess $process 'launcher' }
  foreach ($process in $nodes) { Stop-ProjectProcess $process 'node' }

  $deadline = (Get-Date).AddSeconds(15)
  do {
    $stillListening = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue |
      Select-Object -First 1
    if (-not $stillListening) { break }
    Start-Sleep -Milliseconds 500
  } while ((Get-Date) -lt $deadline)
  if ($stillListening) {
    $remaining = Get-CimInstance Win32_Process -Filter "ProcessId=$($stillListening.OwningProcess)" -ErrorAction SilentlyContinue
    $remainingIsProject = $remaining -and $remaining.CommandLine -match $rootPattern -and $remaining.CommandLine -match '(?i)server\.js'
    if ($remainingIsProject) {
      Stop-ProjectProcess $remaining 'remaining_node'
      Start-Sleep -Seconds 2
    } else {
      throw "project listener did not stop; pid=$($stillListening.OwningProcess)"
    }
  }

  $powershellPath = Join-Path $env:WINDIR 'System32\WindowsPowerShell\v1.0\powershell.exe'
  $startedSupervisor = Start-Process -FilePath $powershellPath -WorkingDirectory $root -WindowStyle Hidden -PassThru -ArgumentList @(
    '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $supervisorPath,
    '-Port', [string]$Port
  )
  Write-RestartLog "started_supervisor pid=$($startedSupervisor.Id) port=$Port"

  $health = $null
  for ($attempt = 0; $attempt -lt [Math]::Max(1, $HealthWaitSeconds); $attempt++) {
    if ($startedSupervisor.HasExited) {
      throw "supervisor exited before health recovery; exit_code=$($startedSupervisor.ExitCode)"
    }
    try {
      $candidate = Invoke-RestMethod "http://127.0.0.1:$Port/health" -Proxy $null -TimeoutSec 3
      if ($candidate.ok) { $health = $candidate; break }
    } catch {}
    Start-Sleep -Seconds 1
  }
  if (-not $health) { throw "health check did not recover within $HealthWaitSeconds seconds" }
  # Reload the monitor script too. It contains the locale/provider guards, so
  # leaving an older monitor resident would keep the previous behavior after a
  # code update. The lock in autostart-current-project.ps1 makes this safe if
  # the scheduled task starts at the same time.
  $monitorProcess = Start-Process -FilePath $powershellPath -WorkingDirectory $root -WindowStyle Hidden -PassThru -ArgumentList @(
    '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $monitorPath,
    '-Port', [string]$Port, '-Monitor', '-NoWait'
  )
  Write-RestartLog "started_monitor pid=$($monitorProcess.Id) port=$Port"
  Write-RestartLog "restart_ok=$($health.ok) active=$($health.active.name) stream=$($health.runtime.streamResponseMode) proxy=$($health.runtime.upstreamProxyMode) attempts=$($health.runtime.maxAttempts)"
} catch {
  if ($drainEnabled -and -not $stoppingStarted) {
    try { Invoke-AdminAction 'resume' | Out-Null; Write-RestartLog "drain_resumed port=$Port reason=restart_error" } catch {}
  }
  Write-RestartLog "restart_failed=$($_.Exception.Message)"
  exit 1
}

exit 0
