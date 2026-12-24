# Pre-flight readiness check: is the project, and every agent tool and model taking part, ready for a delivery run?
# Reads delivery.yml. Checks the settings, git, GitHub, labels, the check and deploy commands, the test server and the
# agent monitor, then each agent: installed, signed in, and a small real run in a throwaway worktree (the probe).
# It reports and suggests fixes; it never installs, updates, signs in, changes a setting or pushes.
#Requires -Version 7
param([switch]$Quick, [string]$Agent = '', [switch]$RunCheck, [switch]$Help)
$ErrorActionPreference = 'Continue'
if ($Help) {
  @'
Usage: preflight.ps1 [-Quick] [-Agent <tool or tool:model>] [-RunCheck]

  -Quick      skip the probe runs (no allowance used): only installed and signed-in checks for each agent (for agy with a model it also reads the model list)
  -Agent X    check only this agent (it need not be listed in agents: in delivery.yml)
  -RunCheck   also run setup_command and check_command in a fresh worktree of the working branch

Each line is OK, WARN or FAIL. Exit codes: 0 ready (no FAIL), 1 not ready.
The probe spends a little of each agent's allowance; its worktree is created beside the project and removed after.
'@
  exit 0
}

$script:problems = 0
$script:passed = [System.Collections.Generic.List[string]]::new()
function Write-Line([string]$Status, [string]$Area, [string]$Message, [string]$Fix = '') {
  [Console]::Out.WriteLine(('{0,-4} {1}: {2}' -f $Status, $Area, $Message))
  if ($Fix) { [Console]::Out.WriteLine("       fix: $Fix") }
  if ($Status -eq 'FAIL') { $script:problems++ }
}
function Write-Summary {
  $list = if ($script:passed.Count) { $script:passed -join ', ' } else { 'none' }
  $note = if ($Quick) { ' Probes skipped (--quick).' } else { '' }
  if ($script:problems -eq 0) { [Console]::Out.WriteLine("Ready. Agents that passed: $list.$note"); exit 0 }
  $word = if ($script:problems -eq 1) { 'problem' } else { 'problems' }
  [Console]::Out.WriteLine("Not ready: $($script:problems) $word. Agents that passed: $list.$note"); exit 1
}
function Test-Program([string]$Name) { [bool](Get-Command $Name -ErrorAction SilentlyContinue) }
function Get-FirstWord([string]$Text) { (($Text.Trim()) -split '\s+')[0] }

$root = (git rev-parse --show-toplevel 2>$null)
if ($LASTEXITCODE -ne 0 -or -not $root) { Write-Line FAIL git 'not inside a git repository' 'run it from the project folder'; Write-Summary }
$root = $root.Trim()
$cfg = Join-Path $root 'delivery.yml'
$lines = if (Test-Path $cfg) { @(Get-Content $cfg | ForEach-Object { $_ -replace "`r$", '' }) } else { @() }
# A value is the text before a " # comment"; a value that is only a comment (key:   # later) is empty.
function Get-Clean([string]$Value) { $v = ($Value -replace '\s+#.*$', '').Trim(); if ($v.StartsWith('#')) { '' } else { $v } }
function Get-Setting([string]$Key) {
  $line = $lines | Where-Object { $_ -cmatch "^$([regex]::Escape($Key)):" } | Select-Object -First 1
  if (-not $line) { return '' }
  return Get-Clean ($line -creplace "^$([regex]::Escape($Key)):\s*", '')
}
function Get-Label([string]$Key) {
  $in = $false
  foreach ($l in $lines) {
    if ($l -cmatch '^labels:') { $in = $true; continue }
    if ($in -and $l -match '^[^\s#]') { break }
    if ($in -and $l -cmatch "^\s+${Key}:\s*(.*)$") { return Get-Clean $Matches[1] }
  }
  return ''
}
# Reports each line that has one of these keys in other letter case or with a space before the colon, and answers whether
# there was none. A setting is read as "key:" exactly, so such a line would be passed over without a word. The same in
# every script and its twin. labels/x is the name x under labels:.
function Test-Spelling([string]$Area, [string[]]$Keys) {
  $right = @{}; foreach ($k in $Keys) { $right[$k] = $k }
  $n = 0; $inside = $false; $ok = $true
  foreach ($l in $lines) {
    $n++
    if ($l -match '^[^ \t#]') { $inside = $l -match '^labels[ \t]*:' }
    $text = $l -replace '^[ \t]+', ''; $under = if ($text.Length -lt $l.Length) { 'labels/' } else { '' }
    if (($under -and -not $inside) -or $text -cnotmatch '^([A-Za-z0-9_.-]+)[ \t]*:') { continue }
    $key = $text.Substring(0, $text.IndexOf(':')); $want = $right[$under + $Matches[1]]
    if (-not $want -or "$under$key" -ceq $want) { continue }
    Write-Line FAIL $Area "delivery.yml line ${n}: '${key}:' is not read" "write '$($want.Substring($under.Length)):', in this letter case and with no space before the colon"
    $ok = $false
  }
  return $ok
}

