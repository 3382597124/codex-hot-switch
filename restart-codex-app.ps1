[CmdletBinding()]
param(
  [ValidateRange(1, 30)]
  [int]$StopTimeoutSeconds = 6,
  [ValidateRange(1, 30)]
  [int]$StartTimeoutSeconds = 12,
  [switch]$OnlyIfRunning,
  [switch]$DryRun
)

$ErrorActionPreference = 'Stop'

function Resolve-CodexDesktopApp {
  # 1. Prefer the official OpenAI.Codex Windows AppX / MSIX package (runs app\ChatGPT.exe).
  $pkg = @(Get-AppxPackage -Name 'OpenAI.Codex*' -ErrorAction SilentlyContinue |
    Where-Object { $_.Name -ieq 'OpenAI.Codex' -or $_.Name -notmatch 'PrimaryRuntime' } |
    Sort-Object Version -Descending |
    Select-Object -First 1)[0]

  if ($pkg -and $pkg.PackageFamilyName) {
    $appId = 'App'
    $manifestPath = if ($pkg.InstallLocation) { Join-Path $pkg.InstallLocation 'AppxManifest.xml' } else { '' }
    if ($manifestPath -and (Test-Path -LiteralPath $manifestPath -PathType Leaf)) {
      try {
        $manifest = [xml](Get-Content -LiteralPath $manifestPath -Raw)
        $firstApp = @($manifest.Package.Applications.Application)[0]
        if ($firstApp -and $firstApp.Id) { $appId = [string]$firstApp.Id }
      } catch {}
    }
    return [pscustomobject]@{
      Kind = 'appx'
      Name = $pkg.Name
      InstallLocation = [string]$pkg.InstallLocation
      LaunchTarget = "shell:AppsFolder\$($pkg.PackageFamilyName)!$appId"
      ExecutablePath = ''
    }
  }

  # 2. Check OpenAI ChatGPT desktop AppX package if OpenAI.Codex is not installed separately.
  $chatPkg = @(Get-AppxPackage -Name '*ChatGPT*' -ErrorAction SilentlyContinue |
    Sort-Object Version -Descending |
    Select-Object -First 1)[0]
  if ($chatPkg -and $chatPkg.PackageFamilyName) {
    return [pscustomobject]@{
      Kind = 'appx'
      Name = $chatPkg.Name
      InstallLocation = [string]$chatPkg.InstallLocation
      LaunchTarget = "shell:AppsFolder\$($chatPkg.PackageFamilyName)!App"
      ExecutablePath = ''
    }
  }

  # 3. Fallback: standalone installer paths or currently running ChatGPT/Codex desktop process.
  $candidates = @(
    (Join-Path $env:LOCALAPPDATA 'Programs\Codex\Codex.exe'),
    (Join-Path $env:LOCALAPPDATA 'Programs\Codex\ChatGPT.exe'),
    (Join-Path $env:LOCALAPPDATA 'Programs\ChatGPT\ChatGPT.exe'),
    (Join-Path $env:ProgramFiles 'Codex\Codex.exe'),
    (Join-Path $env:ProgramFiles 'ChatGPT\ChatGPT.exe')
  )
  foreach ($exe in $candidates) {
    if ($exe -and (Test-Path -LiteralPath $exe -PathType Leaf)) {
      return [pscustomobject]@{
        Kind = 'exe'
        Name = [IO.Path]::GetFileNameWithoutExtension($exe)
        InstallLocation = Split-Path -Parent $exe
        LaunchTarget = $exe
        ExecutablePath = $exe
      }
    }
  }

  $running = @(Get-CimInstance Win32_Process -Filter "Name='ChatGPT.exe' OR Name='Codex.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.ExecutablePath -and (Test-Path -LiteralPath $_.ExecutablePath -PathType Leaf) } |
    Select-Object -First 1)[0]
  if ($running) {
    $isWindowsApps = $running.ExecutablePath -match '(?i)\\WindowsApps\\([^\\]+)\\'
    if ($isWindowsApps) {
      $fullPkgName = $Matches[1]
      $family = $fullPkgName -replace '_[^_]+_[^_]+(__[^_]+)$', '$1'
      return [pscustomobject]@{
        Kind = 'appx'
        Name = 'OpenAI.Codex'
        InstallLocation = Split-Path -Parent $running.ExecutablePath
        LaunchTarget = "shell:AppsFolder\$family!App"
        ExecutablePath = $running.ExecutablePath
      }
    }
    return [pscustomobject]@{
      Kind = 'exe'
      Name = [IO.Path]::GetFileNameWithoutExtension($running.ExecutablePath)
      InstallLocation = Split-Path -Parent $running.ExecutablePath
      LaunchTarget = $running.ExecutablePath
      ExecutablePath = $running.ExecutablePath
    }
  }

  return $null
}

