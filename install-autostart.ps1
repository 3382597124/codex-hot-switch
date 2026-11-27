param(
  [switch]$Remove
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$taskName = 'CodexHotSwitchSupervisor'
$startup = [Environment]::GetFolderPath('Startup')
$shortcutPath = Join-Path $startup 'Codex Hot Switch.lnk'

if ($Remove) {
  Unregister-ScheduledTask -TaskName $taskName -Confirm:$false -ErrorAction SilentlyContinue
  Remove-Item -LiteralPath $shortcutPath -Force -ErrorAction SilentlyContinue
  Write-Host 'Removed startup task.'
  exit 0
}

$bootstrapPath = Join-Path $root 'autostart-current-project.ps1'
$powershellPath = Join-Path $env:WINDIR 'System32\WindowsPowerShell\v1.0\powershell.exe'
$argument = '-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File ' + [char]34 + $bootstrapPath + [char]34 + ' -Monitor'
$action = New-ScheduledTaskAction -Execute $powershellPath -Argument $argument
$trigger = New-ScheduledTaskTrigger -AtLogOn
$settings = New-ScheduledTaskSettingsSet `
  -StartWhenAvailable `
  -MultipleInstances IgnoreNew `
  -RestartCount 999 `
  -RestartInterval (New-TimeSpan -Minutes 1) `
  -ExecutionTimeLimit ([TimeSpan]::Zero) `
  -AllowStartIfOnBatteries `
  -DontStopIfGoingOnBatteries
$principal = New-ScheduledTaskPrincipal -UserId "$env:USERDOMAIN\$env:USERNAME" -LogonType Interactive -RunLevel Limited
$installedTask = $false
try {
  Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Force -ErrorAction Stop | Out-Null
  $installedTask = $true
  Write-Host "Installed scheduled task: $taskName (current project + Codex local config)"
} catch {
  $reason = $_.Exception.Message
  $logPath = Join-Path (Join-Path $root 'data') 'autostart.log'
  New-Item -ItemType Directory -Force -Path (Split-Path -Parent $logPath) | Out-Null
  "$(Get-Date -Format o) scheduled_task_fallback reason=$reason" | Add-Content -LiteralPath $logPath -Encoding utf8
  Write-Warning "Scheduled task registration failed ($reason); using the per-user Startup shortcut instead."
}

# Keep a per-user fallback even when Task Scheduler registration succeeds. The
# monitor lock makes simultaneous logon launches harmless.
$shell = New-Object -ComObject WScript.Shell
$shortcut = $shell.CreateShortcut($shortcutPath)
$shortcut.TargetPath = $powershellPath
$shortcut.Arguments = $argument
$shortcut.WorkingDirectory = $root
$shortcut.WindowStyle = 7
$shortcut.Save()
Write-Host "Installed per-user startup shortcut: $shortcutPath"
