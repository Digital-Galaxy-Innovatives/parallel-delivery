# The state of the work, for a status report: open pull requests, open issues by label, the latest merges on the
# working branch, and the test server's health. Reads delivery.yml at the repository root. Needs git, gh and
# PowerShell 7.
#Requires -Version 7
param([int]$Merges = 10, [switch]$Help)
$ErrorActionPreference = 'Stop'
if ($Help) { 'Usage: status.ps1 [-Merges N]   (default 10 latest merges on the working branch)'; exit 0 }

$root = (git rev-parse --show-toplevel).Trim()
$cfg = Join-Path $root 'delivery.yml'
function Get-Setting([string]$Key) {
  if (-not (Test-Path $cfg)) { return '' }
  $line = Get-Content $cfg | Where-Object { $_ -cmatch "^${Key}:" } | Select-Object -First 1
  if (-not $line) { return '' }
  return (($line -creplace "^${Key}:\s*", '') -replace '\s+#.*$', '').Trim()
}
# Names each line that has one of these keys in other letter case or with a space before the colon. A setting is read as
# "key:" exactly, so such a line would be passed over without a word. The same in every script and its twin.
function Get-Misspelt([string[]]$Keys) {
  $right = @{}; foreach ($k in $Keys) { $right[$k] = $k }
  $n = 0
  foreach ($line in (Get-Content $cfg)) {
    $n++
    if ($line -cnotmatch '^([A-Za-z0-9_.-]+)[ \t]*:') { continue }
    $key = $line.Substring(0, $line.IndexOf(':')); $want = $right[$Matches[1]]
    if ($want -and $key -cne $want) { "delivery.yml line ${n}: '${key}:' is not read. Write '${want}:', in this letter case and with no space before the colon." }
  }
}
if (Test-Path $cfg) {
  $wrong = Get-Misspelt 'working_branch', 'health_url'
  if ($wrong) { [Console]::Error.WriteLine($wrong -join "`n"); exit 1 }
}
$working = Get-Setting 'working_branch'; if (-not $working) { $working = 'dev' }
$health = Get-Setting 'health_url'

'== Open pull requests'
gh pr list --state open --json number,title,headRefName,baseRefName --jq '.[] | "#\(.number) \(.title)  [\(.headRefName) -> \(.baseRefName)]"'
''
'== Open issues by label'
gh issue list --state open --limit 300 --json number,title,labels --jq 'map({l: ([.labels[].name] | sort | join(",") | if . == "" then "(no label)" else . end), n: .number, t: .title}) | sort_by(.l, .n) | .[] | "[\(.l)] #\(.n) \(.t)"'
''
"== Latest merges on $working"
git -C $root fetch -q origin $working
git -C $root log --oneline -n $Merges "origin/$working"
''
if ($health) {
  try { $code = (Invoke-WebRequest -Uri $health -TimeoutSec 15 -UseBasicParsing -SkipHttpErrorCheck).StatusCode } catch { $code = 'no answer' }
  "== Test server health: $code ($health)"
} else { '== Test server: no health_url in delivery.yml' }