function Get-CodexDesktopProcesses([object]$AppInfo) {
  # Never touch Windows services such as codex-windows-sandbox-service.exe,
  # and never kill standalone terminal codex.exe sessions unrelated to the desktop window.
  $all = @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue |
    Where-Object {
      $_.Name -match '^(?i)(ChatGPT|Codex|codex-computer-use-swift)\.exe$' -and
      $_.Name -ine 'codex-windows-sandbox-service.exe'
    })

  if ($all.Count -eq 0) { return @() }

  $installPrefix = if ($AppInfo -and $AppInfo.InstallLocation) {
    $AppInfo.InstallLocation.TrimEnd('\') + '\'
  } else {
    ''
  }

  $windowHostIds = New-Object 'System.Collections.Generic.HashSet[int]'
  foreach ($proc in $all) {
    if ($proc.Name -ieq 'ChatGPT.exe') {
      [void]$windowHostIds.Add([int]$proc.ProcessId)
      continue
    }
    if ($installPrefix -and $proc.ExecutablePath -and $proc.ExecutablePath.StartsWith($installPrefix, [StringComparison]::OrdinalIgnoreCase)) {
      [void]$windowHostIds.Add([int]$proc.ProcessId)
    }
  }

  # Include child helper processes (e.g. codex.exe app-server spawned by ChatGPT.exe).
  $changed = $true
  while ($changed) {
    $changed = $false
    foreach ($proc in $all) {
      $pidInt = [int]$proc.ProcessId
      $ppidInt = [int]$proc.ParentProcessId
      if (-not $windowHostIds.Contains($pidInt) -and $windowHostIds.Contains($ppidInt)) {
        [void]$windowHostIds.Add($pidInt)
        $changed = $true
      }
    }
  }

  return @($all | Where-Object { $windowHostIds.Contains([int]$_.ProcessId) })
}

$app = Resolve-CodexDesktopApp
if (-not $app) {
  [pscustomobject]@{
    ok = $false
    foundApp = $false
    wasRunning = $false
    restarted = $false
    launched = $false
    message = 'Codex / ChatGPT desktop app was not detected on this computer'
  } | ConvertTo-Json -Compress
  exit 0
}

$runningBefore = @(Get-CodexDesktopProcesses $app)
$wasRunning = ($runningBefore.Count -gt 0)

if ($DryRun) {
  [pscustomobject]@{
    ok = $true
    dryRun = $true
    foundApp = $true
    appKind = $app.Kind
    launchTarget = $app.LaunchTarget
    wasRunning = $wasRunning
    runningCount = $runningBefore.Count
    restarted = $false
    launched = $false
  } | ConvertTo-Json -Compress
  exit 0
}

if ($OnlyIfRunning -and -not $wasRunning) {
  [pscustomobject]@{
    ok = $true
    foundApp = $true
    wasRunning = $false
    restarted = $false
    launched = $false
    launchTarget = $app.LaunchTarget
    message = 'ChatGPT window is not running; restart skipped'
  } | ConvertTo-Json -Compress
  exit 0
}

$stoppedPids = @()
if ($wasRunning) {
  # Ask visible window hosts to close gracefully first.
  foreach ($item in $runningBefore) {
    if ($item.Name -ieq 'ChatGPT.exe') {
      try {
        $p = Get-Process -Id ([int]$item.ProcessId) -ErrorAction SilentlyContinue
        if ($p -and $p.MainWindowHandle -ne [IntPtr]::Zero) {
          [void]$p.CloseMainWindow()
        }
      } catch {}
    }
  }
  Start-Sleep -Milliseconds 600

  # Terminate remaining Electron / app-server processes so tray-minimized instances
  # actually exit and reload ~/.codex/config.toml upon relaunch.
  foreach ($item in @(Get-CodexDesktopProcesses $app)) {
    $pidToStop = [int]$item.ProcessId
    try {
      Stop-Process -Id $pidToStop -Force -ErrorAction SilentlyContinue
      $stoppedPids += $pidToStop
    } catch {}
  }

  $stopDeadline = (Get-Date).AddSeconds($StopTimeoutSeconds)
  while ((Get-Date) -lt $stopDeadline) {
    if (@(Get-CodexDesktopProcesses $app).Count -eq 0) { break }
    Start-Sleep -Milliseconds 250
  }
}

# Relaunch the ChatGPT / Codex window.
if ($app.Kind -eq 'appx') {
  Start-Process -FilePath (Join-Path $env:WINDIR 'explorer.exe') -ArgumentList $app.LaunchTarget | Out-Null
} else {
  Start-Process -FilePath $app.LaunchTarget -WorkingDirectory (Split-Path -Parent $app.LaunchTarget) | Out-Null
}

$newPid = 0
$startDeadline = (Get-Date).AddSeconds($StartTimeoutSeconds)
while ((Get-Date) -lt $startDeadline) {
  $after = @(Get-CodexDesktopProcesses $app | Where-Object { ([int]$_.ProcessId) -notin $stoppedPids })
  if ($after.Count -gt 0) {
    $newPid = [int]$after[0].ProcessId
    break
  }
  Start-Sleep -Milliseconds 350
}

[pscustomobject]@{
  ok = ($newPid -gt 0)
  foundApp = $true
  wasRunning = $wasRunning
  restarted = ($wasRunning -and $newPid -gt 0)
  launched = ($newPid -gt 0)
  stoppedCount = $stoppedPids.Count
  newPid = $newPid
  launchTarget = $app.LaunchTarget
  message = if ($newPid -gt 0) { "ChatGPT window restarted (PID $newPid)" } else { 'Launch signal sent to ChatGPT window' }
} | ConvertTo-Json -Compress