# ---- 1. settings ----
if (-not (Test-Path $cfg)) {
  Write-Line FAIL settings "no delivery.yml at $root" "copy delivery.example.yml from the skill's folder and fill it in"
  Write-Summary
}
# The settings of the other scripts too, the Node programs among them, so that they are put right before one of those
# refuses to run.
$spellingOk = Test-Spelling settings @(
  'project', 'working_branch', 'release_branch', 'release_branch_by', 'check_command', 'setup_command', 'agents',
  'usage_limit', 'preflight_timeout_seconds', 'merge_method', 'checks_timeout_minutes', 'review_record',
  'check_database_prefix', 'check_database_variable', 'check_database_from', 'check_database_drop_command',
  'check_machine_errors', 'merge_working_branch_by', 'labels', 'labels/agent_ready', 'labels/human_only',
  'labels/needs_decision', 'owner_review_paths', 'owner_approved_label', 'deploy_command', 'health_url',
  'defect_form', 'branch_pattern', 'work_modes', 'fleet', 'coordinator_agent', 'team_hub', 'fleet_max_attempts',
  'fleet_max_review_rounds', 'fleet_card_days', 'fleet_job_timeout_minutes', 'fleet_usage_limit',
  'fleet_supervise_every_minutes', 'fleet_check_workflow', 'overlap_ignore')
$missing = @('working_branch', 'release_branch', 'check_command', 'merge_working_branch_by') | Where-Object { -not (Get-Setting $_) }
if ($missing) {
  Write-Line FAIL settings "delivery.yml leaves empty: $($missing -join ' ')" 'fill them in (delivery.example.yml explains each)'
} else {
  $ph = @()
  if ((Get-Setting 'project') -eq 'My Project') { $ph += 'project: My Project' }
  if ($lines -match 'test\.example\.com') { $ph += 'test.example.com' }
  if ($ph) { Write-Line WARN settings "delivery.yml still has example values: $($ph -join ', ')" "replace them with the project's own" }
  elseif ($spellingOk) { Write-Line OK settings 'delivery.yml has the settings the scripts need' }
}
$working = Get-Setting 'working_branch'; if (-not $working) { $working = 'dev' }

# ---- 2. git ----
# No credential prompt: a dialog waiting for a password would stop pre-flight with no message. Put back after, as a
# script run in the user's own pwsh session changes that session's environment.
$saved = $env:GIT_TERMINAL_PROMPT, $env:GCM_INTERACTIVE
$env:GIT_TERMINAL_PROMPT = '0'; $env:GCM_INTERACTIVE = 'never'
try { git -C $root ls-remote --exit-code origin "refs/heads/$working" *> $null }
finally { $env:GIT_TERMINAL_PROMPT, $env:GCM_INTERACTIVE = $saved }
if ($LASTEXITCODE -eq 0) { Write-Line OK git "origin answers and has $working" }
else { Write-Line FAIL git "origin does not answer, or has no branch $working" 'check the remote (git remote -v), the network, and working_branch' }

# ---- 3. GitHub ----
$ghOk = $false
if (-not (Test-Program gh)) {
  Write-Line FAIL github 'gh is not installed' 'install the GitHub CLI (https://cli.github.com), then gh auth login'
} else {
  gh auth status *> $null
  if ($LASTEXITCODE -ne 0) { Write-Line FAIL github 'gh is not signed in' 'gh auth login (for you to run)' }
  else {
    $perm = ''
    $json = gh repo view --json viewerPermission 2>$null
    if ($LASTEXITCODE -eq 0 -and $json) { $perm = (($json -join "`n") | ConvertFrom-Json).viewerPermission }
    if ($perm -in 'WRITE', 'MAINTAIN', 'ADMIN') { Write-Line OK github "signed in, with push access ($perm)"; $ghOk = $true }
    elseif (-not $perm) { Write-Line FAIL github 'gh cannot read this repository' 'check the remote and that your account can see the repository' }
    else { Write-Line FAIL github "no push access to the repository (permission $perm)" "ask the repository's owner for write access" }
  }
}

