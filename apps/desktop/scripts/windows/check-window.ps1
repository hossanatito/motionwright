# Starts MotionWright the way a user does, with nothing attached to it, and checks that its
# window opens and that no console window does.
#
#   pwsh check-window.ps1 <program> <picture of the desktop to save>
param(
  [Parameter(Mandatory)][string]$Program,
  [Parameter(Mandatory)][string]$Picture
)
$ErrorActionPreference = 'Stop'
$limit = 60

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

# Every text in the window, as a screen reader would find it.
function Read-Window([IntPtr]$Handle) {
  try {
    Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
    $window = [System.Windows.Automation.AutomationElement]::FromHandle($Handle)
    $parts = $window.FindAll(
      [System.Windows.Automation.TreeScope]::Descendants,
      [System.Windows.Automation.Condition]::TrueCondition)
    ($parts | ForEach-Object { $_.Current.Name } | Where-Object { $_ } | Select-Object -Unique) -join ' | '
  }
  catch { "could not be read: $_" }
}

# The window of the older console, and that of Windows Terminal.
$consoleClasses = 'ConsoleWindowClass', 'CASCADIA_HOSTING_WINDOW_CLASS'
$before = [Desktop]::VisibleWindows().Handle

$clock = [Diagnostics.Stopwatch]::StartNew()
$app = Start-Process (Resolve-Path $Program) -PassThru
$null = $app.Handle # Without this, the exit code cannot be read later.
$window = $node = $null
$text = ''
$consoles = @{}
while ($clock.Elapsed.TotalSeconds -lt $limit -and -not $app.HasExited) {
  $new = [Desktop]::VisibleWindows() | Where-Object Handle -NotIn $before
  $new | Where-Object Class -In $consoleClasses | ForEach-Object { $consoles[$_.Handle] = $_ }
  if (-not $window) {
    $window = $new | Where-Object { $_.ProcessId -eq $app.Id -and $_.Title -eq 'MotionWright' } |
      Select-Object -First 1
    if ($window) { Write-Host ('{0:n1} s: the window opened' -f $clock.Elapsed.TotalSeconds) }
  }
  if (-not $node) {
    $node = Get-CimInstance Win32_Process -Filter "Name='node.exe' AND ParentProcessId=$($app.Id)"
    if ($node) { Write-Host ('{0:n1} s: the helper started' -f $clock.Elapsed.TotalSeconds) }
  }
  if ($window) {
    $now = Read-Window $window.Handle
    if ($now -ne $text) { Write-Host ('{0:n1} s: the window says: {1}' -f $clock.Elapsed.TotalSeconds, $now) }
    $text = $now
  }
  if ($node -and $text -like '*MotionWright is ready*') { break }
  Start-Sleep -Milliseconds 250
}

$alive = -not $app.HasExited
Write-Host "After $([int]$clock.Elapsed.TotalSeconds) seconds:"
Write-Host "  running: $alive$(if (-not $alive) { " (it ended with code $($app.ExitCode))" })"
Write-Host "  window: $([bool]$window)"
Write-Host "  helper: $([bool]$node)"
Write-Host "  console windows: $($consoles.Count)"
& "$PSScriptRoot/report.ps1" $Picture
if ($alive) { taskkill /PID $app.Id /T /F | Out-Null }

if (-not $window) { throw "MotionWright's window did not open within $limit seconds." }
if ($consoles.Count) { throw 'A console window opened together with MotionWright.' }
if (-not $alive) { throw 'MotionWright opened its window and then stopped.' }
exit 0
