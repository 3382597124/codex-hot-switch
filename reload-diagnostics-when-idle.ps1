param(
  [ValidateRange(1,65535)][int]$Port = 17890,
  [ValidateRange(5,900)][int]$MaxWaitSeconds = 600,
  [ValidateRange(1,99)][int]$ExpectedDiagnosticsVersion = 3,
  [switch]$CheckOnly
)

$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot
$entry = Join-Path $root 'server.js'
$supervisor = Join-Path $root 'supervisor.ps1'
$log = Join-Path $root 'data\restart.log'
$lock = $null

function Write-ReloadLog([string]$Message) {
  "$(Get-Date -Format o) diagnostics_idle_reload $Message" | Add-Content -LiteralPath $log -Encoding UTF8
}
function Read-Health {
  Invoke-RestMethod "http://127.0.0.1:$Port/health" -Proxy $null -TimeoutSec 3
}
function Get-VerifiedOwner {
  $listener = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction Stop | Select-Object -First 1
  $owner = Get-CimInstance Win32_Process -Filter "ProcessId=$($listener.OwningProcess)"
  if (-not $owner -or $owner.Name -ine 'node.exe' -or $owner.CommandLine -notmatch [regex]::Escape($entry)) {
    throw 'Listener is not this project Node process; no process stopped'
  }
  $parent = Get-CimInstance Win32_Process -Filter "ProcessId=$($owner.ParentProcessId)"
  if (-not $parent -or $parent.CommandLine -notmatch [regex]::Escape($supervisor)) {
    throw 'Project supervisor not verified; no process stopped'
  }
  return $owner
}

try {
  if ($CheckOnly) {
    $health = Read-Health
    $owner = Get-VerifiedOwner
    [pscustomobject]@{ Mode='check_only'; ProcessPid=$owner.ProcessId; ActiveRequests=$health.runtime.activeProxyRequests;
      DiagnosticsVersion=$health.runtime.diagnosticsVersion; SupervisorVerified=$true } | ConvertTo-Json -Compress
    exit 0
  }
  try {
    $lock = [System.IO.File]::Open((Join-Path $root 'data\diagnostics-reload.lock'),
      [System.IO.FileMode]::OpenOrCreate, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::None)
  } catch { Write-Output 'An idle reload helper already holds the lock'; exit 0 }
  Write-ReloadLog "waiting port=$Port max_wait_seconds=$MaxWaitSeconds"
  $deadline = (Get-Date).AddSeconds($MaxWaitSeconds)
  $idleSince = $null
  while ((Get-Date) -lt $deadline) {
    $health = Read-Health
    if ($health.runtime.diagnosticsVersion -ge $ExpectedDiagnosticsVersion) { Write-ReloadLog 'already_current'; exit 0 }
    if ($health.runtime.activeProxyRequests -eq 0) {
      if ($null -eq $idleSince) { $idleSince = Get-Date }
      if (((Get-Date)-$idleSince).TotalSeconds -ge 2) {
        $owner = Get-VerifiedOwner
        $initial = Read-Health
        if ($initial.runtime.activeProxyRequests -ne 0) { $idleSince=$null; continue }
        $configFile = Join-Path $root 'data\configs.json'
        $configHash = (Get-FileHash -LiteralPath $configFile -Algorithm SHA256).Hash
        Write-ReloadLog "reloading old_pid=$($owner.ProcessId) active_proxy_requests=0"
        # Stop only the verified Node, never the supervisor, monitor or Codex.
        Stop-Process -Id $owner.ProcessId -Force
        $after = $null
        for ($i=0; $i -lt 30; $i++) {
          Start-Sleep -Seconds 1
          try {
            $candidate = Read-Health
            if ($candidate.ok -and $candidate.runtime.diagnosticsVersion -ge $ExpectedDiagnosticsVersion -and $candidate.runtime.processPid -ne $owner.ProcessId) {
              $after=$candidate; break
            }
          } catch {}
        }
        if (-not $after) { throw 'Supervisor recovery not confirmed within 30 seconds; inspect supervisor.log' }
        if ((Get-FileHash -LiteralPath $configFile -Algorithm SHA256).Hash -ne $configHash) {
          throw 'Configuration changed concurrently during reload; not overwritten'
        }
        foreach ($field in @('streamResponseMode','upstreamProxyMode','maxAttempts','streamMaxAttempts','streamTotalTimeoutMs','streamIdleTimeoutMs')) {
          if ($initial.runtime.$field -ne $after.runtime.$field) { throw "Runtime setting changed: $field" }
        }
        Write-ReloadLog "verified old_pid=$($owner.ProcessId) new_pid=$($after.runtime.processPid) diagnostics_version=$($after.runtime.diagnosticsVersion) configuration_unchanged=true"
        exit 0
      }
    } else { $idleSince = $null }
    Start-Sleep -Milliseconds 500
  }
  Write-ReloadLog 'deferred_busy no_process_stopped=true'
  exit 3
} catch {
  Write-ReloadLog "failed=$($_.Exception.Message)"
  exit 1
} finally {
  if ($lock) { $lock.Dispose() }
}
