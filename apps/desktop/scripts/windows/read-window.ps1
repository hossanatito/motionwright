# Prints every text in a window, as a screen reader would find it. A window that has frozen never
# answers, so run this as a program of its own that can be stopped.
param([Parameter(Mandatory)][long]$Handle)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new()
try {
  Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
  $window = [System.Windows.Automation.AutomationElement]::FromHandle([IntPtr]$Handle)
  $parts = $window.FindAll(
    [System.Windows.Automation.TreeScope]::Descendants,
    [System.Windows.Automation.Condition]::TrueCondition)
  ($parts | ForEach-Object { $_.Current.Name } | Where-Object { $_ } | Select-Object -Unique) -join ' | '
}
catch { "(could not be read: $_)" }
