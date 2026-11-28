[CmdletBinding()]
param(
  [int]$Port = 17890,
  [switch]$AutoSwitch
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$dataDir = Join-Path $root 'data'
$guiLog = Join-Path $dataDir 'gui.log'
$healthUrl = "http://127.0.0.1:$Port/health"
$diagnosticsUrl = "http://127.0.0.1:$Port/api/diagnostics?limit=1"
$adminUrl = "http://127.0.0.1:$Port/"
$bootstrap = Join-Path $root 'autostart-current-project.ps1'
$codexConfigPath = Join-Path $env:USERPROFILE '.codex\config.toml'
$activeProfileMarker = Join-Path $env:USERPROFILE '.codex\active-profile.txt'
$codexProfilesPath = Join-Path $env:USERPROFILE '.codex\profiles'

New-Item -ItemType Directory -Force -Path $dataDir | Out-Null

function Write-GuiLog([string]$Message) {
  try { "$(Get-Date -Format o) $Message" | Add-Content -LiteralPath $guiLog -Encoding utf8 } catch {}
}

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
[System.Windows.Forms.Application]::EnableVisualStyles()

$form = New-Object System.Windows.Forms.Form
$form.Text = 'Codex Hot Switch'
$form.StartPosition = 'CenterScreen'
$form.Size = New-Object System.Drawing.Size(540, 360)
$form.MinimumSize = New-Object System.Drawing.Size(540, 360)
$form.MaximizeBox = $false
$form.FormBorderStyle = [System.Windows.Forms.FormBorderStyle]::FixedSingle
$form.BackColor = [System.Drawing.Color]::FromArgb(8, 12, 18)
$form.ForeColor = [System.Drawing.Color]::FromArgb(232, 247, 255)
$form.Font = New-Object System.Drawing.Font('Microsoft YaHei UI', 10)

$title = New-Object System.Windows.Forms.Label
$title.Text = 'Codex 热切换'
$title.AutoSize = $true
$title.Location = New-Object System.Drawing.Point(28, 22)
$title.Font = New-Object System.Drawing.Font('Microsoft YaHei UI', 18, [System.Drawing.FontStyle]::Bold)
$title.ForeColor = [System.Drawing.Color]::FromArgb(32, 214, 177)
$form.Controls.Add($title)

$subtitle = New-Object System.Windows.Forms.Label
$subtitle.Text = '当前项目切回工具 · 不会停止正在运行的服务'
$subtitle.AutoSize = $true
$subtitle.Location = New-Object System.Drawing.Point(31, 59)
$subtitle.ForeColor = [System.Drawing.Color]::FromArgb(120, 145, 159)
$form.Controls.Add($subtitle)

$statusPanel = New-Object System.Windows.Forms.Panel
$statusPanel.Location = New-Object System.Drawing.Point(28, 92)
$statusPanel.Size = New-Object System.Drawing.Size(468, 108)
$statusPanel.BackColor = [System.Drawing.Color]::FromArgb(11, 21, 29)
$statusPanel.BorderStyle = [System.Windows.Forms.BorderStyle]::FixedSingle
$form.Controls.Add($statusPanel)

$statusDot = New-Object System.Windows.Forms.Label
$statusDot.Text = '●'
$statusDot.AutoSize = $true
$statusDot.Location = New-Object System.Drawing.Point(18, 18)
$statusDot.Font = New-Object System.Drawing.Font('Segoe UI', 20, [System.Drawing.FontStyle]::Bold)
$statusPanel.Controls.Add($statusDot)

$statusText = New-Object System.Windows.Forms.Label
$statusText.Text = '正在检查服务...'
$statusText.AutoSize = $true
$statusText.Location = New-Object System.Drawing.Point(55, 19)
$statusText.Font = New-Object System.Drawing.Font('Microsoft YaHei UI', 12, [System.Drawing.FontStyle]::Bold)
$statusPanel.Controls.Add($statusText)

$detailText = New-Object System.Windows.Forms.Label
$detailText.Text = "端口：$Port`r`n管理页：$adminUrl`r`n最后检查：--"
$detailText.AutoSize = $true
$detailText.Location = New-Object System.Drawing.Point(57, 51)
$detailText.ForeColor = [System.Drawing.Color]::FromArgb(145, 174, 187)
$detailText.Font = New-Object System.Drawing.Font('Consolas', 9)
$statusPanel.Controls.Add($detailText)

$startButton = New-Object System.Windows.Forms.Button
$startButton.Text = '切回本项目 / 修复'
$startButton.Location = New-Object System.Drawing.Point(28, 222)
$startButton.Size = New-Object System.Drawing.Size(134, 42)
$startButton.FlatStyle = [System.Windows.Forms.FlatStyle]::Flat
$startButton.FlatAppearance.BorderSize = 0
$startButton.BackColor = [System.Drawing.Color]::FromArgb(22, 185, 154)
$startButton.ForeColor = [System.Drawing.Color]::FromArgb(3, 16, 13)
$startButton.Font = New-Object System.Drawing.Font('Microsoft YaHei UI', 9.5, [System.Drawing.FontStyle]::Bold)
$form.Controls.Add($startButton)

$openButton = New-Object System.Windows.Forms.Button
$openButton.Text = '打开管理页'
$openButton.Location = New-Object System.Drawing.Point(170, 222)
$openButton.Size = New-Object System.Drawing.Size(96, 42)
$openButton.FlatStyle = [System.Windows.Forms.FlatStyle]::Flat
$openButton.FlatAppearance.BorderColor = [System.Drawing.Color]::FromArgb(41, 64, 78)
$openButton.BackColor = [System.Drawing.Color]::FromArgb(16, 27, 37)
$openButton.ForeColor = [System.Drawing.Color]::FromArgb(205, 225, 233)
$form.Controls.Add($openButton)

$restartAppButton = New-Object System.Windows.Forms.Button
$restartAppButton.Text = '重启 ChatGPT'
$restartAppButton.Location = New-Object System.Drawing.Point(274, 222)
$restartAppButton.Size = New-Object System.Drawing.Size(96, 42)
$restartAppButton.FlatStyle = [System.Windows.Forms.FlatStyle]::Flat
$restartAppButton.FlatAppearance.BorderColor = [System.Drawing.Color]::FromArgb(41, 64, 78)
$restartAppButton.BackColor = [System.Drawing.Color]::FromArgb(16, 27, 37)
$restartAppButton.ForeColor = [System.Drawing.Color]::FromArgb(205, 225, 233)
$form.Controls.Add($restartAppButton)

$refreshButton = New-Object System.Windows.Forms.Button
$refreshButton.Text = '刷新'
$refreshButton.Location = New-Object System.Drawing.Point(378, 222)
$refreshButton.Size = New-Object System.Drawing.Size(56, 42)
$refreshButton.FlatStyle = [System.Windows.Forms.FlatStyle]::Flat
$refreshButton.FlatAppearance.BorderColor = [System.Drawing.Color]::FromArgb(41, 64, 78)
$refreshButton.BackColor = [System.Drawing.Color]::FromArgb(16, 27, 37)
$refreshButton.ForeColor = [System.Drawing.Color]::FromArgb(205, 225, 233)
$form.Controls.Add($refreshButton)

$folderButton = New-Object System.Windows.Forms.Button
$folderButton.Text = '目录'
$folderButton.Location = New-Object System.Drawing.Point(442, 222)
$folderButton.Size = New-Object System.Drawing.Size(54, 42)
$folderButton.FlatStyle = [System.Windows.Forms.FlatStyle]::Flat
$folderButton.FlatAppearance.BorderColor = [System.Drawing.Color]::FromArgb(41, 64, 78)
$folderButton.BackColor = [System.Drawing.Color]::FromArgb(16, 27, 37)
$folderButton.ForeColor = [System.Drawing.Color]::FromArgb(205, 225, 233)
$form.Controls.Add($folderButton)

$hint = New-Object System.Windows.Forms.Label
$hint.Text = "关闭此窗体不会停止服务 · 日志：$guiLog"
$hint.AutoSize = $true
$hint.Location = New-Object System.Drawing.Point(30, 290)
$hint.ForeColor = [System.Drawing.Color]::FromArgb(91, 119, 132)
$hint.Font = New-Object System.Drawing.Font('Microsoft YaHei UI', 8)
$form.Controls.Add($hint)

$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 100

function Get-MonitorProcess {
  @(Get-CimInstance Win32_Process -Filter "Name='powershell.exe' OR Name='pwsh.exe'" -ErrorAction SilentlyContinue |
    Where-Object {
      $_.Name -match '^(powershell|pwsh)(\.exe)?$' -and
      $_.CommandLine -match [regex]::Escape($bootstrap) -and
      $_.CommandLine -match '(?i)(^|\s)-Monitor(\s|$)'
    })
}

function Get-ProjectNode {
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
  [pscustomobject]@{ Listener = $listener; Node = $node; Parent = $parent; IsProject = [bool]$isProject }
}

function Read-CodexRoutingFile([string]$Path) {
  $state = [ordered]@{ Provider = ''; Catalog = ''; BaseUrls = @{} }
  if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { return [pscustomobject]$state }

  $content = [System.IO.File]::ReadAllText($Path)
  $section = ''
  $providerSection = ''
  foreach ($line in [regex]::Split($content, "`r`n|`n")) {
    if ($line -match '^\s*\[([^]]+)\]') {
      $section = $Matches[1]
      $providerSection = ''
      if ($section -match '^model_providers\.(?:"([^"]+)"|''([^'']+)''|(.+))$') {
        $providerSection = @($Matches[1], $Matches[2], $Matches[3]) | Where-Object { $_ } | Select-Object -First 1
      }
      continue
    }
    if (-not $section -and $line -match '^\s*model_provider\s*=\s*["'']([^"'']+)["'']') {
      $state.Provider = $Matches[1]
      continue
    }
    if (-not $section -and $line -match '^\s*model_catalog_json\s*=\s*["'']([^"'']+)["'']') {
      $state.Catalog = $Matches[1]
      continue
    }
    if ($providerSection -and $line -match '^\s*base_url\s*=\s*["'']([^"'']+)["'']') {
      $state.BaseUrls[$providerSection] = $Matches[1]
    }
  }
  return [pscustomobject]$state
}

function Get-CodexConfigState {
  $state = [ordered]@{ IsLocal = $false; Provider = ''; BaseUrl = ''; Catalog = '' }
  try {
    $main = Read-CodexRoutingFile $codexConfigPath
    $state.Provider = $main.Provider
    $state.Catalog = $main.Catalog
    if ($state.Provider -and $main.BaseUrls.ContainsKey($state.Provider)) {
      $state.BaseUrl = $main.BaseUrls[$state.Provider]
    }

    if (Test-Path -LiteralPath $activeProfileMarker -PathType Leaf) {
      $profileName = (Get-Content -LiteralPath $activeProfileMarker -Raw).Trim()
      if ($profileName -match '^[A-Za-z0-9._-]+$') {
        $profile = Read-CodexRoutingFile (Join-Path $codexProfilesPath "$profileName.toml")
        if ($profile.Provider) {
          $state.Provider = $profile.Provider
          if ($profile.BaseUrls.ContainsKey($state.Provider)) {
            $state.BaseUrl = $profile.BaseUrls[$state.Provider]
          } elseif ($main.BaseUrls.ContainsKey($state.Provider)) {
            $state.BaseUrl = $main.BaseUrls[$state.Provider]
          } else {
            $state.BaseUrl = ''
          }
        }
      }
    }

    $allowedUrls = New-Object System.Collections.Generic.List[string]
    [void]$allowedUrls.Add(("http://127.0.0.1:$Port/v1").TrimEnd('/'))
    $routingMarker = Join-Path $dataDir 'local-routing.enabled'
    if (Test-Path -LiteralPath $routingMarker -PathType Leaf) {
      try {
        $markerObj = Get-Content -LiteralPath $routingMarker -Raw | ConvertFrom-Json
        if ($markerObj.mode -eq 'local' -and [int]$markerObj.port -eq $Port -and $markerObj.baseUrl) {
          [void]$allowedUrls.Add(([string]$markerObj.baseUrl).TrimEnd('/'))
        }
      } catch {}
    }
    $cleanBase = ([string]$state.BaseUrl).TrimEnd('/')
    $urlMatched = $false
    foreach ($u in $allowedUrls) {
      if ($cleanBase -ieq $u) { $urlMatched = $true; break }
    }
    $state.IsLocal = ($state.Provider -ieq 'OpenAI') -and $urlMatched
  } catch {
    Write-GuiLog "config_state_error=$($_.Exception.Message)"
  }
  return [pscustomobject]$state
}

function Get-RecentRouteEvidence {
  try {
    $diagnostics = Invoke-RestMethod -Uri $diagnosticsUrl -Proxy $null -TimeoutSec 2
    $latest = @($diagnostics.requests)[0]
    if (-not $latest) { return '等待下一条请求验证' }
    $time = try { ([DateTimeOffset]::Parse([string]$latest.startedAt)).ToLocalTime().ToString('HH:mm:ss') } catch { '--:--:--' }
    $route = if ($latest.routeName) { [string]$latest.routeName } else { '未命名线路' }
    return "已命中 $route（$time）"
  } catch {
    return '暂时无法读取'
  }
}

function Get-StatusSnapshot {
  $now = Get-Date -Format 'HH:mm:ss'
  $healthy = $false
  $health = $null
  $errorText = ''
  try {
    $health = Invoke-RestMethod -Uri $healthUrl -Proxy $null -TimeoutSec 3
    $healthy = [bool]$health.ok
  } catch {
    $errorText = $_.Exception.Message
  }
  $node = Get-ProjectNode
  $monitor = @(Get-MonitorProcess)
  $projectOnline = $healthy -and $node -and $node.IsProject
  $codexState = Get-CodexConfigState
  $codexReady = [bool]$codexState.IsLocal
  $catalogState = if ($codexState.Catalog -match '(?i)cockpit') { 'Cockpit（仅模型列表）' } elseif ($codexState.Catalog) { $codexState.Catalog } else { '默认' }
  $runtimeState = if ($projectOnline) { Get-RecentRouteEvidence } else { '' }
  [pscustomobject]@{
    ProjectOnline = [bool]$projectOnline
    PortOccupied = [bool]($healthy -and $node -and -not $node.IsProject)
    ProcessId = if ($node) { $node.Listener.OwningProcess } else { 0 }
    MonitorState = if ($monitor.Count -gt 0) { '运行中' } else { '未运行' }
    CodexReady = $codexReady
    EntryState = if ($codexReady) { '本项目' } else { "其他服务 ($($codexState.Provider))" }
    CatalogState = $catalogState
    Active = if ($health.active.name) { $health.active.name } else { '未选择线路' }
    RuntimeState = $runtimeState
    ErrorText = $errorText
    CheckedAt = $now
  }
}

function Apply-StatusSnapshot([object]$Snapshot) {
  if ($script:guiClosing -or -not $Snapshot) { return }
  $statusDot.Text = '●'
  if ($Snapshot.ProjectOnline) {
    $statusDot.ForeColor = [System.Drawing.Color]::FromArgb(32, 231, 173)
    $statusText.Text = '项目服务在线'
    $statusText.ForeColor = [System.Drawing.Color]::FromArgb(224, 255, 247)
    $detailText.Text = "端口：$Port  ·  PID：$($Snapshot.ProcessId)  ·  Monitor：$($Snapshot.MonitorState)" +
      "`r`n请求入口：$($Snapshot.EntryState)  ·  当前线路：$($Snapshot.Active)" +
      "`r`n运行时：$($Snapshot.RuntimeState)" +
      "`r`n模型目录：$($Snapshot.CatalogState)  ·  最后检查：$($Snapshot.CheckedAt)"
    $openButton.Enabled = $true
  } else {
    $statusDot.ForeColor = [System.Drawing.Color]::FromArgb(255, 101, 119)
    $statusText.Text = if ($Snapshot.PortOccupied) { '端口被其他程序占用' } else { '项目服务未就绪' }
    $statusText.ForeColor = [System.Drawing.Color]::FromArgb(255, 150, 160)
    $reason = if ($Snapshot.PortOccupied) {
      "监听 PID $($Snapshot.ProcessId) 不是当前项目"
    } elseif ($Snapshot.ErrorText) {
      $Snapshot.ErrorText
    } else {
      'health 返回异常'
    }
    $detailText.Text = "端口：$Port  ·  Monitor：$($Snapshot.MonitorState)" +
      "`r`n请求入口：$($Snapshot.EntryState)  ·  模型目录：$($Snapshot.CatalogState)" +
      "`r`n状态：$reason" +
      "`r`n最后检查：$($Snapshot.CheckedAt)"
    $openButton.Enabled = $false
  }
}

function Invoke-ProjectRepair {
  Write-GuiLog 'switch_back_requested'
  $healthBefore = try { Invoke-RestMethod -Uri $healthUrl -Proxy $null -TimeoutSec 2 } catch { $null }
  $bootstrapFile = '"' + $bootstrap + '"'
  $bootstrapArgs = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $bootstrapFile)
  if (-not $healthBefore -or -not $healthBefore.ok) {
    $bootstrapArgs += '-ForceRestart'
    Write-GuiLog 'bootstrap_force_restart reason=service_not_healthy'
  }
  $powershell = "$env:WINDIR\System32\WindowsPowerShell\v1.0\powershell.exe"
  $bootstrapRun = Start-Process -FilePath $powershell -WorkingDirectory $root -WindowStyle Hidden -PassThru -Wait -ArgumentList $bootstrapArgs
  if ($bootstrapRun.ExitCode -ne 0 -and $bootstrapArgs -notcontains '-ForceRestart') {
    Write-GuiLog "bootstrap_retry_force_restart exit_code=$($bootstrapRun.ExitCode)"
    $bootstrapRun = Start-Process -FilePath $powershell -WorkingDirectory $root -WindowStyle Hidden -PassThru -Wait -ArgumentList @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $bootstrapFile, '-ForceRestart')
  }
  if ($bootstrapRun.ExitCode -ne 0) {
    throw "当前项目切回脚本返回错误代码 $($bootstrapRun.ExitCode)，请查看 data\autostart.log。"
  }
  if (@(Get-MonitorProcess).Count -eq 0) {
    Start-Process -FilePath $powershell -WorkingDirectory $root -WindowStyle Hidden -ArgumentList @(
      '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $bootstrapFile, '-Monitor', '-NoWait'
    ) | Out-Null
    Write-GuiLog 'monitor_started_after_switch'
  }
  $deadline = (Get-Date).AddSeconds(45)
  do {
    $snapshot = Get-StatusSnapshot
    if ($snapshot.ProjectOnline -and $snapshot.CodexReady) {
      Write-GuiLog 'switch_back_ready'
      return $snapshot
    }
    if ((Get-Date) -ge $deadline) { throw '服务未能在 45 秒内就绪，请查看 data\autostart.log。' }
    Start-Sleep -Milliseconds 500
  } while ($true)
}

