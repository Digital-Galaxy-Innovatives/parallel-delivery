# Wait for a pull request's checks, then squash-merge it into the working branch, and optionally redeploy the test
# server. Refuses the release branch, a failing or missing check, and a conflict. Reads delivery.yml. Needs git and gh.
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

$root = (git rev-parse --show-toplevel).Trim()
$cfg = Join-Path $root 'delivery.yml'
if (-not (Test-Path $cfg)) { Write-Error "No delivery.yml at ${root}: fill it in first (delivery.example.yml)." }
function Get-Setting([string]$Key) {
  $line = Get-Content $cfg | Where-Object { $_ -match "^$Key\s*:" } | Select-Object -First 1
  if (-not $line) { return '' }
  return (($line -replace "^$Key\s*:\s*", '') -replace '\s+#.*$', '').Trim()
}
function Stop-With([string]$Message, [int]$Code = 1) { [Console]::Error.WriteLine($Message); exit $Code }
$working = Get-Setting 'working_branch'; $release = Get-Setting 'release_branch'

$view = gh pr view $Pr --json state,baseRefName | ConvertFrom-Json
if ($view.state -ne 'OPEN') { Stop-With "#$Pr is $($view.state), not open." }
if ($view.baseRefName -eq $release) { Stop-With "#$Pr goes into the release branch ${release}: only $(Get-Setting 'release_branch_by') merges that." }
if ($view.baseRefName -ne $working) { Stop-With "#$Pr goes into $($view.baseRefName), not the working branch $working." }

# Checks can take a moment to appear after a push.
$count = 0
foreach ($i in 1..12) {
  $count = [int](gh pr checks $Pr --json name --jq 'length' 2>$null)
  if ($count -gt 0 -or $NoWait) { break }
  Start-Sleep -Seconds 10
}
if ($count -eq 0) { Stop-With "No check has run on #${Pr}: not merging." }

if (-not $NoWait) {
  "Waiting for the checks of #$Pr..."
  gh pr checks $Pr --watch --fail-fast --interval 20 | Out-Null
}
$bad = gh pr checks $Pr --json name,bucket --jq '[.[] | select(.bucket != "pass" and .bucket != "skipping")] | map("\(.name): \(.bucket)") | join(", ")'
if ($bad) { Stop-With "Not merging #${Pr}: $bad" }

$mergeable = gh pr view $Pr --json mergeable --jq .mergeable
if ($mergeable -eq 'CONFLICTING') { Stop-With "#$Pr conflicts with ${working}: bring the branch up to date first." }

gh pr merge $Pr --squash --delete-branch
"Merged #$Pr into $working."
if ((git -C $root branch --show-current).Trim() -eq $working) { git -C $root pull -q --ff-only }

if ($Deploy) {
  $cmd = Get-Setting 'deploy_command'
  if (-not $cmd) { Stop-With 'No deploy_command in delivery.yml.' }
  "Deploying: $cmd"
  Invoke-Expression $cmd
  $health = Get-Setting 'health_url'
  if ($health) {
    try { $code = (Invoke-WebRequest -Uri $health -TimeoutSec 20 -UseBasicParsing -SkipHttpErrorCheck).StatusCode } catch { $code = 'no answer' }
    "Health: $code ($health)"
    if ($code -ne 200) { exit 2 }
  }
}
