param([Parameter(Mandatory = $true)][string]$AppRoot)

$ErrorActionPreference = 'Stop'
try {
  if (-not [System.IO.Path]::IsPathRooted($AppRoot)) { throw 'Application root must be absolute' }
  $runtime = [System.IO.Path]::Combine([System.IO.Path]::GetFullPath($AppRoot), 'runtime', 'node.exe')
  # Short-lived CLI clients can exit while CIM resolves ExecutablePath. Never
  # ignore an unidentified process, or let it hide a positive match.
  for ($attempt = 0; $attempt -lt 3; $attempt++) {
    $unknown = $false
    $processes = @(Get-CimInstance Win32_Process -Filter "Name='node.exe'" -Property ExecutablePath -OperationTimeoutSec 5 -ErrorAction Stop)
    foreach ($runtimeProcess in $processes) {
      if (-not $runtimeProcess.ExecutablePath) { $unknown = $true; continue }
      if ([System.IO.Path]::GetFullPath($runtimeProcess.ExecutablePath) -ieq $runtime) {
        [Console]::Error.WriteLine('Eric Task Master runtime is still in use. Keep all Agent tasks running; retry after an explicit idle-only Manager stop.')
        exit 10
      }
    }
    if (-not $unknown) { exit 0 }
    if ($attempt -lt 2) { Start-Sleep -Milliseconds 100 }
  }
  throw 'A Node runtime process could not be identified safely'
} catch {
  [Console]::Error.WriteLine('Eric Task Master runtime inspection failed. No process was stopped and no application files may be replaced.')
  exit 11
}
