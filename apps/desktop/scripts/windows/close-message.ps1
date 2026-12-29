# Prints every text in the windows of a program, and closes the one that has certain words in it, as
# its close button does. A window that has frozen never answers, so run this as a program of its own
# that can be stopped.
param(
  [Parameter(Mandatory)][int]$ProcessId,
  [Parameter(Mandatory)][string]$Words
)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new()
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
$scope = [System.Windows.Automation.TreeScope]
$isOurs = [System.Windows.Automation.PropertyCondition]::new(
  [System.Windows.Automation.AutomationElement]::ProcessIdProperty, $ProcessId)
$windows = [System.Windows.Automation.AutomationElement]::RootElement.FindAll($scope::Children, $isOurs)
foreach ($window in $windows) {
  # A window can close while it is being read. The next run sees what is there then.
  try {
    $parts = $window.FindAll($scope::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
    $text = (@($window) + @($parts) | ForEach-Object { $_.Current.Name } |
      Where-Object { $_ } | Select-Object -Unique) -join ' | '
    if ($text.Contains($Words)) {
      $window.GetCurrentPattern([System.Windows.Automation.WindowPattern]::Pattern).Close()
    }
    "[$text]"
  }
  catch { "(could not be read: $_)" }
}
