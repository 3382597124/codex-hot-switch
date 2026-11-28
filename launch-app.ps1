[CmdletBinding()]
param(
  [int]$Port = 17890,
  [switch]$NoBrowser,
  [switch]$NoShortcut,
  [switch]$SkipAppRestart
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$dataDir = Join-Path $root 'data'
$ensureNodeScript = Join-Path $root 'ensure-node.ps1'
$supervisorScript = Join-Path $root 'supervisor.ps1'
$autostartScript = Join-Path $root 'autostart-current-project.ps1'
$healthUrl = "http://127.0.0.1:$Port/health"
$detectUrl = "http://127.0.0.1:$Port/api/codex/detect"
$onboardUrl = "http://127.0.0.1:$Port/api/codex/onboard"
$consoleUrl = "http://127.0.0.1:$Port/"
$powershellExe = Join-Path $env:WINDIR 'System32\WindowsPowerShell\v1.0\powershell.exe'

New-Item -ItemType Directory -Force -Path $dataDir | Out-Null

# Clear Mark-of-the-Web on extracted files so nested scripts never prompt.
try {
  Get-ChildItem -LiteralPath $root -File -ErrorAction SilentlyContinue | Unblock-File -ErrorAction SilentlyContinue
} catch {}

Write-Host ''
Write-Host '================================================' -ForegroundColor Cyan
Write-Host '  Codex Hot Switch - One-Click Setup & Console  ' -ForegroundColor Cyan
Write-Host '================================================' -ForegroundColor Cyan
Write-Host ''

# Step 1: Ensure Node.js (>=20.3), auto-downloading official portable node.exe if needed.
Write-Host '[1/4] Checking Node.js runtime (>=20.3)...' -ForegroundColor Gray
$existingNode = $null
try {
  $existingNode = (& $ensureNodeScript -ProjectRoot $root | Select-Object -Last 1).Trim()
} catch {
  Write-Host '      Node.js not found locally; downloading official portable Node.js (first run only)...' -ForegroundColor Yellow
  $existingNode = (& $ensureNodeScript -ProjectRoot $root -AutoDownload | Select-Object -Last 1).Trim()
}
$nodeDir = Split-Path -Parent $existingNode
if ($env:Path -notlike "*$nodeDir*") {
  $env:Path = "$nodeDir;$env:Path"
}
Write-Host "      Runtime ready: $existingNode" -ForegroundColor Green

# Step 2: Ensure supervisor & local hot-switch server on 127.0.0.1:$Port BEFORE touching ~/.codex/config.toml.
Write-Host "[2/4] Starting local hot-switch proxy (127.0.0.1:$Port)..." -ForegroundColor Gray
function Test-LocalHealth {
  try {
    $res = Invoke-RestMethod -Uri $healthUrl -Proxy $null -TimeoutSec 2
    return [bool]($res.ok -eq $true -and $null -ne $res.runtime)
  } catch {
    return $false
  }
}

function Get-PortOccupierDescription([int]$TargetPort) {
  try {
    $conn = Get-NetTCPConnection -LocalPort $TargetPort -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
    if (-not $conn) { return '' }
    $proc = Get-Process -Id $conn.OwningProcess -ErrorAction SilentlyContinue
    if ($proc) { return "Port $TargetPort is currently occupied by $($proc.ProcessName) (PID $($conn.OwningProcess))." }
    return "Port $TargetPort is currently occupied by PID $($conn.OwningProcess)."
  } catch {
    return ''
  }
}

if (-not (Test-LocalHealth)) {
  Start-Process -FilePath $powershellExe -WorkingDirectory $root -WindowStyle Hidden -ArgumentList @(
    '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $supervisorScript, '-Port', [string]$Port
  ) | Out-Null
  $deadline = (Get-Date).AddSeconds(35)
  while ((Get-Date) -lt $deadline) {
    if (Test-LocalHealth) { break }
    Start-Sleep -Milliseconds 400
  }
  if (-not (Test-LocalHealth)) {
    $occupied = Get-PortOccupierDescription $Port
    $detail = if ($occupied) { " $occupied" } else { '' }
    throw "Local proxy service did not become healthy on port $Port.$detail Check data\supervisor.log."
  }
}
Write-Host "      Service online: $consoleUrl" -ForegroundColor Green

# Step 3: Auto-detect current Codex relay URL & Key -> Import -> Select -> Switch Codex -> Restart ChatGPT window.
Write-Host '[3/4] Checking Codex relay configuration...' -ForegroundColor Gray
$targetOpenUrl = $consoleUrl
try {
  $detect = Invoke-RestMethod -Uri $detectUrl -Proxy $null -TimeoutSec 5
  $healthNow = Invoke-RestMethod -Uri $healthUrl -Proxy $null -TimeoutSec 3
  $alreadyLocal = ($detect.routing -and $detect.routing.usesLocalProxy -eq $true)
  $hasActiveRoute = [bool]$healthNow.active
  $hasExternalCandidate = [bool]($detect.primary -and -not $detect.primary.isOfficialOpenAi)

  if ((-not $alreadyLocal) -or (-not $hasActiveRoute) -or ($hasExternalCandidate -and -not $detect.primary.alreadyImported)) {
    $bodyObj = @{
      connectLocal = $true
      restartApp = (-not [bool]$SkipAppRestart)
    }
    $bodyJson = $bodyObj | ConvertTo-Json -Compress
    try {
      $onboard = Invoke-RestMethod -Method Post -Uri $onboardUrl -Proxy $null -ContentType 'application/json; charset=utf-8' -Body $bodyJson -TimeoutSec 75
      $routeLabel = if ($onboard.route -and $onboard.route.name) { "$($onboard.route.name) ($($onboard.route.baseUrl))" } else { 'Active Route' }
      if ($onboard.importedCount -and [int]$onboard.importedCount -gt 1) {
        Write-Host "      Imported $($onboard.importedCount) relays; active: $routeLabel" -ForegroundColor Green
      } else {
        Write-Host "      Configured route: $routeLabel" -ForegroundColor Green
      }
      if ($onboard.appRestart -and ($onboard.appRestart.restarted -or $onboard.appRestart.launched)) {
        Write-Host "      ChatGPT (Codex) window restarted (PID $($onboard.appRestart.newPid))." -ForegroundColor Green
      }
    } catch {
      # Likely 422 API_KEY_REQUIRED or 404 NO_CODEX_RELAY_FOUND; let the Web UI #onboard modal guide the user.
      $targetOpenUrl = "$consoleUrl#onboard"
      Write-Host '      Opening console wizard to complete relay key setup...' -ForegroundColor Yellow
    }
  } else {
    Write-Host "      Already connected via local proxy -> $($healthNow.active.name)" -ForegroundColor Green
  }
} catch {
  Write-Host "      Onboarding check skipped: $($_.Exception.Message)" -ForegroundColor Yellow
}

# Ensure background Monitor is running to guard supervisor health & locale.
try {
  Start-Process -FilePath $powershellExe -WorkingDirectory $root -WindowStyle Hidden -ArgumentList @(
    '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $autostartScript, '-Port', [string]$Port, '-Monitor', '-NoWait'
  ) | Out-Null
} catch {}

# Create Desktop shortcut on first run unless suppressed.
if (-not $NoShortcut) {
  $shortcutMarker = Join-Path $dataDir 'shortcut-created.marker'
  if (-not (Test-Path -LiteralPath $shortcutMarker -PathType Leaf)) {
    try {
      $desktopDir = [Environment]::GetFolderPath('Desktop')
      if ($desktopDir -and (Test-Path -LiteralPath $desktopDir -PathType Container)) {
        $lnkPath = Join-Path $desktopDir 'Codex Hot Switch.lnk'
        $cnLauncher = "$([char]0x53CC)$([char]0x51FB)$([char]0x542F)$([char]0x52A8)Codex$([char]0x70ED)$([char]0x5207)$([char]0x6362).cmd"
        $cmdTarget = Join-Path $root $cnLauncher
        if (-not (Test-Path -LiteralPath $cmdTarget -PathType Leaf)) {
          $cmdTarget = Join-Path $root 'start.cmd'
        }
        $wsh = New-Object -ComObject WScript.Shell
        $sc = $wsh.CreateShortcut($lnkPath)
        $sc.TargetPath = $cmdTarget
        $sc.WorkingDirectory = $root
        $sc.Description = 'Codex Hot Switch Console'
        $sc.Save()
        Set-Content -LiteralPath $shortcutMarker -Value (Get-Date -Format o) -Encoding utf8
      }
    } catch {}
  }
}

# Step 4: Open Hot-Switch App Window (Edge --app mode preferred for native desktop app feel, fallback to browser).
if (-not $NoBrowser) {
  Write-Host '[4/4] Opening Hot-Switch Console window...' -ForegroundColor Gray
  $browserExe = $null
  foreach ($candidate in @(
    (Join-Path ${env:ProgramFiles(x86)} 'Microsoft\Edge\Application\msedge.exe'),
    (Join-Path $env:ProgramFiles 'Microsoft\Edge\Application\msedge.exe'),
    (Join-Path $env:LOCALAPPDATA 'Microsoft\Edge\Application\msedge.exe'),
    (Join-Path $env:ProgramFiles 'Google\Chrome\Application\chrome.exe'),
    (Join-Path $env:LOCALAPPDATA 'Google\Chrome\Application\chrome.exe')
  )) {
    if ($candidate -and (Test-Path -LiteralPath $candidate -PathType Leaf)) {
      $browserExe = $candidate
      break
    }
  }
  if ($browserExe) {
    Start-Process -FilePath $browserExe -ArgumentList @("--app=$targetOpenUrl") | Out-Null
  } else {
    Start-Process $targetOpenUrl | Out-Null
  }
}

Write-Host ''
Write-Host 'Ready!' -ForegroundColor Green
Start-Sleep -Milliseconds 800
