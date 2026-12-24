# Wait for a pull request's checks, then merge it (squash by default) into the working branch, and optionally redeploy the test
# server. Refuses the release branch, a failing or missing check, a conflict, a missing review record, and a commit pushed while waiting.
# Reads delivery.yml. Needs git, gh and PowerShell 7.
#Requires -Version 7
param([Parameter(Position = 0)][int]$Pr, [switch]$Deploy, [switch]$NoWait, [switch]$NoCheck, [switch]$Help,
  [Parameter(ValueFromRemainingArguments)][string[]]$Extra)
$ErrorActionPreference = 'Stop'
function Stop-With([string]$Message, [int]$Code = 1) { [Console]::Error.WriteLine($Message); exit $Code }
# Not $Extra alone: a list holding one empty word is false. Under strict mode, null has no Count.
if ($null -ne $Extra -and $Extra.Count -and -not $Help) {
  if ($Extra[0].StartsWith('-')) { Stop-With "Unknown option '$($Extra[0])': -Help lists the options." }
  Stop-With "Give one pull request number: got '$Pr' and '$($Extra[0])'."
}
if ($Help -or -not $Pr) {
  @'
Usage: wait-and-merge.ps1 <pr-number> [-Deploy] [-NoWait] [-NoCheck]

  -Deploy   after the merge, run deploy_command from delivery.yml and check health_url
  -NoWait   do not wait: merge only if every check has already passed
  -NoCheck  skip the local working-branch check (for a project whose working-branch check runs elsewhere); nothing else merges or deploys until that check is green. Refused with -Deploy

After every merge it names the open pull requests that change the same files (only those need bringing up to date),
then runs check_command on the working branch in this checkout, unless -NoCheck is given; it deploys only when that check passed.
One check runs at a time: a second run waits for the first (a lock file in the git directory). With
check_database_prefix set, each check gets a database of its own, dropped when it ends.
Waits at most checks_timeout_minutes (delivery.yml, default 60) for the checks, and as long for another run's check.
Exit codes: 0 done, 1 refused or failed, 2 health check failed, 3 merged but the working branch fails its checks,
4 merged but the working branch was not checked, so nothing was deployed; also 4 when the check could not run
(for example spawn UNKNOWN on a busy machine), with or without -Deploy.

Merge only after the pull request has been reviewed (expects a "Review: pass at <commit>" comment by an account that can push to
this repository, or the one this runs as, unless review_record is off). Never use this for the release branch.
'@
  if ($Help) { exit 0 } else { exit 1 }
}
if ($Deploy -and $NoCheck) { Stop-With 'Cannot use -NoCheck with -Deploy: a branch that was not checked is not deployed.' }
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
  $line = Get-Content $cfg | Where-Object { $_ -cmatch "^${Key}:" } | Select-Object -First 1
  if (-not $line) { return '' }
  # A value that is only a comment (key:   # note) is empty.
  return ((($line -creplace "^${Key}:\s*", '') -replace '^#.*$', '') -replace '\s+#.*$', '').Trim()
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
$wrong = Get-Misspelt 'working_branch', 'release_branch', 'release_branch_by', 'merge_method', 'review_record',
  'checks_timeout_minutes', 'check_command', 'check_database_prefix', 'check_database_variable', 'check_database_from',
  'check_database_drop_command', 'check_machine_errors', 'deploy_command', 'health_url'
if ($wrong) { Stop-With ($wrong -join "`n") }
$working = Get-Setting 'working_branch'; $release = Get-Setting 'release_branch'
$method = Get-Setting 'merge_method'; if (-not $method) { $method = 'squash' }
if ($method -notin 'squash', 'merge', 'rebase') { Stop-With "merge_method in delivery.yml is '$method': use squash, merge or rebase." }
$reviewRecord = Get-Setting 'review_record'; if (-not $reviewRecord) { $reviewRecord = 'required' }
# Case-sensitive, as in the bash twin: OFF is not a way to skip the review.
if ($reviewRecord -cnotin 'required', 'off') { Stop-With "review_record in delivery.yml is '$reviewRecord': use required or off." }
$timeoutMin = 60; $t = Get-Setting 'checks_timeout_minutes'; if ($t -match '^\d+$') { $timeoutMin = [int]$t }

