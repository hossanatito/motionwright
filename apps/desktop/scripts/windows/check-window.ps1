# Starts MotionWright the way a user does, with nothing attached to it, and checks that its
# window opens, that it says that the helper runs, and that no console window opens. Then closes the
# window, and checks that the app and its helper both end.
#
#   pwsh check-window.ps1 <program> <picture of the desktop to save>
param(
  [Parameter(Mandatory)][string]$Program,
  [Parameter(Mandatory)][string]$Picture
)
$ErrorActionPreference = 'Stop'
$limit = 60
$readLimit = 10
$closeLimit = 10
# What the window says of a helper that runs, on the first screen and on the one of the set-up.
$ready = 'The video engine is running'

Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;

public record DesktopWindow(IntPtr Handle, uint ProcessId, string Class, string Title);

public static class Desktop {
  delegate bool Visit(IntPtr window, IntPtr unused);
  [DllImport("user32.dll")] static extern bool EnumWindows(Visit visit, IntPtr unused);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr window);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window, out uint process);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassNameW(IntPtr window, StringBuilder text, int size);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowTextW(IntPtr window, StringBuilder text, int size);

  [DllImport("user32.dll")] static extern bool PostMessageW(IntPtr window, uint message, IntPtr first, IntPtr second);

  /// Asks a window to close, as its close button does.
  public static bool Close(IntPtr window) => PostMessageW(window, 0x0010, IntPtr.Zero, IntPtr.Zero);

  public static List<DesktopWindow> VisibleWindows() {
    var windows = new List<DesktopWindow>();
    EnumWindows((window, unused) => {
      if (IsWindowVisible(window)) {
        var name = new StringBuilder(256);
        var title = new StringBuilder(256);
        GetClassNameW(window, name, name.Capacity);
        GetWindowTextW(window, title, title.Capacity);
        GetWindowThreadProcessId(window, out var process);
        windows.Add(new DesktopWindow(window, process, name.ToString(), title.ToString()));
      }
      return true;
    }, IntPtr.Zero);
    return windows;
  }
}
'@

# What the window says, or why that is not known.
function Read-Window([IntPtr]$Handle) {
  $start = [Diagnostics.ProcessStartInfo]::new((Get-Process -Id $PID).Path)
  '-NoProfile', '-File', "$PSScriptRoot/read-window.ps1", $Handle.ToInt64() |
    ForEach-Object { $start.ArgumentList.Add($_) }
  $start.CreateNoWindow = $true
  $start.RedirectStandardOutput = $true
  $start.StandardOutputEncoding = [Text.Encoding]::UTF8
  $reader = [Diagnostics.Process]::Start($start)
  $text = $reader.StandardOutput.ReadToEndAsync()
  if (-not $reader.WaitForExit($readLimit * 1000)) {
    $reader.Kill($true)
    return "(no answer in $readLimit seconds)"
  }
  $text.Result.Trim()
}

function Test-Running([int]$Id) { [bool](Get-Process -Id $Id -ErrorAction SilentlyContinue) }

# The window of the older console, and that of Windows Terminal.
$consoleClasses = 'ConsoleWindowClass', 'CASCADIA_HOSTING_WINDOW_CLASS'
$before = [Desktop]::VisibleWindows().Handle

$clock = [Diagnostics.Stopwatch]::StartNew()
$app = Start-Process (Resolve-Path $Program) -PassThru
$null = $app.Handle # Without this, the exit code cannot be read later.
$window = $node = $null
$text = ''
$consoles = @{}
try {
  try {
    while ($clock.Elapsed.TotalSeconds -lt $limit -and -not $app.HasExited) {
      $new = [Desktop]::VisibleWindows() | Where-Object Handle -NotIn $before
      $new | Where-Object Class -In $consoleClasses | ForEach-Object { $consoles[$_.Handle] = $_ }
      if (-not $window) {
        $window = $new | Where-Object { $_.ProcessId -eq $app.Id -and $_.Title -eq 'MotionWright' } |
          Select-Object -First 1
        if ($window) { Write-Host ('{0:n1} s: the window opened' -f $clock.Elapsed.TotalSeconds) }
      }
      if (-not $node) {
        $node = Get-CimInstance Win32_Process -Filter "Name='node.exe' AND ParentProcessId=$($app.Id)" |
          Select-Object -First 1
        if ($node) { Write-Host ('{0:n1} s: the helper started' -f $clock.Elapsed.TotalSeconds) }
      }
      if ($window) {
        $now = Read-Window $window.Handle
        if ($now -ne $text) { Write-Host ('{0:n1} s: the window says: {1}' -f $clock.Elapsed.TotalSeconds, $now) }
        $text = $now
      }
      if ($node -and $text -like "*$ready*") { break }
      Start-Sleep -Milliseconds 250
    }
  }
  finally {
    # Printed whatever happened above, because it is what explains a failure.
    $alive = -not $app.HasExited
    Write-Host "After $([int]$clock.Elapsed.TotalSeconds) seconds:"
    Write-Host "  running: $alive$(if (-not $alive) { " (it ended with code $($app.ExitCode))" })"
    Write-Host "  window: $([bool]$window)"
    Write-Host "  helper: $([bool]$node)"
    Write-Host "  console windows: $($consoles.Count)"
    & "$PSScriptRoot/report.ps1" $Picture
  }

  if (-not $window) { throw "MotionWright's window did not open within $limit seconds." }
  if (-not $alive) { throw 'MotionWright opened its window and then stopped.' }

  # Without a helper this would say nothing about the helper ending with the app.
  if (-not $node) { throw 'MotionWright did not start its helper.' }
  if ($text -notlike "*$ready*") {
    throw "The window did not say `"$ready`" within $limit seconds. It said: $text"
  }
  $clock.Restart()
  if (-not [Desktop]::Close($window.Handle)) { throw "MotionWright's window could not be asked to close." }
  do {
    Start-Sleep -Milliseconds 100
    $left = @(
      if (-not $app.HasExited) { 'MotionWright' }
      if (Test-Running $node.ProcessId) { 'its helper' }
    )
  } while ($left -and $clock.Elapsed.TotalSeconds -lt $closeLimit)
  if ($left) { throw "Still running $closeLimit seconds after its window was closed: $($left -join ' and ')." }
  Write-Host ('MotionWright and its helper ended {0:n1} s after the window was closed.' -f $clock.Elapsed.TotalSeconds)

  if ($consoles.Count) { throw 'A console window opened together with MotionWright.' }
}
finally {
  # Only what is left after a failure, so that it does not disturb the next check.
  if (-not $app.HasExited) { taskkill /PID $app.Id /T /F | Out-Null }
  if ($node -and (Test-Running $node.ProcessId)) { taskkill /PID $node.ProcessId /T /F | Out-Null }
}
exit 0
