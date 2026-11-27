[CmdletBinding()]
param(
  [string]$CodexHome = '',
  [ValidateNotNullOrEmpty()]
  [string]$Locale = 'zh-CN',
  [ValidateRange(250, 15000)]
  [int]$TimeoutMilliseconds = 2500
)

# This helper is deliberately best-effort.  The desktop app owns the already
# running app-server stdio connection, so an external switcher can only refresh
# the renderer when Codex exposes its control socket.  A missing socket must
# not make a provider switch fail; the config file is still repaired by the
# caller and Codex can be reopened as a fallback.
$ErrorActionPreference = 'Stop'

if ([string]::IsNullOrWhiteSpace($CodexHome)) {
  $CodexHome = if (-not [string]::IsNullOrWhiteSpace($env:CODEX_HOME)) {
    [System.IO.Path]::GetFullPath($env:CODEX_HOME)
  } else {
    Join-Path $env:USERPROFILE '.codex'
  }
} else {
  $CodexHome = [System.IO.Path]::GetFullPath($CodexHome)
}

function Write-RefreshStatus([string]$Message) {
  Write-Output ("ui_locale_refresh_{0}" -f $Message)
}

function Get-CodexExecutable {
  if (-not [string]::IsNullOrWhiteSpace($env:CODEX_EXE) -and
      (Test-Path -LiteralPath $env:CODEX_EXE -PathType Leaf)) {
    return [System.IO.Path]::GetFullPath($env:CODEX_EXE)
  }

  try {
    $command = Get-Command codex.exe -ErrorAction SilentlyContinue
    if ($command -and (Test-Path -LiteralPath $command.Source -PathType Leaf)) {
      return [System.IO.Path]::GetFullPath($command.Source)
    }
  } catch {}

  $binRoot = Join-Path $env:LOCALAPPDATA 'OpenAI\Codex\bin'
  if (Test-Path -LiteralPath $binRoot -PathType Container) {
    $candidate = Get-ChildItem -LiteralPath $binRoot -Directory -ErrorAction SilentlyContinue |
      ForEach-Object { Join-Path $_.FullName 'codex.exe' } |
      Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } |
      Sort-Object { (Get-Item -LiteralPath $_).LastWriteTimeUtc } -Descending |
      Select-Object -First 1
    if ($candidate) { return [System.IO.Path]::GetFullPath($candidate) }
  }
  return $null
}

function Get-ControlSocketCandidates {
  $paths = New-Object System.Collections.Generic.List[string]
  foreach ($name in @(
    'CODEX_APP_SERVER_SOCKET',
    'CODEX_APP_SERVER_CONTROL_SOCKET',
    'CODEX_APP_SERVER_CONTROL_SOCK'
  )) {
    $value = [Environment]::GetEnvironmentVariable($name)
    if (-not [string]::IsNullOrWhiteSpace($value)) { [void]$paths.Add($value) }
  }
  [void]$paths.Add((Join-Path $CodexHome 'app-server-control\app-server-control.sock'))
  [void]$paths.Add((Join-Path $CodexHome 'app-server-control.sock'))

  $seen = @{}
  foreach ($path in $paths) {
    if ([string]::IsNullOrWhiteSpace($path)) { continue }
    try { $full = [System.IO.Path]::GetFullPath($path) } catch { continue }
    if ($seen.ContainsKey($full)) { continue }
    $seen[$full] = $true
    # Unix-domain sockets are represented as filesystem entries on supported
    # Windows builds.  Do not require a regular file; Get-Item is enough.
    if (Test-Path -LiteralPath $full) { Write-Output $full }
  }
}

function Convert-ToJsonLine($Value) {
  return ($Value | ConvertTo-Json -Compress -Depth 12)
}

function Send-JsonLine($Process, $Value) {
  $Process.StandardInput.WriteLine((Convert-ToJsonLine $Value))
  $Process.StandardInput.Flush()
}

