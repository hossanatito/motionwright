# Types the full path of a file in one of Windows' own dialogs for files, and presses its main button.
# A dialog is no part of the app's page, so it cannot be reached as the page is.
#
#   pwsh answer-dialog.ps1 <process id> <title of the dialog> <full path>
param(
  [Parameter(Mandatory)][int]$ProcessId,
  [Parameter(Mandatory)][string]$Title,
  [Parameter(Mandatory)][string]$File
)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new()
$limit = 60
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;

public static class Dialogs {
  delegate bool Visit(IntPtr window, IntPtr unused);
  [DllImport("user32.dll")] static extern bool EnumWindows(Visit visit, IntPtr unused);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr window);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window, out uint process);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowTextW(IntPtr window, StringBuilder text, int size);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassNameW(IntPtr window, StringBuilder text, int size);

  /// The dialog of a program that has this title, or 0.
  public static IntPtr Find(uint program, string title) {
    var found = IntPtr.Zero;
    EnumWindows((window, unused) => {
      var (name, kind) = (new StringBuilder(256), new StringBuilder(256));
      GetWindowThreadProcessId(window, out var process);
      GetWindowTextW(window, name, name.Capacity);
      GetClassNameW(window, kind, kind.Capacity);
      if (process == program && IsWindowVisible(window) && kind.ToString() == "#32770" && name.ToString() == title) found = window;
      return found == IntPtr.Zero;
    }, IntPtr.Zero);
    return found;
  }
}
'@

$automation = [System.Windows.Automation.AutomationElement]
$below = [System.Windows.Automation.TreeScope]::Descendants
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

function Find-Part([string]$Id, $Kind) {
  $isIt = [System.Windows.Automation.AndCondition]::new(
    [System.Windows.Automation.PropertyCondition]::new($automation::AutomationIdProperty, $Id),
    [System.Windows.Automation.PropertyCondition]::new($automation::ControlTypeProperty, $Kind))
  $script:dialog.FindFirst($below, $isIt)
}

$handle = Wait-For "The dialog `"$Title`"" {
  $window = [Dialogs]::Find($ProcessId, $Title)
  if ($window -ne [IntPtr]::Zero) { $window }
}
$dialog = $automation::FromHandle($handle)
try {
  $kinds = [System.Windows.Automation.ControlType]
  # The place for the name has one number where files are opened, and another where one is saved.
  $name = Wait-For 'The place for the name' {
    '1148', '1001' | ForEach-Object { Find-Part $_ $kinds::Edit } | Select-Object -First 1
  }
  $value = $name.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern)
  $value.SetValue($File)
  $null = Wait-For 'The name in its place' { $value.Current.Value -eq $File }
  $button = Wait-For 'The main button' { Find-Part '1' $kinds::Button }
  $label = $button.Current.Name
  $button.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke()
  $null = Wait-For 'The end of the dialog' { [Dialogs]::Find($ProcessId, $Title) -eq [IntPtr]::Zero }
  'In the dialog "{0}", pressed "{1}" for {2} after {3:n1} s' -f $Title, $label, $File, $clock.Elapsed.TotalSeconds
}
catch {
  # Nobody can look at the machine, so this says what the dialog is made of.
  Write-Host "The dialog `"$Title`" has these parts:"
  $dialog.FindAll($below, [System.Windows.Automation.Condition]::TrueCondition) | ForEach-Object {
    $part = $_.Current
    Write-Host "  $($part.ControlType.ProgrammaticName) id=$($part.AutomationId) name=$($part.Name)"
  }
  throw
}