# ---- 4. labels ----
if ($ghOk) {
  $json = gh label list --limit 200 --json name 2>$null
  if ($LASTEXITCODE -eq 0) {
    $names = @((($json -join "`n") | ConvertFrom-Json) | ForEach-Object { $_.name })
    $gone = @()
    foreach ($key in 'agent_ready', 'human_only', 'needs_decision') {
      $l = Get-Label $key; if (-not $l) { $l = $key -replace '_', '-' }
      if ($names -notcontains $l) { $gone += $l }
    }
    if (-not $gone) { Write-Line OK labels "the board's labels exist" }
    else { Write-Line WARN labels "missing on the repository: $($gone -join ' ')" (($gone | ForEach-Object { "gh label create $_" }) -join '; ') }
  } else { Write-Line WARN labels "could not list the repository's labels" 'gh label list' }
}

# ---- 5. check command ----
$check = Get-Setting 'check_command'
if ($check) {
  $prog = Get-FirstWord $check
  if (Test-Program $prog) { Write-Line OK check "check_command's program $prog is installed" }
  else { Write-Line FAIL check "check_command needs $prog, which is not installed" "install $prog, or correct check_command" }
}

# ---- 6. test server ----
$health = Get-Setting 'health_url'
if ($health) {
  $code = ''
  try { $code = [string](Invoke-WebRequest -Uri $health -TimeoutSec 15 -SkipHttpErrorCheck -UseBasicParsing).StatusCode } catch { $code = '' }
  if ($code -eq '200') { Write-Line OK server 'health_url answers 200' }
  else { Write-Line FAIL server "health_url answers $(if ($code) { $code } else { 'nothing' }) ($health)" 'check the test server before starting stories' }
}
$deploy = Get-Setting 'deploy_command'
if ($deploy) {
  $prog = Get-FirstWord $deploy
  if (Test-Program $prog) { Write-Line OK server "deploy_command's program $prog is installed" }
  else { Write-Line FAIL server "deploy_command needs $prog, which is not installed" "install $prog, or correct deploy_command" }
}

# ---- 7. defect form ----
$form = Get-Setting 'defect_form'
if ($form) {
  if (Test-Path (Join-Path $root $form)) { Write-Line OK defects "defect form $form is in the repository" }
  else { Write-Line WARN defects "defect_form $form is not in the repository" 'copy templates/defect-form.yml there (references/reporting.md)' }
}

# ---- 8. agent monitor ----
$mon = if ($env:AGENT_MONITOR_HOME) { $env:AGENT_MONITOR_HOME } else { Join-Path $HOME '.agent-monitor' }
if (Test-Path (Join-Path $mon 'src/index.js')) { Write-Line OK monitor 'the agent monitor is installed' }
else { Write-Line WARN monitor 'the agent monitor is not installed' 'run install-monitor.sh (or install-monitor.ps1) from the parallel-delivery repository' }

