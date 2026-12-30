# Prints the number and the file of each running program that lies in one of these folders.
#
#   pwsh programs-in.ps1 <folder> [<folder> ...]
param([Parameter(Mandatory, ValueFromRemainingArguments)][string[]]$Folders)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new()
$starts = $Folders | ForEach-Object { [IO.Path]::GetFullPath($_).TrimEnd('\') + '\' }
foreach ($program in Get-Process) {
  # Windows does not say where some of its own programs are.
  $file = $program.Path
  if ($file -and ($starts | Where-Object { $file.StartsWith($_, 'OrdinalIgnoreCase') })) {
    "$($program.Id) $file"
  }
}
