# Prints what is known about a running MotionWright, for when a check fails on a machine that
# nobody can look at. With a path, it also saves a picture of the desktop there.
param([string]$Picture)
$ErrorActionPreference = 'Stop'

# A part that fails must not hide the others, or the failure being reported.
function Write-Part([string]$Title, [scriptblock]$Part) {
  Write-Host "${Title}:"
  try { & $Part | ForEach-Object { Write-Host "  $_" } }
  catch { Write-Host "  (not known: $_)" }
}

Write-Part 'Running as an administrator' {
  $user = [Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()
  $user.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

$names = 'MotionWright.exe', 'node.exe', 'msedgewebview2.exe'
Write-Part 'Programs' {
  Get-CimInstance Win32_Process | Where-Object Name -In $names |
    ForEach-Object { "$($_.ProcessId) (from $($_.ParentProcessId)) $($_.Name): $($_.CommandLine)" }
}

Write-Part 'Ports they listen on' {
  $ids = (Get-CimInstance Win32_Process | Where-Object Name -In $names).ProcessId
  Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue |
    Where-Object OwningProcess -In $ids |
    ForEach-Object { "$($_.LocalAddress):$($_.LocalPort) by $($_.OwningProcess)" }
}

Write-Part 'Program errors in the last 10 minutes' {
  $recent = @{ LogName = 'Application'; Level = 2; StartTime = (Get-Date).AddMinutes(-10) }
  Get-WinEvent -FilterHashtable $recent -MaxEvents 5 -ErrorAction SilentlyContinue |
    ForEach-Object { "$($_.TimeCreated) $($_.ProviderName): $($_.Message)" }
}

if ($Picture) {
  Write-Part 'Picture of the desktop' {
    Add-Type -AssemblyName System.Windows.Forms, System.Drawing
    $screen = [System.Windows.Forms.SystemInformation]::VirtualScreen
    $image = [System.Drawing.Bitmap]::new($screen.Width, $screen.Height)
    $canvas = [System.Drawing.Graphics]::FromImage($image)
    $canvas.CopyFromScreen($screen.Location, [System.Drawing.Point]::Empty, $screen.Size)
    New-Item -ItemType Directory -Force (Split-Path $Picture) | Out-Null
    # .NET does not follow PowerShell's current folder.
    $image.Save($ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Picture))
    $Picture
  }
}