function Initialize-GuiWorkers {
  $workerFunctions = foreach ($name in @(
    'Write-GuiLog', 'Get-MonitorProcess', 'Get-ProjectNode',
    'Read-CodexRoutingFile', 'Get-CodexConfigState', 'Get-RecentRouteEvidence',
    'Get-StatusSnapshot', 'Invoke-ProjectRepair'
  )) {
    "function $name {" + [Environment]::NewLine + (Get-Item "Function:\$name").ScriptBlock.ToString() + [Environment]::NewLine + '}'
  }
  $workerSetup = @(
    'param([string]$Operation, [string]$ProjectRoot, [int]$ListenPort)',
    '$ErrorActionPreference = ''Stop''',
    '$root = $ProjectRoot',
    '$Port = $ListenPort',
    '$dataDir = Join-Path $root ''data''',
    '$guiLog = Join-Path $dataDir ''gui.log''',
    '$healthUrl = "http://127.0.0.1:$Port/health"',
    '$diagnosticsUrl = "http://127.0.0.1:$Port/api/diagnostics?limit=1"',
    '$bootstrap = Join-Path $root ''autostart-current-project.ps1''',
    '$codexConfigPath = Join-Path $env:USERPROFILE ''.codex\config.toml''',
    '$activeProfileMarker = Join-Path $env:USERPROFILE ''.codex\active-profile.txt''',
    '$codexProfilesPath = Join-Path $env:USERPROFILE ''.codex\profiles'''
  ) -join [Environment]::NewLine
  $script:guiWorkerScript = $workerSetup + [Environment]::NewLine + ($workerFunctions -join [Environment]::NewLine) +
    [Environment]::NewLine + 'if ($Operation -eq ''repair'') { Invoke-ProjectRepair } else { Get-StatusSnapshot }'
  $script:guiWorkers = [System.Management.Automation.Runspaces.RunspaceFactory]::CreateRunspacePool(1, 2)
  $script:guiWorkers.ApartmentState = [System.Threading.ApartmentState]::MTA
  $script:guiWorkers.ThreadOptions = [System.Management.Automation.Runspaces.PSThreadOptions]::ReuseThread
  $script:guiWorkers.Open()
  $script:statusTask = $null
  $script:repairTask = $null
  $script:nextStatusAt = [DateTime]::MinValue
  $script:refreshRequested = $true
  $script:statusGeneration = 0
  $script:guiClosing = $false
}