# ---- agents ----
$BuiltinRun = @{
  agy = 'agy --mode auto --model {model} -p'
  claude = 'claude -p --permission-mode auto --model {model}'
  codex = 'codex exec --sandbox workspace-write -m {model}'
  gemini = 'gemini --approval-mode auto_edit -m {model} -p'
  opencode = 'opencode run -m {model}'
}
$SigninFix = @{ agy = 'agy login'; claude = 'claude auth login'; codex = 'codex login'; gemini = 'gemini (sign in when it asks)'; opencode = 'opencode auth login' }
# Runs a program with no input and a time limit, stopping it and everything it started when the time runs out.
# Returns @{ Code; Text; TimedOut }. A .ps1 (as npm installs next to the .cmd) runs in a fresh pwsh, so it can be timed
# and stopped like a program.
function Invoke-Bounded([string[]]$Words, [int]$Seconds, [string]$Dir = '', [switch]$StdoutOnly) {
  $cmd = Get-Command $Words[0] -ErrorAction SilentlyContinue | Select-Object -First 1
  if (-not $cmd) { return @{ Code = 127; Text = "$($Words[0]): not found"; TimedOut = $false } }
  $psi = [System.Diagnostics.ProcessStartInfo]::new()
  if ($cmd.CommandType -eq 'ExternalScript') {
    $psi.FileName = (Get-Process -Id $PID).Path
    foreach ($a in '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', $cmd.Source) { $psi.ArgumentList.Add($a) }
  } else { $psi.FileName = $cmd.Source }
  foreach ($a in ($Words | Select-Object -Skip 1)) { $psi.ArgumentList.Add($a) }
  if ($Dir) { $psi.WorkingDirectory = $Dir }
  $psi.UseShellExecute = $false
  $psi.RedirectStandardInput = $true; $psi.RedirectStandardOutput = $true; $psi.RedirectStandardError = $true
  $psi.StandardOutputEncoding = [Text.Encoding]::UTF8; $psi.StandardErrorEncoding = [Text.Encoding]::UTF8
  $p = [System.Diagnostics.Process]::Start($psi)
  $p.StandardInput.Close()
  $so = $p.StandardOutput.ReadToEndAsync(); $se = $p.StandardError.ReadToEndAsync()
  $timed = -not $p.WaitForExit($Seconds * 1000)
  if ($timed) {
    # Stop the whole tree: the tool and everything it started.
    if ($IsWindows) { taskkill /T /F /PID $p.Id *> $null }
    try { $p.Kill($true) } catch { }
    [void]$p.WaitForExit(5000)
  }
  [void][System.Threading.Tasks.Task]::WaitAll([System.Threading.Tasks.Task[]]@($so, $se), 5000)
  $outText = if ($so.IsCompleted) { $so.Result } else { '' }
  $errText = if ($se.IsCompleted) { $se.Result } else { '' }
  $text = if ($StdoutOnly) { $outText -replace "`r", '' } else { ($outText + "`n" + $errText) -replace "`r", '' }
  $code = if ($timed) { -1 } else { $p.ExitCode }
  return @{ Code = $code; Text = $text; TimedOut = $timed }
}
# 0 signed in, 1 not, 2 the tool cannot say without a run, 3 it did not answer in time.
function Test-SignedIn([string]$Tool) {
  $words = switch ($Tool) {
    'agy' { 'agy', 'login', '--status' }
    'claude' { 'claude', 'auth', 'status' }
    'codex' { 'codex', 'login', 'status' }
    'opencode' { 'opencode', 'providers', 'list' }
    default { return 2 }
  }
  $r = Invoke-Bounded $words $quickS
  if ($r.TimedOut) { return 3 }
  $ok = switch ($Tool) {
    'claude' { $r.Code -eq 0 -and $r.Text -match '"loggedIn":\s*true' }
    'codex' { $r.Code -eq 0 -and $r.Text -notmatch '(?i)not logged in' }
    default { $r.Code -eq 0 }
  }
  if ($ok) { 0 } else { 1 }
}
function Get-Note([string]$Tool) { if ($Tool -eq 'claude') { ' (command line; desktop sessions share its sign-in and models)' } else { '' } }

# ---- the probe ----
$timeoutS = 180; $t = Get-Setting 'preflight_timeout_seconds'; if ($t -match '^\d+$') { $timeoutS = [int]$t }
# Seconds a tool gets to print its version or sign-in status.
$quickS = [Math]::Min(30, $timeoutS)
$repoParent = Split-Path $root -Parent; $repoName = Split-Path $root -Leaf
$Prompt = 'In this folder: run `git status --short` and `node --version` (if `node` is missing, run `git --version`). Create a file named `preflight-probe.txt` containing `OK` and commit it with the message `preflight probe`. Run `git ls-remote origin` and `gh auth status`. Run `git push --dry-run origin HEAD:refs/heads/<branch>`. Then reply with exactly `PREFLIGHT-OK` and nothing else; if any step failed, reply `PREFLIGHT-FAILED` and the step''s error instead.'

