# Wait for a pull request's checks, then merge it (squash by default) into the working branch, and optionally redeploy the test
# server. Refuses the release branch, a failing or missing check, a conflict, and a commit pushed while waiting.
# Reads delivery.yml. Needs git, gh and PowerShell 7.
#Requires -Version 7
param([Parameter(Position = 0)][int]$Pr, [switch]$Deploy, [switch]$NoWait, [switch]$Help)
$ErrorActionPreference = 'Stop'
if ($Help -or -not $Pr) {
  @'
Usage: wait-and-merge.ps1 <pr-number> [-Deploy] [-NoWait]

  -Deploy   after the merge, run deploy_command from delivery.yml and check health_url
  -NoWait   do not wait: merge only if every check has already passed

After every merge it names the open pull requests that change the same files (only those need bringing up to date),
then runs check_command on the working branch in this checkout; it deploys only when that check passed.
Waits at most checks_timeout_minutes (delivery.yml, default 60) for the checks.
Exit codes: 0 done, 1 refused or failed, 2 health check failed, 3 merged but the working branch fails its checks,
4 merged but the working branch was not checked, so nothing was deployed.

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
$method = Get-Setting 'merge_method'; if (-not $method) { $method = 'squash' }
if ($method -notin 'squash', 'merge', 'rebase') { Stop-With "merge_method in delivery.yml is '$method': use squash, merge or rebase." }
$timeoutMin = 60; $t = Get-Setting 'checks_timeout_minutes'; if ($t -match '^\d+$') { $timeoutMin = [int]$t }

$view = Invoke-Gh pr view $Pr --json 'state,baseRefName,headRefOid' | ConvertFrom-Json
$head = $view.headRefOid
if ($view.state -ne 'OPEN') { Stop-With "#$Pr is $($view.state), not open." }
if ($view.baseRefName -eq $release) { Stop-With "#$Pr goes into the release branch ${release}: only $(Get-Setting 'release_branch_by') merges that." }
if ($view.baseRefName -ne $working) { Stop-With "#$Pr goes into $($view.baseRefName), not the working branch $working." }

# gh pr checks exits non-zero while a check is pending or after one failed, so its answer is read from a tagged line,
# and a missing tag means gh itself failed.
function Get-Checks([string]$Jq) { ((& gh pr checks $Pr --json 'name,bucket' --jq $Jq 2>$null) | Select-Object -First 1) }

# Checks can take a moment to appear after a push.
$count = 0
foreach ($i in 1..12) {
  $line = Get-Checks '"COUNT \(length)"'
  if ($line -match '^COUNT (\d+)$') { $count = [int]$Matches[1] }
  if ($count -gt 0 -or $NoWait) { break }
  Start-Sleep -Seconds 10
}
if ($count -eq 0) { Stop-With "No check has run on #${Pr}: not merging." }

# Wait until no check is pending or one has failed, for at most checks_timeout_minutes: a stuck or queued check would
# otherwise keep the coordinator waiting forever. Whatever is still pending then is named below and nothing merges.
if (-not $NoWait) {
  "Waiting for the checks of #$Pr (at most $timeoutMin minutes)..."
  $deadline = (Get-Date).AddMinutes($timeoutMin)
  $misses = 0
  while ($true) {
    $line = Get-Checks '"WAIT \([.[] | select(.bucket == "pending")] | length) \([.[] | select(.bucket == "fail" or .bucket == "cancel")] | length)"'
    if ($line -match '^WAIT (\d+) (\d+)$') {
      $misses = 0
      if ($Matches[1] -eq '0' -or $Matches[2] -ne '0') { break }
    } elseif (++$misses -ge 3) { break }   # gh failed to answer: a network blip should not end a long wait
    if ((Get-Date) -ge $deadline) { [Console]::Error.WriteLine("Stopped waiting after $timeoutMin minutes."); break }
    Start-Sleep -Seconds 20
  }
}
$line = Get-Checks '"BAD " + ([.[] | select(.bucket != "pass" and .bucket != "skipping") | "\(.name): \(.bucket)"] | join(", "))'
if ($line -notmatch '^BAD ?(.*)$') { Stop-With "Could not read the checks of #${Pr}: not merging." }
if ($Matches[1]) { Stop-With "Not merging #${Pr}: $($Matches[1])" }

# Just after another merge GitHub answers UNKNOWN for a while, until it has worked out whether this branch conflicts or
# is behind. Wait up to 15 seconds for its answer; after that the merge goes ahead and GitHub's own refusal decides.
foreach ($try in 1..6) {
  $now = Invoke-Gh pr view $Pr --json 'headRefOid,mergeable,mergeStateStatus' | ConvertFrom-Json
  if ($now.mergeable -ne 'UNKNOWN' -or $try -eq 6) { break }
  if ($try -eq 1) { "GitHub is still working out whether #$Pr conflicts with ${working}: waiting." }
  Start-Sleep -Seconds 3
}
if ($now.headRefOid -ne $head) { Stop-With "A new commit was pushed to #$Pr while waiting: run this again for it." }
if ($now.mergeable -eq 'CONFLICTING') { Stop-With "#$Pr conflicts with ${working}: bring the branch up to date first, then run this again." }

# The files this pull request changes, to name the open pull requests that change the same ones after the merge.
$mergedFiles = @((Invoke-Gh pr view $Pr --json files | ConvertFrom-Json).files | ForEach-Object { $_.path })

# --match-head-commit: GitHub refuses the merge if the branch moved after these checks. A branch that is only behind
# merges, unless the repository requires branches to be up to date: only then is it refused, and that is explained.
& gh pr merge $Pr "--$method" --delete-branch --match-head-commit $head
$code = $LASTEXITCODE
# gh also deletes the local branch, which fails while a worktree still has it checked out: the merge itself may have
# happened, so GitHub's answer decides.
if ($code -ne 0 -and "$(& gh pr view $Pr --json state --jq '"STATE \(.state)"' 2>$null | Select-Object -First 1)" -eq 'STATE MERGED') {
  [Console]::Error.WriteLine("gh reported an error after merging #$Pr (exit $code), most likely deleting its branch; GitHub shows it merged. If its branch is still on GitHub, delete it there.")
  $code = 0
}
if ($code -ne 0) {
  if ($now.mergeStateStatus -eq 'BEHIND') {
    Stop-With "GitHub refused #${Pr}: it is behind $working and the repository requires branches to be up to date before merging. That rule reruns every pull request's checks after each merge; turning it off for $working is your choice (see references/merge-and-deploy.md). Otherwise bring the branch up to date and run this again."
  }
  Stop-With "The merge of #$Pr failed (exit $code)."
}
"Merged #$Pr into $working."

# Only the open pull requests that change a file this one changed need bringing up to date; the rest merge as they are.
$open = & gh pr list --base $working --state open --limit 100 --json 'number,files' 2>$null
if ($LASTEXITCODE -ne 0) {
  [Console]::Error.WriteLine("Could not list the open pull requests into ${working}: check by hand which ones change the files #$Pr changed.")
} else {
  $overlap = foreach ($p in @(($open -join "`n") | ConvertFrom-Json)) {
    $shared = @($p.files | ForEach-Object { $_.path } | Where-Object { $mergedFiles -ccontains $_ })
    if ($shared.Count) { "  #$($p.number) $($shared -join ', ')" }
  }
  if ($overlap) {
    "Bring these up to date before merging them (they change files #$Pr changed):"
    $overlap
  } else {
    "No open pull request into $working changes the files #$Pr changed: the others merge as they are."
  }
}

# Check the working branch itself: what two stories break only together shows here, before the test server runs it.
$checked = $false
$check = Get-Setting 'check_command'
$branch = "$(git -C $root branch --show-current)".Trim()
# Untracked files do not stop the check (a worktree folder inside the repository is one): git pull --ff-only already
# refuses to overwrite one.
$changes = @(git -C $root status --porcelain --untracked-files=no)
$pulled = $false
if ($check -and $branch -eq $working -and -not $changes) { git -C $root pull -q --ff-only *> $null; $pulled = $LASTEXITCODE -eq 0 }
if (-not $check) {
  "Did not check ${working}: no check_command in delivery.yml."
} elseif ($branch -ne $working) {
  $on = if ($branch) { $branch } else { 'a detached HEAD' }
  "Did not check ${working}: the main checkout is on $on, not $working. Switch to $working, pull it and run check_command by hand."
} elseif ($changes) {
  $paths = ($changes | Select-Object -First 3 | ForEach-Object { $_.Substring(3) }) -join ', '
  "Did not check ${working}: the main checkout has uncommitted changes ($paths). Deal with them, then pull $working and run check_command by hand."
} elseif (-not $pulled) {
  "Did not check ${working}: git pull --ff-only failed. Pull $working by hand and run check_command."
} else {
  "Checking ${working}: $check"
  $global:LASTEXITCODE = 0
  Push-Location $root
  try { Invoke-Expression $check; $code = $LASTEXITCODE } catch { $code = 1 } finally { Pop-Location }
  if ($code -ne 0) {
    Stop-With "$working fails its checks after #$Pr. Do not merge or deploy anything else until a pull request (a revert or a fix) makes it green again." 3
  }
  "$working passes its checks after #$Pr."
  $checked = $true
}

if ($Deploy) {
  if (-not $checked) { Stop-With 'Not deploying a branch that was not checked.' 4 }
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