function Start-GuiOperation([string]$Operation) {
  $worker = [powershell]::Create()
  try {
    $worker.RunspacePool = $script:guiWorkers
    $worker.AddScript($script:guiWorkerScript).AddArgument($Operation).AddArgument($root).AddArgument($Port) | Out-Null
    [pscustomobject]@{
      PowerShell = $worker
      Invocation = $worker.BeginInvoke()
      Generation = $script:statusGeneration
    }
  } catch {
    $worker.Dispose()
    throw
  }
}

function Receive-GuiOperation([object]$Task) {
  # Never EndInvoke a live pipeline on the UI thread.
  if (-not $Task.Invocation.IsCompleted) { throw '后台任务仍在运行' }
  try {
    $results = @($Task.PowerShell.EndInvoke($Task.Invocation))
    if ($Task.PowerShell.HadErrors) { throw [string]$Task.PowerShell.Streams.Error[0] }
    if (-not $results.Count) { throw '后台任务未返回状态' }
    return $results[-1]
  } finally {
    $Task.PowerShell.Dispose()
  }
}

function Show-GuiRepairError([string]$Message) {
  [System.Windows.Forms.MessageBox]::Show(
    "切回本项目失败：$Message`r`n`r`n日志：$guiLog",
    'Codex Hot Switch',
    [System.Windows.Forms.MessageBoxButtons]::OK,
    [System.Windows.Forms.MessageBoxIcon]::Error
  ) | Out-Null
}