# The monitor's redaction rules (monitor/src/util.js SECRET_RULES).
$SecretName = 'password|passwd|pwd|secret|token|api[_-]?key|apikey|access[_-]?key|private[_-]?key|client[_-]?secret|auth'
$FlagName = $SecretName -replace '\|auth$', '|auth[_-]?token'
$Done = '(?!\[redacted|(?:Basic|Bearer|Token|Digest|Negotiate)\s+\[redacted)'
$Redactions = @(
  @('(?m)-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|\z)', '[redacted-private-key]'),
  @('\bsk-(?:ant|proj|svcacct|admin|or-v1)-(?=[A-Za-z0-9_-]*[0-9])[A-Za-z0-9_-]{20,}', '[redacted-key]'),
  @('\bsk-(?:live-|test-)?[A-Za-z0-9_]{20,}', '[redacted-key]'),
  @('\b[spr]k_(?:live|test)_[A-Za-z0-9]{16,}', '[redacted-key]'),
  @('\bgh[pousr]_[A-Za-z0-9]{20,}', '[redacted-token]'),
  @('\bgithub_pat_[A-Za-z0-9_]{20,}', '[redacted-token]'),
  @('\bglpat-[A-Za-z0-9_-]{20,}', '[redacted-token]'),
  @('\bnpm_[A-Za-z0-9]{36}\b', '[redacted-token]'),
  @('\bhf_[A-Za-z0-9]{30,}', '[redacted-token]'),
  @('\bAIza[0-9A-Za-z_-]{35}', '[redacted-key]'),
  @('\b(?:AKIA|ASIA)[0-9A-Z]{16}\b', '[redacted-key]'),
  @('\bxox[abeprs]-[A-Za-z0-9-]{10,}', '[redacted-token]'),
  @('\bhttps://hooks\.slack\.com/(?:services|workflows|triggers)/[A-Za-z0-9/_-]+', '[redacted-webhook]'),
  @('\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}', '[redacted-jwt]'),
  @('(?i)(\bAuthorization["'']?\s*[:=]\s*["'']?(?:(?:Basic|Bearer|Token|Digest|Negotiate)\s+)?)(?!\[redacted)[^\s"'',;]+', '$1[redacted]'),
  @('(?i)(\bBearer\s+)(?!\[redacted)[A-Za-z0-9._~+/=-]{16,}', '$1[redacted]'),
  @('(?i)\b([a-z][a-z0-9+.-]*://)[^\s:@/]+:[^\s@]+@', '$1[redacted]@'),
  @('(\s(?:-u|--user)[\s=]*["'']?)(?!\[redacted)[^\s"'':]+:[^\s"'']+', '$1[redacted]'),
  @('(\bmysql(?:dump|admin)?\b[^\n|;&]*?\s-p)(?!\[redacted)[^\s-]\S*', '$1[redacted]'),
  @("(?i)(\s--?(?:with-)?(?:$FlagName)[A-Za-z0-9_-]*(?:\s+|=)[""']?)(?!\[redacted)[^\s""']+", '$1[redacted]'),
  @("(?i)((?:$SecretName)[A-Za-z0-9_]*[""']?\s*[:=]\s*[""']?)$Done[^\s""',;)}\]]{4,}", '$1[redacted]')
)
function Get-Redacted([string]$Text) { foreach ($r in $Redactions) { $Text = [regex]::Replace($Text, $r[0], $r[1]) }; $Text }
# The last 10 lines of a probe's output, without terminal colour codes, redacted, as report lines.
function Write-ProbeOutput([string]$Text) {
  $keep = @((Get-Redacted ($Text -replace '\x1b\[[0-9;]*[A-Za-z]', '')) -split "`n" | ForEach-Object { $_.TrimEnd("`r") } | Where-Object { $_.Trim() } | Select-Object -Last 10)
  foreach ($l in $keep) { [Console]::Out.WriteLine("       | $l") }
}

# The command words for one agent: the template's words with {model} filled in; with no value the word is dropped,
# and when the word was just {model} or {effort}, the option before it too. The probe never sets an effort.
function Get-CommandWords([string]$Template, [string]$Model) {
  $words = [System.Collections.Generic.List[string]]::new()
  foreach ($w in ($Template.Trim() -split '\s+')) {
    if ($w -match '\{model\}|\{effort\}') {
      if ($Model -and $w -notmatch '\{effort\}') { $words.Add($w.Replace('{model}', $Model)); continue }
      if (($w -in @('{model}', '{effort}')) -and $words.Count -gt 0 -and $words[$words.Count - 1].StartsWith('-')) {
        $words.RemoveAt($words.Count - 1)
      }
      continue
    }
    $words.Add($w)
  }
  , $words.ToArray()
}

