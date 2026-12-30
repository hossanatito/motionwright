# Puts the full path of a file in one of Windows' own dialogs for files, and presses its main button.
# A dialog is no part of the app's page, so it cannot be reached as the page is.
#
#   pwsh answer-dialog.ps1 <process id> <title of the dialog> <full path>
#
# It goes by the dialog's own windows, their classes and their numbers. UI Automation, as PowerShell 7
# has it, sees only panes in their place, which can be neither written in nor pressed.
param(
  [Parameter(Mandatory)][int]$ProcessId,
  [Parameter(Mandatory)][string]$Title,
  [Parameter(Mandatory)][string]$File
)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new()
$limit = 60
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Linq;
using System.Runtime.InteropServices;
using System.Text;

/// One window, as it was when it was looked at. Each part of a dialog is a window too.
public sealed class Part {
  public IntPtr Handle;
  public string Class, Text, Around;
  public int Id, Left, Top, Width, Height, Style;
  public bool IsVisible, IsEnabled;
  public override string ToString() {
    var state = (IsVisible ? "" : ", hidden") + (IsEnabled ? "" : ", off");
    return $"{Class} {Id} in {Around}, {Width} x {Height} at {Left},{Top}{state}: \"{Text}\"";
  }
}

public static class Dialogs {
  delegate bool Visit(IntPtr window, IntPtr unused);
  struct Box { public int Left, Top, Right, Bottom; }
  [DllImport("user32.dll")] static extern bool EnumWindows(Visit visit, IntPtr unused);
  [DllImport("user32.dll")] static extern bool EnumChildWindows(IntPtr window, Visit visit, IntPtr unused);
  [DllImport("user32.dll")] static extern bool IsWindow(IntPtr window);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr window);
  [DllImport("user32.dll")] static extern bool IsWindowEnabled(IntPtr window);
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr window, out Box box);
  [DllImport("user32.dll")] static extern int GetDlgCtrlID(IntPtr window);
  [DllImport("user32.dll")] static extern int GetWindowLongW(IntPtr window, int what);
  [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr window, uint which);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window, out uint process);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassNameW(IntPtr window, StringBuilder text, int size);
  [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern IntPtr SendMessageTimeoutW(IntPtr window, uint message, IntPtr number, StringBuilder text, uint how, uint limit, out IntPtr answer);
  [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern IntPtr SendMessageTimeoutW(IntPtr window, uint message, IntPtr number, string text, uint how, uint limit, out IntPtr answer);
  [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern IntPtr SendMessageTimeoutW(IntPtr window, uint message, IntPtr number, IntPtr other, uint how, uint limit, out IntPtr answer);
  [DllImport("user32.dll", SetLastError = true)] static extern bool PostMessageW(IntPtr window, uint message, IntPtr number, IntPtr other);

  const uint AbortIfHung = 2, LimitMs = 5000, Parent = 1;
  const uint GetText = 0x000D, Command = 0x0111, Select = 0x00B1, ReplaceSelected = 0x00C2;

  static string ClassOf(IntPtr window) {
    var name = new StringBuilder(256);
    GetClassNameW(window, name, name.Capacity);
    return name.ToString();
  }

  /// What is written in a window, also in one of another program.
  public static string TextOf(IntPtr window) {
    var text = new StringBuilder(4096);
    SendMessageTimeoutW(window, GetText, (IntPtr)text.Capacity, text, AbortIfHung, LimitMs, out _);
    return text.ToString();
  }

  static Part Look(IntPtr window) {
    GetWindowRect(window, out var box);
    return new Part {
      Handle = window, Class = ClassOf(window), Text = TextOf(window), Id = GetDlgCtrlID(window),
      Around = ClassOf(GetAncestor(window, Parent)), Style = GetWindowLongW(window, -16),
      Left = box.Left, Top = box.Top, Width = box.Right - box.Left, Height = box.Bottom - box.Top,
      IsVisible = IsWindowVisible(window), IsEnabled = IsWindowEnabled(window),
    };
  }

  /// All windows of a program that can be seen and lie in no other one.
  public static Part[] WindowsOf(uint program) {
    var found = new List<IntPtr>();
    EnumWindows((window, unused) => {
      GetWindowThreadProcessId(window, out var process);
      if (process == program && IsWindowVisible(window)) found.Add(window);
      return true;
    }, IntPtr.Zero);
    return found.Select(Look).ToArray();
  }

  /// Dialogs and messages have this class in every version of Windows.
  public static Part[] DialogsOf(uint program) =>
    WindowsOf(program).Where(one => one.Class == "#32770").ToArray();

  /// All that lies in a window, however deep.
  public static Part[] Inside(IntPtr window) {
    var found = new List<IntPtr>();
    EnumChildWindows(window, (part, unused) => { found.Add(part); return true; }, IntPtr.Zero);
    return found.Select(Look).ToArray();
  }

  /// The field for the file's name. It has one number where files are opened, and another where one
  /// is saved. Should a Windows have others, it is the lowest field, those with a list to drop down
  /// first: the ones for the address and for the search are above it.
  public static Part NameIn(IntPtr dialog) {
    var fields = Inside(dialog).Where(one => one.Class == "Edit" && one.IsVisible && one.IsEnabled);
    return fields.FirstOrDefault(one => one.Id == 1148) ?? fields.FirstOrDefault(one => one.Id == 1001)
      ?? fields.OrderByDescending(one => one.Around.StartsWith("ComboBox")).ThenByDescending(one => one.Top)
        .FirstOrDefault();
  }

  /// The main button, which can have a list of its own. It is 1 in every dialog, or else the one that
  /// is marked as the one for the Enter key.
  public static Part ButtonIn(IntPtr dialog) {
    var buttons = Inside(dialog).Where(one => one.Class == "Button" && one.IsVisible && one.IsEnabled);
    return buttons.FirstOrDefault(one => one.Id == 1)
      ?? buttons.FirstOrDefault(one => (one.Style & 15) == 1 || (one.Style & 15) == 13);
  }

  static void Check(IntPtr isDone, string what) {
    if (isDone == IntPtr.Zero) throw new Exception($"{what} was not taken (error {Marshal.GetLastWin32Error()})");
  }

  /// Puts text in a field in place of all that is there, as pasting does. The dialog is told of it.
  public static void Write(IntPtr field, string text) {
    Check(SendMessageTimeoutW(field, Select, IntPtr.Zero, (IntPtr)(-1), AbortIfHung, LimitMs, out _), "The selection");
    Check(SendMessageTimeoutW(field, ReplaceSelected, (IntPtr)1, text, AbortIfHung, LimitMs, out _), "The text");
  }

  /// What a button tells its dialog when it is pressed. This does not wait for what comes of it.
  public static void Press(Part button) {
    var isDone = PostMessageW(GetAncestor(button.Handle, Parent), Command, (IntPtr)button.Id, button.Handle);
    Check((IntPtr)(isDone ? 1 : 0), "The button");
  }

  public static bool IsOpen(IntPtr window) => IsWindow(window) && IsWindowVisible(window);
}
'@

$clock = [Diagnostics.Stopwatch]::StartNew()

# Tries until there is an answer, because the parts of a dialog come one after the other.
function Wait-For([string]$What, [scriptblock]$Look) {
  $problem = 'nothing went wrong'
  while ($clock.Elapsed.TotalSeconds -lt $limit) {
    try {
      $found = & $Look
      if ($found) { return $found }
    }
    catch { $problem = "$_" }
    Start-Sleep -Milliseconds 100
  }
  throw "$What did not come in $limit seconds ($problem)."
}

# Until the field has had the same text for five looks. An empty one is at rest too.
function Wait-ForRest([string]$What, [IntPtr]$Field, [scriptblock]$IsRight) {
  $state = @{ Text = $null; Looks = 0 }
  $null = Wait-For $What {
    $now = [Dialogs]::TextOf($Field)
    $state.Looks = if ($now -ceq $state.Text) { $state.Looks + 1 } else { 1 }
    $state.Text = $now
    $state.Looks -ge 5 -and (& $IsRight $now)
  }
}

# The words of a message are not in windows of their own, but UI Automation can read those.
function Get-Words([IntPtr]$Window) {
  Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
  $all = [System.Windows.Automation.Condition]::TrueCondition
  $below = [System.Windows.Automation.TreeScope]::Descendants
  $parts = [System.Windows.Automation.AutomationElement]::FromHandle($Window).FindAll($below, $all)
  ($parts | ForEach-Object { $_.Current.Name } | Where-Object { $_ } | Select-Object -Unique) -join ' | '
}

try {
  $dialog = Wait-For "The dialog `"$Title`"" {
    [Dialogs]::DialogsOf($ProcessId) | Where-Object Text -CEQ $Title | Select-Object -First 1
  }
  Write-Host "The dialog `"$Title`" is there after $($clock.Elapsed.TotalSeconds.ToString('n1')) s"
  $name = Wait-For 'The field for the name' { [Dialogs]::NameIn($dialog.Handle) }
  $button = Wait-For 'The main button' { [Dialogs]::ButtonIn($dialog.Handle) }
  Write-Host "  Its field: $name"
  Write-Host "  Its button: $button"
  Wait-ForRest 'The field at rest' $name.Handle { $true }
  [Dialogs]::Write($name.Handle, $File)
  Wait-ForRest 'The name in its field' $name.Handle { param($now) $now -ceq $File }

  $before = [Dialogs]::DialogsOf($ProcessId).Handle
  [Dialogs]::Press($button)
  $message = Wait-For 'The end of the dialog' {
    if (-not [Dialogs]::IsOpen($dialog.Handle)) { return 'closed' }
    # Such as that there is no such file, or whether to replace one.
    [Dialogs]::DialogsOf($ProcessId) | Where-Object Handle -NotIn $before | Select-Object -First 1
  }
  if ($message -isnot [string]) { throw "It was answered with a message: $message" }
  Write-Host ('  Closed after {0:n1} s, for {1}' -f $clock.Elapsed.TotalSeconds, $File)
}
catch {
  $reason = "$_"
  # Nobody can look at the machine, so this says what is on its screen.
  Write-Host "The dialog could not be answered: $reason"
  foreach ($window in [Dialogs]::WindowsOf($ProcessId)) {
    Write-Host "A window of the app: $window"
    if ($window.Class -ne '#32770') { continue }
    [Dialogs]::Inside($window.Handle) | ForEach-Object { Write-Host "  $_" }
    try { Write-Host "  Its words: $(Get-Words $window.Handle)" }
    catch { Write-Host "  (its words could not be read: $_)" }
  }
  exit 1
}
