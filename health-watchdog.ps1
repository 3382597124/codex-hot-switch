param(
  [int]$Port = 17890,
  [int]$IntervalSeconds = 10,
  [int]$FailureThreshold = 3,
  [int]$ExpectedNodePid = 0,
  [int]$SupervisorPid = 0
)

$ErrorActionPreference = 'SilentlyContinue'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$rootPattern = [regex]::Escape($root)
$dataDir = Join-Path $root 'data'
$log = Join-Path $dataDir 'watchdog.log'
$lockPath = Join-Path $dataDir "watchdog-$Port.lock"
$failures = 0
$boundNodePid = [Math]::Max(0, $ExpectedNodePid)
New-Item -ItemType Directory -Force -Path $dataDir | Out-Null

function Rotate-WatchdogLog {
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

function Write-WatchdogLog([string]$Message) {
  Rotate-WatchdogLog
  "$(Get-Date -Format o) watchdog $Message" | Add-Content -LiteralPath $log -Encoding UTF8
}

function Test-ExpectedSupervisor {
  if ($SupervisorPid -le 0) { return $true }
  $supervisor = Get-CimInstance Win32_Process -Filter "ProcessId=$SupervisorPid"
  return [bool]($supervisor -and $supervisor.CommandLine -and
    $supervisor.CommandLine -match 'supervisor\.ps1' -and
    $supervisor.CommandLine -match $rootPattern)
}

try {
  $lock = [System.IO.File]::Open($lockPath, [System.IO.FileMode]::OpenOrCreate, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::None)
} catch {
  exit 0
}

try {
  while ($true) {
    if (-not (Test-ExpectedSupervisor)) {
      Write-WatchdogLog "supervisor_gone supervisor_pid=$SupervisorPid port=$Port; exiting"
      exit 0
    }

    $listener = Get-NetTCPConnection -LocalPort $Port -State Listen | Select-Object -First 1
    if (-not $listener) {
      # A newly launched Node may not have opened the port yet. Stay alive only
      # while the owning supervisor is still alive.
      if ($SupervisorPid -gt 0) {
        Start-Sleep -Seconds ([Math]::Max(1, $IntervalSeconds))
        continue
      }
      exit 0
    }

    if ($boundNodePid -eq 0) { $boundNodePid = [int]$listener.OwningProcess }
    if ([int]$listener.OwningProcess -ne $boundNodePid) {
      Write-WatchdogLog "listener_pid_changed expected_pid=$boundNodePid actual_pid=$($listener.OwningProcess) port=$Port; exiting"
      exit 0
    }

    $node = Get-CimInstance Win32_Process -Filter "ProcessId=$boundNodePid"
    $parent = if ($node) { Get-CimInstance Win32_Process -Filter "ProcessId=$($node.ParentProcessId)" }
    $isProject = $node -and ($node.CommandLine -match 'server\.js') -and (($node.CommandLine -match $rootPattern) -or ($parent -and $parent.CommandLine -match $rootPattern))
    if (-not $isProject) { exit 0 }

    try {
      $health = Invoke-RestMethod "http://127.0.0.1:$Port/health" -Proxy $null -TimeoutSec 3
      if ($health.ok) { $failures = 0 } else { $failures += 1 }
    } catch {
      $failures += 1
    }

    if ($failures -ge [Math]::Max(1, $FailureThreshold)) {
      Write-WatchdogLog "restarting pid=$boundNodePid port=$Port failures=$failures"
      Stop-Process -Id $boundNodePid -Force -ErrorAction SilentlyContinue
      exit 0
    }
    Start-Sleep -Seconds ([Math]::Max(1, $IntervalSeconds))
  }
} finally {
  if ($lock) { $lock.Dispose() }
}