function Invoke-GuiTick {
  if ($script:guiClosing) { return }
  if ($script:statusTask -and $script:statusTask.Invocation.IsCompleted) {
    $task = $script:statusTask
    $script:statusTask = $null
    try {
      $snapshot = Receive-GuiOperation $task
      if (-not $script:repairTask -and $task.Generation -eq $script:statusGeneration) { Apply-StatusSnapshot $snapshot }
    } catch {
      Write-GuiLog "status_worker_error=$($_.Exception.Message)"
      if (-not $script:repairTask -and $task.Generation -eq $script:statusGeneration) {
        $statusDot.ForeColor = [System.Drawing.Color]::FromArgb(255, 101, 119)
        $statusText.Text = '状态检查失败'
        $detailText.Text = $_.Exception.Message
        $openButton.Enabled = $false
      }
    }
    $script:nextStatusAt = [DateTime]::UtcNow.AddSeconds(3)
  }
  if ($script:repairTask -and $script:repairTask.Invocation.IsCompleted) {
    $task = $script:repairTask
    $script:repairTask = $null
    try {
      Apply-StatusSnapshot (Receive-GuiOperation $task)
    } catch {
      Write-GuiLog "switch_back_error=$($_.Exception.Message)"
      Show-GuiRepairError $_.Exception.Message
    } finally {
      $startButton.Enabled = $true
      $startButton.Text = '切回本项目 / 修复'
      $refreshButton.Enabled = $true
      $script:nextStatusAt = [DateTime]::MinValue
      $script:refreshRequested = $true
    }
  }
  if (-not $script:statusTask -and -not $script:repairTask -and
    ($script:refreshRequested -or [DateTime]::UtcNow -ge $script:nextStatusAt)) {
    $script:refreshRequested = $false
    try {
      $script:statusTask = Start-GuiOperation 'status'
    } catch {
      $script:nextStatusAt = [DateTime]::UtcNow.AddSeconds(3)
      Write-GuiLog "status_worker_start_error=$($_.Exception.Message)"
      $statusText.Text = '后台状态检查启动失败'
      $detailText.Text = $_.Exception.Message
    }
  }
}