# Whether git lists this exact folder as a worktree of this repository on the given pre-flight branch.
function Test-ProbeWorktree([string]$Dir, [string]$Branch) {
  $want = ($Dir -replace '\\', '/').ToLowerInvariant()
  $path = ''
  foreach ($l in @(git -C $root worktree list --porcelain 2>$null)) {
    $l = "$l".TrimEnd("`r")
    if ($l.StartsWith('worktree ')) { $path = ($l.Substring(9) -replace '\\', '/').ToLowerInvariant() }
    elseif ($l -eq "branch refs/heads/$Branch" -and $path -eq $want) { return $true }
  }
  return $false
}

# Remove a probe worktree and its branch. Anything else at that path (a folder, another repository, a worktree on
# another branch) is left alone ($false): only a worktree git lists on preflight/<slug> is ever removed.
function Remove-Probe([string]$Dir, [string]$Branch) {
  if (Test-Path -LiteralPath $Dir) {
    if (-not (Test-ProbeWorktree $Dir $Branch)) { return $false }
    for ($i = 0; $i -lt 3 -and (Test-Path -LiteralPath $Dir); $i++) {
      git -C $root worktree remove --force $Dir *> $null
      if (Test-Path -LiteralPath $Dir) { Start-Sleep -Seconds 1 }
    }
    # Still there (a file held open): git has confirmed it is our probe worktree, so delete the folder.
    if (Test-Path -LiteralPath $Dir) { Remove-Item -LiteralPath $Dir -Recurse -Force -ErrorAction SilentlyContinue }
  }
  git -C $root worktree prune *> $null
  git -C $root show-ref --verify --quiet "refs/heads/$Branch"
  if ($LASTEXITCODE -eq 0) { git -C $root branch -q -D $Branch *> $null }
  return (-not (Test-Path -LiteralPath $Dir))
}

