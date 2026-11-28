[CmdletBinding()]
param(
  [switch]$CheckOnly,
  [switch]$RestoreLatest,
  [string]$RestoreFrom,
  [string]$ConfigPath = ''
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

if ($CheckOnly -and ($RestoreLatest -or -not [string]::IsNullOrWhiteSpace($RestoreFrom))) {
  throw '-CheckOnly 不能与 -RestoreLatest 或 -RestoreFrom 同时使用。'
}
if ($RestoreLatest -and -not [string]::IsNullOrWhiteSpace($RestoreFrom)) {
  throw '-RestoreLatest 不能与 -RestoreFrom 同时使用。'
}

function Resolve-ConfigFile {
  param([Parameter(Mandatory = $true)][string]$Path)

  $resolved = Resolve-Path -LiteralPath $Path -ErrorAction Stop
  if ($resolved.Provider.Name -ne 'FileSystem') {
    throw "配置路径不是文件系统路径：$Path"
  }
  $item = Get-Item -LiteralPath $resolved.ProviderPath -Force
  if ($item.PSIsContainer) { throw "配置路径必须是文件：$($item.FullName)" }
  if (($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
    throw "为避免修改意外目标，拒绝处理重解析点：$($item.FullName)"
  }
  return $item.FullName
}

function Get-RuleSid {
  param([Parameter(Mandatory = $true)]$Rule)

  try {
    return $Rule.IdentityReference.Translate([System.Security.Principal.SecurityIdentifier]).Value
  } catch {
    return [string]$Rule.IdentityReference
  }
}

function Get-ExpectedSids {
  $currentSid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
  if ($null -eq $currentSid) { throw '无法确定当前 Windows 用户 SID。' }

  $values = @(
    $currentSid.Value,
    'S-1-5-18',       # NT AUTHORITY\SYSTEM
    'S-1-5-32-544'    # BUILTIN\Administrators
  )
  return @($values | Select-Object -Unique)
}

function Test-ConfigAcl {
  param(
    [Parameter(Mandatory = $true)][string]$Path,
    [Parameter(Mandatory = $true)][string[]]$ExpectedSids
  )

  $acl = Get-Acl -LiteralPath $Path
  $actualRules = @($acl.Access)
  $problems = [System.Collections.Generic.List[string]]::new()
  if (-not $acl.AreAccessRulesProtected) {
    $problems.Add('访问规则仍在从父目录继承')
  }

  $seen = @{}
  foreach ($rule in $actualRules) {
    $sid = Get-RuleSid -Rule $rule
    if (-not $seen.ContainsKey($sid)) { $seen[$sid] = 0 }
    $seen[$sid] += 1

    if ($ExpectedSids -notcontains $sid) {
      $problems.Add("存在额外主体的访问规则：$sid")
    }
    if ($rule.IsInherited) {
      $problems.Add("存在继承规则：$sid")
    }
    if ($rule.AccessControlType -ne [System.Security.AccessControl.AccessControlType]::Allow) {
      $problems.Add("存在非 Allow 规则：$sid ($($rule.AccessControlType))")
    }
    if ($rule.FileSystemRights -ne [System.Security.AccessControl.FileSystemRights]::FullControl) {
      $problems.Add("主体权限不是 FullControl：$sid ($($rule.FileSystemRights))")
    }
    if ($rule.InheritanceFlags -ne [System.Security.AccessControl.InheritanceFlags]::None -or
        $rule.PropagationFlags -ne [System.Security.AccessControl.PropagationFlags]::None) {
      $problems.Add("文件规则含有非预期的继承或传播标志：$sid")
    }
  }

  foreach ($sid in $ExpectedSids) {
    if (-not $seen.ContainsKey($sid)) {
      $problems.Add("缺少必需的 FullControl 规则：$sid")
    } elseif ($seen[$sid] -ne 1) {
      $problems.Add("主体规则数量不是 1：$sid ($($seen[$sid]))")
    }
  }

  [pscustomobject]@{
    Path = $Path
    Compliant = ($problems.Count -eq 0)
    AccessRulesProtected = $acl.AreAccessRulesProtected
    ExpectedSids = $ExpectedSids
    Owner = $acl.Owner
    Problems = @($problems)
  }
}

function Write-AclBackup {
  param(
    [Parameter(Mandatory = $true)][string]$Path,
    [Parameter(Mandatory = $true)][string]$BackupDirectory
  )

  [void](New-Item -ItemType Directory -Path $BackupDirectory -Force)
  $acl = Get-Acl -LiteralPath $Path
  $sections = [System.Security.AccessControl.AccessControlSections]::Access
  $stamp = [DateTime]::UtcNow.ToString('yyyyMMddTHHmmssfffZ')
  $backupPath = Join-Path $BackupDirectory "configs-acl-$stamp-$([Guid]::NewGuid().ToString('N').Substring(0, 8)).json"
  $record = [ordered]@{
    schemaVersion = 1
    createdAtUtc = [DateTime]::UtcNow.ToString('o')
    configPath = $Path
    owner = $acl.Owner
    currentUserSid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    accessSddl = $acl.GetSecurityDescriptorSddlForm($sections)
  }
  $json = $record | ConvertTo-Json -Depth 4
  [System.IO.File]::WriteAllText($backupPath, $json, [System.Text.UTF8Encoding]::new($false))
  return $backupPath
}

function Read-AclBackup {
  param(
    [Parameter(Mandatory = $true)][string]$Path,
    [Parameter(Mandatory = $true)][string]$ExpectedConfigPath
  )

  $resolved = (Resolve-Path -LiteralPath $Path -ErrorAction Stop).ProviderPath
  $record = Get-Content -LiteralPath $resolved -Raw -Encoding UTF8 | ConvertFrom-Json
  if ($record.schemaVersion -ne 1 -or [string]::IsNullOrWhiteSpace([string]$record.accessSddl)) {
    throw "ACL 备份格式无效：$resolved"
  }
  if (-not [string]::Equals([string]$record.configPath, $ExpectedConfigPath, [StringComparison]::OrdinalIgnoreCase)) {
    throw "ACL 备份目标不匹配。备份中为 $($record.configPath)，当前为 $ExpectedConfigPath"
  }
  return [pscustomobject]@{ Path = $resolved; Record = $record }
}

$scriptRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
if ([string]::IsNullOrWhiteSpace($ConfigPath)) { $ConfigPath = Join-Path $scriptRoot 'data\configs.json' }
$resolvedConfigPath = Resolve-ConfigFile -Path $ConfigPath
$expectedSids = Get-ExpectedSids
$backupDirectory = Join-Path $scriptRoot 'data\acl-backups'

if ($RestoreLatest -or -not [string]::IsNullOrWhiteSpace($RestoreFrom)) {
  $selectedBackup = $null
  if (-not [string]::IsNullOrWhiteSpace($RestoreFrom)) {
    $selectedBackup = Read-AclBackup -Path $RestoreFrom -ExpectedConfigPath $resolvedConfigPath
  } else {
    if (-not (Test-Path -LiteralPath $backupDirectory -PathType Container)) {
      throw "找不到 ACL 备份目录：$backupDirectory"
    }
    foreach ($candidate in @(Get-ChildItem -LiteralPath $backupDirectory -Filter 'configs-acl-*.json' -File | Sort-Object LastWriteTimeUtc -Descending)) {
      try {
        $selectedBackup = Read-AclBackup -Path $candidate.FullName -ExpectedConfigPath $resolvedConfigPath
        break
      } catch {
        if ($_.Exception.Message -notlike 'ACL 备份目标不匹配*') { throw }
      }
    }
    if ($null -eq $selectedBackup) {
      throw "找不到与当前配置文件匹配的 ACL 备份：$resolvedConfigPath"
    }
  }

  $acl = [System.Security.AccessControl.FileSecurity]::new()
  $acl.SetSecurityDescriptorSddlForm(
    [string]$selectedBackup.Record.accessSddl,
    [System.Security.AccessControl.AccessControlSections]::Access
  )
  # Set-Acl can try to apply an untouched SACL and require SeSecurityPrivilege.
  # The extension method writes only the DACL represented by this FileSecurity.
  [System.IO.FileSystemAclExtensions]::SetAccessControl(
    [System.IO.FileInfo]::new($resolvedConfigPath),
    $acl
  )
  Write-Host "已从 ACL 备份恢复：$($selectedBackup.Path)"
  Write-Output (Get-Acl -LiteralPath $resolvedConfigPath)
  return
}

$before = Test-ConfigAcl -Path $resolvedConfigPath -ExpectedSids $expectedSids
if ($CheckOnly) {
  $before | Format-List Path, Compliant, AccessRulesProtected, Owner, ExpectedSids, Problems
  if (-not $before.Compliant) { exit 2 }
  exit 0
}

if ($before.Compliant) {
  Write-Host '当前 ACL 已符合要求，未进行写入。'
  $before | Format-List Path, Compliant, AccessRulesProtected, Owner, ExpectedSids
  return
}

$backupPath = Write-AclBackup -Path $resolvedConfigPath -BackupDirectory $backupDirectory
$acl = Get-Acl -LiteralPath $resolvedConfigPath
$acl.SetAccessRuleProtection($true, $false)
foreach ($rule in @($acl.Access)) {
  [void]$acl.RemoveAccessRuleSpecific($rule)
}
foreach ($sidValue in $expectedSids) {
  $sid = [System.Security.Principal.SecurityIdentifier]::new($sidValue)
  $rule = [System.Security.AccessControl.FileSystemAccessRule]::new(
    $sid,
    [System.Security.AccessControl.FileSystemRights]::FullControl,
    [System.Security.AccessControl.InheritanceFlags]::None,
    [System.Security.AccessControl.PropagationFlags]::None,
    [System.Security.AccessControl.AccessControlType]::Allow
  )
  $acl.AddAccessRule($rule)
}
Set-Acl -LiteralPath $resolvedConfigPath -AclObject $acl

$after = Test-ConfigAcl -Path $resolvedConfigPath -ExpectedSids $expectedSids
if (-not $after.Compliant) {
  throw "ACL 加固后验证失败。原 ACL 已备份到：$backupPath`n$($after.Problems -join [Environment]::NewLine)"
}

Write-Host "ACL 加固完成。可逆备份：$backupPath"
$after | Format-List Path, Compliant, AccessRulesProtected, Owner, ExpectedSids
