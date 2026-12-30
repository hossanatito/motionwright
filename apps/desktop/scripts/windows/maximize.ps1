# Makes the window of a program as large as the screen, as the button in its title bar does.
#
#   pwsh maximize.ps1 <process id>
param([Parameter(Mandatory)][int]$ProcessId)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
$automation = [System.Windows.Automation.AutomationElement]
$isOurs = [System.Windows.Automation.PropertyCondition]::new($automation::ProcessIdProperty, $ProcessId)
$window = $automation::RootElement.FindAll([System.Windows.Automation.TreeScope]::Children, $isOurs) |
  Where-Object { $_.Current.Name -eq 'MotionWright' } | Select-Object -First 1
if (-not $window) { throw "The program $ProcessId has no window of its own." }
$pattern = $window.GetCurrentPattern([System.Windows.Automation.WindowPattern]::Pattern)
$pattern.SetWindowVisualState([System.Windows.Automation.WindowVisualState]::Maximized)
"The window is $($pattern.Current.WindowVisualState), at $($window.Current.BoundingRectangle)"
