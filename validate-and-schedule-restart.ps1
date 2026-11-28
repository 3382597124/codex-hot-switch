param(
  [int]$DelaySeconds = 45,
  [int]$Port = 17890,
  [int]$HealthWaitSeconds = 30,
  [int]$IdleStableSeconds = 2,
  [int]$MaxIdleWaitSeconds = 600,
  [int]$IdlePollMilliseconds = 500
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
Push-Location $root
try {
  & node --check server.js
  if ($LASTEXITCODE -ne 0) { throw 'server.js syntax check failed' }
  & npm test
  if ($LASTEXITCODE -ne 0) { throw 'tests failed' }

  Start-Process powershell.exe -WindowStyle Hidden -ArgumentList @(
    '-NoProfile',
    '-ExecutionPolicy', 'Bypass',
    '-File', ('"' + (Join-Path $root 'restart-delayed.ps1') + '"'),
    '-DelaySeconds', [string]$DelaySeconds,
    '-Port', [string]$Port,
    '-HealthWaitSeconds', [string]$HealthWaitSeconds,
    '-IdleStableSeconds', [string]$IdleStableSeconds,
    '-MaxIdleWaitSeconds', [string]$MaxIdleWaitSeconds,
    '-IdlePollMilliseconds', [string]$IdlePollMilliseconds
  )
  Write-Host "Validation passed. Restart scheduled in $DelaySeconds seconds on port $Port (idle wait up to $MaxIdleWaitSeconds seconds)."
} finally {
  Pop-Location
}