# Run the probe for one agent. Returns Ok, and when it fails Message, Fix and Output.
function Invoke-Probe([string]$Item, [string]$Tool, [string[]]$Words) {
  $r = @{ Ok = $false; Message = ''; Fix = ''; Output = '' }
  $slug = $Item -replace '[^A-Za-z0-9._-]', '-'
  $dir = Join-Path $repoParent "$repoName-preflight-$slug"; $branch = "preflight/$slug"
  if (-not (Remove-Probe $dir $branch)) {
    $r.Message = "a folder that is not a probe worktree is in the way: $dir"; $r.Fix = 'move or remove it, then run pre-flight again'
    return $r
  }
  $out = git -C $root worktree add -q -b $branch $dir "origin/$working" 2>&1
  if ($LASTEXITCODE -ne 0) {
    $r.Message = 'could not create the probe worktree'; $r.Fix = "check that origin/$working exists (git fetch origin)"
    $r.Output = ($out | ForEach-Object { "$_" }) -join "`n"; return $r
  }
  $run = Invoke-Bounded (@($Words) + $Prompt.Replace('<branch>', $branch)) $timeoutS $dir
  $text = $run.Text; $timed = $run.TimedOut; $code = $run.Code
  $got = ((git -C $dir show HEAD:preflight-probe.txt 2>$null) -join '').Trim()
  $count = "$(git -C $dir rev-list --count "origin/$working..HEAD" 2>$null)".Trim()
  $okLine = @($text -split "`n" | Where-Object { $_.Trim() -eq 'PREFLIGHT-OK' })
  $done = $code -eq 0 -and $okLine.Count -gt 0 -and $got -eq 'OK' -and $count -match '^\d+$' -and [int]$count -ge 1
  [void](Remove-Probe $dir $branch)
  if ($done) { $r.Ok = $true; return $r }
  $r.Output = $text
  # Causes are read from the output without git's ref lines (a hash, then a ref name), whose hex digits and branch
  # names would otherwise read as a 401, a 429 or "credit".
  $scan = @($text -split "`n" | Where-Object { $_ -notmatch '^\s*[0-9a-fA-F]{40}\s' }) -join "`n"
  if ($timed) {
    $r.Message = "no answer within $timeoutS s"
    $r.Fix = "rerun with -Agent $Item and check the tool interactively; raise preflight_timeout_seconds if it is only slow"
  } elseif ($scan -match 'not logged in(?!to)|login required|not authenticated|authentication required|please (log|sign) in|unauthorized|\b401\b') {
    # Not a bare "log in", nor gh's "not logged into any GitHub hosts": gh's sign-in inside the probe is not the agent
    # tool's.
    $f = $SigninFix[$Tool]; if (-not $f) { $f = "sign in to $Tool" }
    $r.Message = 'not signed in'; $r.Fix = "$f (for you to run)"
  } elseif ($scan -match 'credit|quota|usage limit|rate limit|\b429\b') {
    $r.Message = 'out of allowance'; $r.Fix = 'wait for the reset or give its jobs to an agent that passed'
  } elseif ($scan -match 'model.*(not found|not supported|does not exist|unknown|invalid)') {
    $r.Message = 'model refused'; $r.Fix = 'update the tool (with your yes) or choose another model'
  } elseif ($scan -match 'requires approval|needs approval|approval required|was not approved') {
    $r.Message = "the tool's permission mode stops it running commands"
    $r.Fix = "set agent_command_$Tool in delivery.yml with a permission mode that runs commands unattended (your choice; never a bypass option)"
  } elseif ($scan -match 'index\.lock') {
    $r.Message = "the tool's sandbox cannot write the repository's .git folder, which worktrees share"
    $r.Fix = "let the tool's sandbox write $root/.git (your choice)"
    if ($Tool -eq 'codex') { $r.Fix += ": add --add-dir $root/.git to agent_command_codex" }
  } elseif ($scan -match 'could not resolve host|network is unreachable|connection refused|unable to access|could not connect|failed to connect|through proxy') {
    $r.Message = "the tool's sandbox blocks the network"
    $r.Fix = "allow network in the tool's own sandbox setting (your choice), then set agent_command_$Tool in delivery.yml"
    if ($Tool -eq 'codex') { $r.Fix += ' (for codex: -c sandbox_workspace_write.network_access=true)' }
  } elseif ($scan -match 'access is denied|createprocess|operation not permitted|permission denied|blocked by (the )?sandbox') {
    $r.Message = "the tool's sandbox blocks running commands"
    $r.Fix = "use the tool's documented sandbox setting for this machine (your choice; never a bypass option), then set agent_command_$Tool"
  } elseif ($code -eq 0) {
    $r.Message = 'the probe did not finish its steps'
  } else {
    $r.Message = 'the probe failed'
  }
  return $r
}

# Usage is advisory, independent of whether the agents can run the probe.
try {
  $usageLines = & (Join-Path $PSScriptRoot 'usage.ps1') -Agent $Agent -Preflight 2>$null
  if ($LASTEXITCODE -ne 0) { throw 'Usage reader failed' }
  foreach ($usageLine in $usageLines) {
    if ($usageLine.StartsWith('warning ')) {
      Write-Line WARN usage $usageLine.Substring(8) 'see references/preflight.md for Claude usage setup'
    } elseif ($usageLine -cmatch '^\S+ ok(?:  |$)') { Write-Line OK usage $usageLine }
    else { Write-Line WARN usage $usageLine }
  }
} catch { Write-Line WARN usage 'could not read local agent usage' }