$view = Invoke-Gh pr view $Pr --json 'state,baseRefName,headRefOid,url' | ConvertFrom-Json
# Where the pull request is, for gh api: left to itself that asks github.com, also for a project on another host.
if ("$($view.url)" -notmatch '^https://([^/]+)/([^/]+)/([^/]+)/') { Stop-With "Could not read #$Pr." }
$ghHost, $owner, $repo = $Matches[1], $Matches[2], $Matches[3]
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

if ($reviewRecord -eq 'off') {
  'Review record was not checked (review_record: off in delivery.yml).'
} else {
  # Each first line comes after GitHub's word on who wrote it: whether the account this runs as did, and the login, or "-"
  # for an app or a deleted account. Asked with GraphQL: gh pr view gives an app the same name as a person's account.
  $comments = @(& gh api graphql --hostname $ghHost --paginate -f "owner=$owner" -f "repo=$repo" -F "pr=$Pr" `
    -f 'query=query($owner: String!, $repo: String!, $pr: Int!, $endCursor: String) { repository(owner: $owner, name: $repo) { pullRequest(number: $pr) { comments(first: 100, after: $endCursor) { pageInfo { hasNextPage endCursor } nodes { viewerDidAuthor author { __typename login } body } } } } }' `
    --jq '.data.repository.pullRequest.comments.nodes[] | "\(.viewerDidAuthor) \(if .author.__typename == "User" then .author.login else "-" end) " + (.body + "\n" | gsub("\r"; "") | split("\n")[0])' 2>$null)
  if ($LASTEXITCODE -ne 0) { Stop-With "Could not read comments of #$Pr." }
  # Whether an account can push here: yes, no, or unread when GitHub does not say. Its association with the repository
  # does not tell: a member or a collaborator may have no more than read access. GitHub says write for the maintain role
  # too, and read for triage. gh prints GitHub's error text as an answer, so its exit code counts first.
  function Get-CanPush([string]$Login) {
    $answer = "$(& gh api --hostname $ghHost "repos/$owner/$repo/collaborators/$Login/permission" --jq .permission)"
    if ($LASTEXITCODE -ne 0) { return 'unread' }
    if ($answer -cin 'admin', 'write') { return 'yes' }
    if ($answer -cin 'read', 'none') { return 'no' }
    return 'unread'
  }
  $headLc = $head.ToLowerInvariant()
  $reviewOk = $false; $untrusted = $false; $unread = @(); $asked = @()
  foreach ($line in $comments) {
    $own, $by, $first = "$line" -split ' ', 3
    $first = "$first".TrimEnd()
    if ($first -cmatch '^Review: pass at +([0-9a-fA-F]{7,})(?:\s|$)') {
      $c = $Matches[1].ToLowerInvariant()
      if ($headLc.StartsWith($c)) {
        if ($own -ceq 'true') { $reviewOk = $true; break }
        $untrusted = $true
        # Each author is asked for once.
        if ($by -cnotmatch '^[A-Za-z0-9_][A-Za-z0-9_-]*$' -or $asked -ccontains $by) { continue }
        $asked += $by
        $can = Get-CanPush $by
        if ($can -ceq 'yes') { $reviewOk = $true; break }
        if ($can -ceq 'unread') { $unread += $by }
      }
    }
  }
  if (-not $reviewOk) {
    $shortHead = if ($head.Length -gt 7) { $head.Substring(0, 7) } else { $head }
    if ($unread) { Stop-With "Not merging #${Pr}: could not read whether $($unread -join ', ') can push to this repository, so a `"Review: pass at $shortHead`" comment is not counted. GitHub answers that only to an account that can push here itself: check who gh is signed in as (gh auth status), then run this again." }
    if ($untrusted) { Stop-With "Not merging #${Pr}: every `"Review: pass at $shortHead`" comment is by an account that does not count. Only an account that can push to this repository, or the one this runs as, counts: being a member or a collaborator is not enough. Review it, post the result as one that counts, then run this again." }
    Stop-With "Not merging #${Pr}: no `"Review: pass at $shortHead`" comment for its head commit $shortHead. Review it, post the result, then run this again."
  }
}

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

if ($NoCheck) {
  "Did not check $working here (--no-check): the check that runs for the merge commit decides."
  exit 0
}

# Check the working branch itself: what two stories break only together shows here, before the test server runs it.
$checked = $false
$check = Get-Setting 'check_command'
$branch = "$(git -C $root branch --show-current)".Trim()

# One check at a time in this checkout: a second merge's pull would change the files under the first check, and the two
# would share whatever the check uses (a test database). The lock is a file under the git directory, shared by every
# worktree and by the bash twin. It holds "<pr> <pid> <start>": the pull request whose check holds it, the process that
# took it and when, in Unix seconds.
$gitDir = "$(git -C $root rev-parse --git-common-dir)".Trim()
if (-not [System.IO.Path]::IsPathRooted($gitDir)) { $gitDir = Join-Path $root $gitDir }
$lock = Join-Path $gitDir 'parallel-delivery-check.lock'
$log = Join-Path $gitDir "parallel-delivery-check-$Pr.log"
$script:scratch = ''; $script:dbVar = ''; $script:dropCmd = ''
$myLock = "$Pr $PID $([DateTimeOffset]::UtcNow.ToUnixTimeSeconds())"
function Read-Lock { try { ([System.IO.File]::ReadAllText($lock) -split "`r?`n")[0] } catch { '' } }
function Get-Lock {
  # CreateNew makes the file only when it is not there, so two runs never both get it.
  try {
    $stream = [System.IO.File]::Open($lock, [System.IO.FileMode]::CreateNew, [System.IO.FileAccess]::Write, [System.IO.FileShare]::Read)
    try { $bytes = [System.Text.Encoding]::ASCII.GetBytes("$myLock`n"); $stream.Write($bytes, 0, $bytes.Length) } finally { $stream.Dispose() }
    return $true
  } catch { return $false }
}
function Wait-ForLock {
  $deadline = (Get-Date).AddMinutes($timeoutMin); $said = ''; $staleSaid = ''
  while (-not (Get-Lock)) {
    $held = Read-Lock
    $parts = @("$held".Trim() -split '\s+')
    $holder = if ($parts[0] -match '^\d+$') { $parts[0] } else { '' }
    $holderPid = if ($parts.Count -gt 1 -and $parts[1] -match '^\d+$') { [int]$parts[1] } else { 0 }
    $start = if ($parts.Count -gt 2 -and $parts[2] -match '^\d+$') { [long]$parts[2] } else { 0 }
    # Not plain output: inside a function that would become part of what it returns.
    if ($holder -and $said -ne $held) {
      $age = if ($start) { "started $([math]::Floor(([DateTimeOffset]::UtcNow.ToUnixTimeSeconds() - $start) / 60)) minutes ago, " } else { '' }
      [Console]::Out.WriteLine("Waiting for the $working check of #$holder to finish (${age}at most $timeoutMin minutes)...")
      $said = $held
    }
    if ($holderPid -and $staleSaid -ne $held -and -not (Get-Process -Id $holderPid -ErrorAction SilentlyContinue)) {
      [Console]::Out.WriteLine("The lock looks stale: process $holderPid, which took it for #$holder, is no longer running on this machine. If no check is running, delete $lock.")
      $staleSaid = $held
    }
    if ((Get-Date) -ge $deadline) { return $false }
    Start-Sleep -Seconds 5
  }
  return $true
}
# On every way out, once: drop the check's own database, then let the next check in.
function Complete-Check {
  if ($script:scratch) {
    $name = $script:scratch; $script:scratch = ''
    if (-not $script:dropCmd) {
      [Console]::Error.WriteLine("Left the check's database $name in place: no check_database_drop_command in delivery.yml. Drop it by hand.")
    } else {
      Push-Location $root
      try { $global:LASTEXITCODE = 0; Invoke-Expression $script:dropCmd *> $null; $dropped = $LASTEXITCODE -eq 0 } catch { $dropped = $false } finally { Pop-Location }
      if ($dropped) { [Console]::Out.WriteLine("Dropped the check's database $name.") }
      else { [Console]::Error.WriteLine("Could not drop the check's database ${name}: drop it by hand. The check's result stands.") }
    }
    [Environment]::SetEnvironmentVariable($script:dbVar, $null)
  }
  Remove-Item -Force -ErrorAction SilentlyContinue $log
  # Only this run's own lock: one deleted by hand and taken by another run since stays.
  if ((Read-Lock) -eq $myLock) { Remove-Item -Force -ErrorAction SilentlyContinue $lock }
}

# A value from the environment, else from .env at the top of the repository (KEY=value, quoted or not).
function Get-EnvSetting([string]$Name) {
  $value = [Environment]::GetEnvironmentVariable($Name)
  $file = Join-Path $root '.env'
  if (-not $value -and (Test-Path $file)) {
    $line = Get-Content $file | Where-Object { $_ -match "^\s*(export\s+)?$Name\s*=" } | Select-Object -Last 1
    if ($line) {
      $value = ($line -replace "^\s*(export\s+)?$Name\s*=\s*", '')
      if ($value -match '^"(.*)"$' -or $value -match "^'(.*)'$") { $value = $Matches[1] } else { $value = ($value -replace '\s+#.*$', '').Trim() }
    }
  }
  return "$value"
}
# With check_database_prefix set, the check gets a database of its own, <prefix>_<pr>: the address in the first of
# check_database_from that is set, with only the database name changed, in the variable check_database_variable.
# Neither address is ever printed. Returns why it could not, or '' when it could.
function Set-OwnDatabase {
  $prefix = Get-Setting 'check_database_prefix'
  if (-not $prefix) { return '' }
  $script:dbVar = Get-Setting 'check_database_variable'; if (-not $script:dbVar) { $script:dbVar = 'TEST_DATABASE_URL' }
  $from = Get-Setting 'check_database_from'; if (-not $from) { $from = 'TEST_DATABASE_URL DATABASE_URL' }
  $script:dropCmd = Get-Setting 'check_database_drop_command'
  $name = "${prefix}_$Pr"
  if ($name -cnotmatch '^[a-z][a-z0-9_]*$' -or $prefix -cnotmatch '(^|_)(test|scratch)(_|$)' -or $name.Length -gt 63) {
    $shown = if ($name.Length -gt 80) { $name.Substring(0, 80) } else { $name }
    return "check_database_prefix in delivery.yml must be lower-case letters, digits and _, have test or scratch as a word of its own (my_test_merge), and leave the name ($shown) at most 63 characters"
  }
  $names = @($from -split '\s+' | Where-Object { $_ })
  foreach ($v in @($script:dbVar) + $names) { if ($v -notmatch '^[A-Za-z_][A-Za-z0-9_]*$') { return "'$v' in delivery.yml is not a variable name" } }
  $base = ''; $source = ''
  foreach ($v in $names) { $base = Get-EnvSetting $v; $source = $v; if ($base) { break } }
  if (-not $base) { return "none of $($names -join ' ') is set, in the environment or in .env" }
  # Scheme, credentials, host, port and options stay; only the database name changes. The authority ends at the first
  # / ? or #, so an @ in the options cannot move it.
  $url = [regex]::Replace($base, '^([A-Za-z][A-Za-z0-9+.-]*://[^/?#]*)(/[^?#]*)?', { param($m) "$($m.Groups[1].Value)/$name" })
  # The database the check will use is the path before any ? or #: it must be exactly the new name.
  $got = if ($url -match '^[A-Za-z][A-Za-z0-9+.-]*://[^/?#]*/([^?#]*)') { $Matches[1] } else { '' }
  if ($got -cne $name) { return "$source does not hold a database address (scheme://host/name)" }
  [Environment]::SetEnvironmentVariable($script:dbVar, $url)
  $script:scratch = $name
  return ''
}

# Lines that say the machine, not the code, stopped the check: a test file that never started is not a failing test.
$machineErrors = Get-Setting 'check_machine_errors'
# Case-sensitive, and the error codes as words of their own: openFile is not ENFILE.
if (-not $machineErrors) { $machineErrors = '(^|[^A-Za-z0-9_])(spawn (UNKNOWN|EAGAIN|ENOMEM)|EMFILE|ENFILE)([^A-Za-z0-9_]|$)|Cannot allocate memory|Resource temporarily unavailable' }
function Stop-NotRun([string]$Why) {
  Stop-With "$Why $working was not checked after #${Pr}: do not merge or deploy anything else until a check of $working has run." 4
}

try {
  if (-not $check) {
    "Did not check ${working}: no check_command in delivery.yml."
  } elseif ($branch -ne $working) {
    $on = if ($branch) { $branch } else { 'a detached HEAD' }
    "Did not check ${working}: the main checkout is on $on, not $working. Switch to $working, pull it and run check_command by hand."
  } elseif (-not (Wait-ForLock)) {
    Stop-NotRun "Another check still holds $lock after $timeoutMin minutes. If no check is running, delete that file and run check_command by hand."
  } else {
    # Untracked files do not stop the check (a worktree folder inside the repository is one): git pull --ff-only already
    # refuses to overwrite one.
    $changes = @(git -C $root status --porcelain --untracked-files=no)
    $pulled = $false
    if (-not $changes) { git -C $root pull -q --ff-only *> $null; $pulled = $LASTEXITCODE -eq 0 }
    if ($changes) {
      $paths = ($changes | Select-Object -First 3 | ForEach-Object { $_.Substring(3) }) -join ', '
      "Did not check ${working}: the main checkout has uncommitted changes ($paths). Deal with them, then pull $working and run check_command by hand."
    } elseif (-not $pulled) {
      "Did not check ${working}: git pull --ff-only failed. Pull $working by hand and run check_command."
    } elseif ($whyNot = Set-OwnDatabase) {
      Stop-NotRun "Could not give the check its own database: $whyNot."
    } else {
      "Checking ${working}: $check"
      if ($script:scratch) { "The check runs on a database of its own, $($script:scratch) ($($script:dbVar)), dropped when it ends." }
      # In a pwsh of its own, so that its error output is captured as well as shown.
      $pwsh = (Get-Process -Id $PID).Path
      $inner = "`$global:LASTEXITCODE = 0; try { $check } catch { [Console]::Error.WriteLine(`$_); exit 1 }; exit `$LASTEXITCODE"
      Push-Location $root
      try {
        & $pwsh -NoProfile -NonInteractive -Command $inner 2>&1 | ForEach-Object { "$_" } | Tee-Object -FilePath $log
        $code = $LASTEXITCODE
      } finally { Pop-Location }
      $hits = @(if ($code -ne 0 -and (Test-Path $log)) { Get-Content $log | Where-Object { $_ -cmatch $machineErrors } })
      if ($hits.Count) {
        $first = ($hits[0] -replace '://[^/@\s]*@', '://[hidden]@')
        if ($first.Length -gt 160) { $first = $first.Substring(0, 160) }
        Stop-NotRun "The check could not run in full: the machine refused to start part of it ($($hits.Count) line(s) such as: $first). That is not a test failure. Run check_command again when the machine is less busy."
      }
      if ($code -ne 0) {
        Stop-With "$working fails its checks after #$Pr. Do not merge or deploy anything else until a pull request (a revert or a fix) makes it green again." 3
      }
      "$working passes its checks after #$Pr."
      $checked = $true
    }
  }
} finally {
  Complete-Check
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
