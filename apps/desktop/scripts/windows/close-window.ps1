# Asks the window of a program to close, as the X in its title bar does. This does not wait for what
# comes of it.
#
#   pwsh close-window.ps1 <process id>
param([Parameter(Mandatory)][int]$ProcessId)
$ErrorActionPreference = 'Stop'
$program = Get-Process -Id $ProcessId
$title = $program.MainWindowTitle
if ($title -cne 'MotionWright') { throw "The main window of $ProcessId is `"$title`"." }
# It sends WM_CLOSE. It does not if the window takes nothing, as while a dialog of Windows is open.
if (-not $program.CloseMainWindow()) { throw "The window of $ProcessId takes no message." }
"Asked the window `"$title`" to close"