function Update-Status {
  $script:refreshRequested = $true
  Invoke-GuiTick
}

function Start-CurrentProject {
  if ($script:guiClosing -or $script:repairTask) { return }
  $script:statusGeneration += 1
  $startButton.Enabled = $false
  $startButton.Text = '切回中...'
  $refreshButton.Enabled = $false
  $statusText.Text = '正在切回本项目...'
  try {
    $script:repairTask = Start-GuiOperation 'repair'
  } catch {
    $startButton.Enabled = $true
    $startButton.Text = '切回本项目 / 修复'
    $refreshButton.Enabled = $true
    Write-GuiLog "switch_worker_start_error=$($_.Exception.Message)"
    $statusText.Text = '后台修复启动失败'
    $detailText.Text = $_.Exception.Message
  }
}

function Stop-GuiOperations {
  if ($script:guiClosing) { return }
  $script:guiClosing = $true
  foreach ($task in @($script:statusTask, $script:repairTask)) {
    if (-not $task) { continue }
    try {
      if ($task.Invocation.IsCompleted) { $task.PowerShell.Dispose() }
      else { $task.PowerShell.BeginStop($null, $null) | Out-Null }
    } catch {}
  }
  # Cancel probes without waiting in FormClosed. The service and any already
  # launched bootstrap process remain independent and keep running.
  if ($script:guiWorkers) { $script:guiWorkers.BeginClose($null, $null) | Out-Null }
}