function Wait-Response($Process, [int]$Id, [int]$TimeoutMs) {
  $deadline = [DateTime]::UtcNow.AddMilliseconds($TimeoutMs)
  while ([DateTime]::UtcNow -lt $deadline) {
    $remaining = [int][Math]::Max(1, ($deadline - [DateTime]::UtcNow).TotalMilliseconds)
    $lineTask = $Process.StandardOutput.ReadLineAsync()
    if (-not $lineTask.Wait($remaining)) { return $null }
    $line = $lineTask.Result
    if ($null -eq $line) { return $null }
    if ([string]::IsNullOrWhiteSpace($line)) { continue }
    try { $message = $line | ConvertFrom-Json -ErrorAction Stop } catch { continue }
    if ($null -ne $message.id -and ([int]$message.id -eq $Id)) { return $message }
  }
  return $null
}

function Invoke-LocaleRefresh([string]$SocketPath, [string]$CodexExe) {
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $CodexExe
  $psi.Arguments = 'app-server proxy --sock "' + $SocketPath.Replace('"', '\"') + '"'
  $psi.UseShellExecute = $false
  $psi.CreateNoWindow = $true
  $psi.RedirectStandardInput = $true
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  $psi.EnvironmentVariables['CODEX_HOME'] = $CodexHome
  $process = New-Object System.Diagnostics.Process
  $process.StartInfo = $psi
  try {
    if (-not $process.Start()) { return 'start_failed' }

    $initialize = [ordered]@{
      jsonrpc = '2.0'
      id = 1
      method = 'initialize'
      params = [ordered]@{
        clientInfo = [ordered]@{ name = 'codex-hot-switch'; title = 'Codex Hot Switch'; version = '1.0' }
        capabilities = [ordered]@{}
      }
    }
    Send-JsonLine $process $initialize
    $initResponse = Wait-Response $process 1 $TimeoutMilliseconds
    if ($null -eq $initResponse) { return 'initialize_timeout' }
    if ($null -ne $initResponse.error) { return ('initialize_error code={0}' -f $initResponse.error.code) }

    Send-JsonLine $process ([ordered]@{ jsonrpc = '2.0'; method = 'initialized'; params = [ordered]@{} })
    $batchWrite = [ordered]@{
      jsonrpc = '2.0'
      id = 2
      method = 'config/batchWrite'
      params = [ordered]@{
        edits = @([ordered]@{
          keyPath = 'desktop.localeOverride'
          mergeStrategy = 'upsert'
          value = $Locale
        })
        expectedVersion = $null
        filePath = $null
        reloadUserConfig = $true
      }
    }
    Send-JsonLine $process $batchWrite
    $writeResponse = Wait-Response $process 2 $TimeoutMilliseconds
    if ($null -eq $writeResponse) { return 'batch_write_timeout' }
    if ($null -ne $writeResponse.error) { return ('batch_write_error code={0}' -f $writeResponse.error.code) }
    return 'applied'
  } catch {
    return ('exception type={0}' -f $_.Exception.GetType().Name)
  } finally {
    try { if (-not $process.HasExited) { $process.Kill() } } catch {}
    try { $process.Dispose() } catch {}
  }
}

$codexExe = Get-CodexExecutable
if (-not $codexExe) {
  Write-RefreshStatus 'unavailable reason=codex_executable_missing'
  exit 0
}

$sockets = @(Get-ControlSocketCandidates)
if ($sockets.Count -eq 0) {
  Write-RefreshStatus 'unavailable reason=desktop_control_socket_missing'
  exit 0
}

foreach ($socket in $sockets) {
  $result = Invoke-LocaleRefresh $socket $codexExe
  if ($result -eq 'applied') {
    Write-RefreshStatus ("applied socket={0}" -f $socket)
    exit 0
  }
  Write-RefreshStatus ("attempt_failed socket={0} result={1}" -f $socket, $result)
}

Write-RefreshStatus 'unavailable reason=desktop_control_socket_unreachable'
exit 0
