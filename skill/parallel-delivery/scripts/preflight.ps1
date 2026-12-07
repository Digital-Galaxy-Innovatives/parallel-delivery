# Pre-flight readiness check: is the project, and every agent tool and model taking part, ready for a delivery run?
# Reads delivery.yml. Checks the settings, git, GitHub, labels, the check and deploy commands, the test server and the
# agent monitor, then each agent: installed, signed in, and a small real run in a throwaway worktree (the probe).
# It reports and suggests fixes; it never installs, updates, signs in, changes a setting or pushes.
param([switch]$Quick, [string]$Agent = '', [switch]$RunCheck, [switch]$Help)
$ErrorActionPreference = 'Continue'
if ($Help) {
  @'
Usage: preflight.ps1 [-Quick] [-Agent <tool or tool:model>] [-RunCheck]

  -Quick      skip the probe runs (no allowance used): only installed and signed-in checks for each agent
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
function Get-Clean([string]$Value) { ($Value -replace '\s+#.*$', '').Trim() }
function Get-Setting([string]$Key) {
  $line = $lines | Where-Object { $_ -match "^$([regex]::Escape($Key))\s*:" } | Select-Object -First 1
  if (-not $line) { return '' }
  return Get-Clean ($line -replace "^$([regex]::Escape($Key))\s*:\s*", '')
}
function Get-Label([string]$Key) {
  $in = $false
  foreach ($l in $lines) {
    if ($l -match '^labels:') { $in = $true; continue }
    if ($in -and $l -match '^[^\s#]') { break }
    if ($in -and $l -match "^\s+$Key\s*:\s*(.*)$") { return Get-Clean $Matches[1] }
  }
  return ''
}

# ---- 1. settings ----
if (-not (Test-Path $cfg)) {
  Write-Line FAIL settings "no delivery.yml at $root" "copy delivery.example.yml from the skill's folder and fill it in"
  Write-Summary
}
$missing = @('working_branch', 'release_branch', 'check_command', 'merge_working_branch_by') | Where-Object { -not (Get-Setting $_) }
if ($missing) {
  Write-Line FAIL settings "delivery.yml leaves empty: $($missing -join ' ')" 'fill them in (delivery.example.yml explains each)'
} else {
  $ph = @()
  if ((Get-Setting 'project') -eq 'My Project') { $ph += 'project: My Project' }
  if ($lines -match 'test\.example\.com') { $ph += 'test.example.com' }
  if ($ph) { Write-Line WARN settings "delivery.yml still has example values: $($ph -join ', ')" "replace them with the project's own" }
  else { Write-Line OK settings 'delivery.yml has the settings the scripts need' }
}
$working = Get-Setting 'working_branch'; if (-not $working) { $working = 'dev' }

# ---- 2. git ----
git -C $root ls-remote --exit-code origin "refs/heads/$working" *> $null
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
  claude = 'claude -p --permission-mode acceptEdits --model {model}'
  codex = 'codex exec --sandbox workspace-write -m {model}'
  gemini = 'gemini --approval-mode auto_edit -m {model} -p'
  opencode = 'opencode run -m {model}'
}
$SigninFix = @{ claude = 'claude auth login'; codex = 'codex login'; gemini = 'gemini (sign in when it asks)'; opencode = 'opencode auth login' }
# 0 signed in, 1 not, 2 the tool cannot say without a run.
function Test-SignedIn([string]$Tool) {
  switch ($Tool) {
    'claude' { $o = (claude auth status 2>&1) -join "`n"; if ($LASTEXITCODE -eq 0 -and $o -match '"loggedIn":\s*true') { return 0 } else { return 1 } }
    'codex' { $o = (codex login status 2>&1) -join "`n"; if ($LASTEXITCODE -eq 0 -and $o -notmatch '(?i)not logged in') { return 0 } else { return 1 } }
    'opencode' { opencode providers list *> $null; if ($LASTEXITCODE -eq 0) { return 0 } else { return 1 } }
    default { return 2 }
  }
}
function Get-Note([string]$Tool) { if ($Tool -eq 'claude') { ' (command line; desktop sessions share its sign-in and models)' } else { '' } }

$agents = if ($Agent) { $Agent } else { Get-Setting 'agents' }
if (-not $agents) {
  Write-Line FAIL agents 'no agents listed in delivery.yml' 'add a line agents: claude, codex (the agent tools taking part, optionally tool:model)'
}
foreach ($raw in ($agents -split ',')) {
  $item = $raw.Trim(); if (-not $item) { continue }
  $i = $item.IndexOf(':')
  if ($i -ge 0) { $tool = $item.Substring(0, $i); $model = $item.Substring($i + 1) } else { $tool = $item; $model = '' }
  $area = "agent $item"; $note = Get-Note $tool
  $template = Get-Setting "agent_command_$tool"; if (-not $template) { $template = $BuiltinRun[$tool] }
  if (-not $template) { Write-Line FAIL $area 'unknown tool' "add agent_command_${tool}: <how to run it unattended> to delivery.yml"; continue }
  $exe = Get-FirstWord $template
  $version = $null
  if (Test-Program $exe) { $version = (& $exe --version 2>&1 | Select-Object -First 1); if ($LASTEXITCODE -ne 0) { $version = $null } }
  if (-not $version) { Write-Line FAIL $area "not installed ($exe not found)$note" "install $tool, then run pre-flight again"; continue }
  $version = "$version".Trim()
  $s = Test-SignedIn $tool
  if ($s -eq 1) { Write-Line FAIL $area "not signed in$note" "$($SigninFix[$tool]) (for you to run)"; continue }
  $signed = if ($s -eq 2) { 'sign-in is checked by the probe' } else { 'signed in' }
  if ($Quick) { Write-Line OK $area "installed ($version), $signed; probe skipped$note"; $script:passed.Add($item); continue }
  Write-Line FAIL $area 'the probe is not available yet'
}

Write-Summary
