# Prints what is known about a running MotionWright, for when a check fails on a machine that
# nobody can look at. With a path, it also saves a picture of the desktop there.
param([string]$Picture)
# A part that fails must not hide the others, or the failure being reported.
$ErrorActionPreference = 'Continue'

$admin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole(
  [Security.Principal.WindowsBuiltInRole]::Administrator)
Write-Host "Running as an administrator: $admin"

Write-Host 'Programs:'
$programs = @(Get-CimInstance Win32_Process |
  Where-Object Name -In 'MotionWright.exe', 'node.exe', 'msedgewebview2.exe')
foreach ($program in $programs) {
  Write-Host "  $($program.ProcessId) (from $($program.ParentProcessId)) $($program.Name): $($program.CommandLine)"
}

Write-Host 'Ports they listen on:'
Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue |
  Where-Object OwningProcess -In $programs.ProcessId |
  ForEach-Object { Write-Host "  $($_.LocalAddress):$($_.LocalPort) by $($_.OwningProcess)" }

Write-Host 'Program errors in the last 10 minutes:'
$recent = @{ LogName = 'Application'; Level = 2; StartTime = (Get-Date).AddMinutes(-10) }
Get-WinEvent -FilterHashtable $recent -MaxEvents 5 -ErrorAction SilentlyContinue |
  ForEach-Object { Write-Host "  $($_.TimeCreated) $($_.ProviderName): $($_.Message)" }

if ($Picture) {
  try {
    Add-Type -AssemblyName System.Windows.Forms, System.Drawing
    $screen = [System.Windows.Forms.SystemInformation]::VirtualScreen
    $image = [System.Drawing.Bitmap]::new($screen.Width, $screen.Height)
    $canvas = [System.Drawing.Graphics]::FromImage($image)
    $canvas.CopyFromScreen($screen.Location, [System.Drawing.Point]::Empty, $screen.Size)
    New-Item -ItemType Directory -Force (Split-Path $Picture) | Out-Null
    # .NET does not follow PowerShell's current folder.
    $image.Save($ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Picture))
    Write-Host "Saved a picture of the desktop to $Picture"
  }
  catch {
    Write-Host "No picture of the desktop could be taken: $_"
  }
}
