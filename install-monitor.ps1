# Install or update the agent monitor on this machine (once per machine, not per project).
#   .\install-monitor.ps1 [-Destination <folder>]        (default: ~\.agent-monitor)
# Copies monitor/ there. Your own agent-monitor.config.json in that folder is kept. Needs Node 22 or later.
# Start it: node ~\.agent-monitor\src\index.js   then open http://127.0.0.1:4317
param([string]$Destination = (Join-Path $HOME '.agent-monitor'), [switch]$Help)
$ErrorActionPreference = 'Stop'
if ($Help) { Get-Content $PSCommandPath | Select-Object -Skip 1 -First 4 | ForEach-Object { $_ -replace '^# ?', '' }; exit 0 }

$src = Join-Path $PSScriptRoot 'monitor'
if (-not (Test-Path (Join-Path $src 'src/index.js'))) { throw "The monitor is missing from $src." }
$node = Get-Command node -ErrorAction SilentlyContinue
if (-not $node) { [Console]::Error.WriteLine('Node.js is not installed: the monitor needs Node 22 or later.'); exit 1 }
$major = [int]((& node --version).TrimStart('v').Split('.')[0])
if ($major -lt 22) { [Console]::Error.WriteLine("Node $major is too old: the monitor needs Node 22 or later."); exit 1 }

New-Item -ItemType Directory -Force $Destination | Out-Null
foreach ($part in 'src', 'public', 'test', 'demo') {
  $to = Join-Path $Destination $part
  if (Test-Path $to) { Remove-Item -Recurse -Force $to }
  Copy-Item -Recurse (Join-Path $src $part) $to
}
foreach ($file in 'package.json', 'README.md') { Copy-Item -Force (Join-Path $src $file) (Join-Path $Destination $file) }
$version = (Get-Content (Join-Path $PSScriptRoot 'VERSION') -Raw).Trim()
Set-Content -NoNewline -Path (Join-Path $Destination 'VERSION') -Value "$version`n"

"Installed the agent monitor in $Destination ($version)."
"Start it:   node `"$(Join-Path $Destination 'src\index.js')`"   then open http://127.0.0.1:4317"
"Snapshot:   node `"$(Join-Path $Destination 'src\index.js')`" --once"