$startButton.Add_Click({ Start-CurrentProject })
$openButton.Add_Click({ try { Start-Process $adminUrl } catch { Write-GuiLog "open_admin_error=$($_.Exception.Message)" } })
$restartAppButton.Add_Click({
  $restartScript = Join-Path $root 'restart-codex-app.ps1'
  if (-not (Test-Path -LiteralPath $restartScript -PathType Leaf)) { return }
  $restartAppButton.Enabled = $false
  $restartAppButton.Text = '重启中...'
  try {
    $psExe = Join-Path $env:WINDIR 'System32\WindowsPowerShell\v1.0\powershell.exe'
    Start-Process -FilePath $psExe -WorkingDirectory $root -WindowStyle Hidden -ArgumentList @(
      '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $restartScript
    ) | Out-Null
    Write-GuiLog 'restart_codex_app_requested'
  } catch {
    Write-GuiLog "restart_codex_app_error=$($_.Exception.Message)"
  }
  $reEnableTimer = New-Object System.Windows.Forms.Timer
  $reEnableTimer.Interval = 3500
  $reEnableTimer.Add_Tick({
    param($sender, $e)
    $sender.Stop()
    $sender.Dispose()
    if (-not $script:guiClosing) {
      $restartAppButton.Text = '重启 ChatGPT'
      $restartAppButton.Enabled = $true
    }
  })
  $reEnableTimer.Start()
})
$refreshButton.Add_Click({ Update-Status })
$folderButton.Add_Click({ try { Start-Process explorer.exe $root } catch { Write-GuiLog "open_folder_error=$($_.Exception.Message)" } })
$timer.Add_Tick({ Invoke-GuiTick })
$form.Add_Shown({ $timer.Start(); if ($AutoSwitch) { Start-CurrentProject } else { Update-Status } })
$form.Add_FormClosed({ $timer.Stop(); Stop-GuiOperations; Write-GuiLog 'gui_closed' })

Initialize-GuiWorkers
Write-GuiLog 'gui_started'
try {
  [System.Windows.Forms.Application]::Run($form)
} finally {
  Stop-GuiOperations
  $timer.Dispose()
  $form.Dispose()
}