$agents = if ($Agent) { $Agent } else { Get-Setting 'agents' }
if (-not $agents) {
  Write-Line FAIL agents 'no agents listed in delivery.yml' 'add a line agents: claude, codex (the agent tools taking part, optionally tool:model)'
}
foreach ($raw in ($agents -split ',')) {
  $item = $raw.Trim(); if (-not $item) { continue }
  $i = $item.IndexOf(':')
  if ($i -ge 0) { $tool = $item.Substring(0, $i); $model = $item.Substring($i + 1) } else { $tool = $item; $model = '' }
  $area = "agent $item"; $note = Get-Note $tool
  if (-not (Test-Spelling $area "agent_command_$tool")) { continue }
  $template = Get-Setting "agent_command_$tool"; if (-not $template) { $template = $BuiltinRun[$tool] }
  if (-not $template) { Write-Line FAIL $area 'unknown tool' "add agent_command_${tool}: <how to run it unattended> to delivery.yml"; continue }
  $exe = Get-FirstWord $template
  $version = $null
  if (Test-Program $exe) {
    $v = Invoke-Bounded @($exe, '--version') $quickS
    if ($v.TimedOut) { Write-Line FAIL $area "$exe --version gave no answer within $quickS s$note" "run $exe --version yourself and see what it waits for"; continue }
    if ($v.Code -eq 0) { $version = @($v.Text -split "`n" | Where-Object { $_.Trim() })[0] }
  }
  if (-not $version) { Write-Line FAIL $area "not installed ($exe not found)$note" "install $tool, then run pre-flight again"; continue }
  $version = "$version".Trim()
  $s = Test-SignedIn $tool
  if ($s -eq 3) { Write-Line FAIL $area "its sign-in status gave no answer within $quickS s$note" "run the tool yourself and see what it waits for"; continue }
  if ($s -eq 1) { Write-Line FAIL $area "not signed in$note" "$($SigninFix[$tool]) (for you to run)"; continue }
  $signed = if ($s -eq 2) { 'sign-in is checked by the probe' } else { 'signed in' }
  if ($tool -eq 'agy' -and $model) {
    $m = Invoke-Bounded @('agy', 'models') $quickS -StdoutOnly
    if (-not $m.TimedOut -and $m.Code -eq 0) {
      $modelList = @($m.Text -split "`n" | ForEach-Object { ($_.Trim() -split '\s+')[0] } | Where-Object { $_ })
      if ($modelList.Count -gt 0 -and $modelList -cnotcontains $model) {
        Write-Line FAIL $area "model refused$note" 'choose a model listed by agy models'; continue
      }
    }
  }
  if ($Quick) { Write-Line OK $area "installed ($version), $signed; probe skipped$note"; $script:passed.Add($item); continue }
  $r = Invoke-Probe $item $tool (Get-CommandWords $template $model)
  if ($r.Ok) { Write-Line OK $area "installed ($version), signed in, probe passed$note"; $script:passed.Add($item) }
  else {
    Write-Line FAIL $area "$($r.Message)$note" $r.Fix
    if ($r.Output) { Write-ProbeOutput $r.Output }
  }
}

# ---- 9. the check in a fresh worktree (-RunCheck) ----
# Runs a setting's command in the folder through a fresh pwsh; returns its exit code and output.
function Invoke-InFolder([string]$Dir, [string]$Command) {
  Push-Location -LiteralPath $Dir
  try { $o = & (Get-Process -Id $PID).Path -NoProfile -NonInteractive -Command $Command 2>&1; $c = $LASTEXITCODE }
  finally { Pop-Location }
  @{ Code = $c; Output = (($o | ForEach-Object { "$_" }) -join "`n") }
}
if ($RunCheck -and $check) {
  $setup = Get-Setting 'setup_command'
  $dir = Join-Path $repoParent "$repoName-preflight-check"; $branch = 'preflight/check'
  if (-not (Remove-Probe $dir $branch)) {
    Write-Line FAIL check "a folder that is not a check worktree is in the way: $dir" 'move or remove it, then run pre-flight again'
  } else {
    $out = git -C $root worktree add -q -b $branch $dir "origin/$working" 2>&1
    if ($LASTEXITCODE -ne 0) {
      Write-Line FAIL check 'could not create the check worktree' "check that origin/$working exists (git fetch origin)"
      Write-ProbeOutput (($out | ForEach-Object { "$_" }) -join "`n")
    } else {
      $s = if ($setup) { Invoke-InFolder $dir $setup } else { @{ Code = 0 } }
      if ($s.Code -ne 0) {
        Write-Line FAIL check "setup_command failed in a fresh worktree of origin/$working" 'correct setup_command in delivery.yml'
        Write-ProbeOutput $s.Output
      } else {
        $c = Invoke-InFolder $dir $check
        if ($c.Code -eq 0) { Write-Line OK check "check_command passed in a fresh worktree of origin/$working" }
        else {
          $fix = "fix the check on $working"
          if (-not $setup) { $fix = "if the check needs dependencies installed first, set setup_command in delivery.yml (for example npm ci); else $fix" }
          Write-Line FAIL check "check_command failed in a fresh worktree of origin/$working" $fix
          Write-ProbeOutput $c.Output
        }
      }
      [void](Remove-Probe $dir $branch)
    }
  }
}

Write-Summary
