# Wait for a pull request's checks, then squash-merge it into the working branch, and optionally redeploy the test
# server. Refuses the release branch, a failing or missing check, a conflict, and a commit pushed while waiting.
# Reads delivery.yml. Needs git and gh.
param([Parameter(Position = 0)][int]$Pr, [switch]$Deploy, [switch]$NoWait, [switch]$Help)
$ErrorActionPreference = 'Stop'
if ($Help -or -not $Pr) {
  @'
Usage: wait-and-merge.ps1 <pr-number> [-Deploy] [-NoWait]

  -Deploy   after the merge, run deploy_command from delivery.yml and check health_url
  -NoWait   do not wait: merge only if every check has already passed

Merge only after the pull request has been reviewed. Never use this for the release branch.
'@
  if ($Help) { exit 0 } else { exit 1 }
}
function Stop-With([string]$Message, [int]$Code = 1) { [Console]::Error.WriteLine($Message); exit $Code }
# PowerShell does not stop when an external command fails: every gh call below checks $LASTEXITCODE or a tagged answer.
function Invoke-Gh {
  $out = & gh @args 2>$null
  if ($LASTEXITCODE -ne 0) { Stop-With "gh $($args -join ' ') failed (exit $LASTEXITCODE)." }
  return $out
}

$root = (git rev-parse --show-toplevel).Trim()
$cfg = Join-Path $root 'delivery.yml'
if (-not (Test-Path $cfg)) { Stop-With "No delivery.yml at ${root}: fill it in first (delivery.example.yml)." }
function Get-Setting([string]$Key) {
  $line = Get-Content $cfg | Where-Object { $_ -match "^$Key\s*:" } | Select-Object -First 1
  if (-not $line) { return '' }
  return (($line -replace "^$Key\s*:\s*", '') -replace '\s+#.*$', '').Trim()
}
$working = Get-Setting 'working_branch'; $release = Get-Setting 'release_branch'

$view = Invoke-Gh pr view $Pr --json state,baseRefName,headRefOid | ConvertFrom-Json
$head = $view.headRefOid
if ($view.state -ne 'OPEN') { Stop-With "#$Pr is $($view.state), not open." }
if ($view.baseRefName -eq $release) { Stop-With "#$Pr goes into the release branch ${release}: only $(Get-Setting 'release_branch_by') merges that." }
if ($view.baseRefName -ne $working) { Stop-With "#$Pr goes into $($view.baseRefName), not the working branch $working." }

# gh pr checks exits non-zero while a check is pending or after one failed, so its answer is read from a tagged line,
# and a missing tag means gh itself failed.
function Get-Checks([string]$Jq) { ((& gh pr checks $Pr --json name,bucket --jq $Jq 2>$null) | Select-Object -First 1) }

# Checks can take a moment to appear after a push.
$count = 0
foreach ($i in 1..12) {
  $line = Get-Checks '"COUNT \(length)"'
  if ($line -match '^COUNT (\d+)$') { $count = [int]$Matches[1] }
  if ($count -gt 0 -or $NoWait) { break }
  Start-Sleep -Seconds 10
}
if ($count -eq 0) { Stop-With "No check has run on #${Pr}: not merging." }

if (-not $NoWait) {
  "Waiting for the checks of #$Pr..."
  & gh pr checks $Pr --watch --fail-fast --interval 20 *> $null
}
$line = Get-Checks '"BAD " + ([.[] | select(.bucket != "pass" and .bucket != "skipping") | "\(.name): \(.bucket)"] | join(", "))'
if ($line -notmatch '^BAD ?(.*)$') { Stop-With "Could not read the checks of #${Pr}: not merging." }
if ($Matches[1]) { Stop-With "Not merging #${Pr}: $($Matches[1])" }

$now = Invoke-Gh pr view $Pr --json headRefOid,mergeable | ConvertFrom-Json
if ($now.headRefOid -ne $head) { Stop-With "A new commit was pushed to #$Pr while waiting: run this again for it." }
if ($now.mergeable -eq 'CONFLICTING') { Stop-With "#$Pr conflicts with ${working}: bring the branch up to date first." }

# --match-head-commit: GitHub refuses the merge if the branch moved after these checks.
& gh pr merge $Pr --squash --delete-branch --match-head-commit $head
if ($LASTEXITCODE -ne 0) { Stop-With "The merge of #$Pr failed (exit $LASTEXITCODE)." }
"Merged #$Pr into $working."
if ((git -C $root branch --show-current).Trim() -eq $working) { git -C $root pull -q --ff-only }

if ($Deploy) {
  $cmd = Get-Setting 'deploy_command'
  if (-not $cmd) { Stop-With 'No deploy_command in delivery.yml.' }
  "Deploying: $cmd"
  Invoke-Expression $cmd
  if ($LASTEXITCODE -ne 0) { Stop-With "The deploy command failed (exit $LASTEXITCODE)." }
  $health = Get-Setting 'health_url'
  if ($health) {
    try { $code = (Invoke-WebRequest -Uri $health -TimeoutSec 20 -UseBasicParsing -SkipHttpErrorCheck).StatusCode } catch { $code = 'no answer' }
    "Health: $code ($health)"
    if ($code -ne 200) { exit 2 }
  }
}
