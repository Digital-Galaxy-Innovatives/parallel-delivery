# Install or update the parallel-delivery skill in a project.
#   .\install.ps1 [-Target <path to the project>] [-PublicRepositoryIsSafe]   (default: the current folder)
# Copies the skills parallel-delivery and log-defect to .agents/skills/ (Codex and tools that read the shared skills
# folder) and .claude/skills/ (Claude Code), adds a section to AGENTS.md, and creates delivery.yml if it is missing.
# When delivery.yml has fleet: on, installs fleet workflows into .github/workflows/ (needs Node 22 or later).
# Running it again updates the skill; delivery.yml and the rest of AGENTS.md are never overwritten.
[CmdletBinding()]
param([string]$Target = '.', [switch]$PublicRepositoryIsSafe, [switch]$Help)
$ErrorActionPreference = 'Stop'
if ($Help) { Get-Content $PSCommandPath | Select-Object -Skip 1 -First 5 | ForEach-Object { $_ -replace '^# ?', '' }; exit 0 }

$here = $PSScriptRoot
if (-not (Test-Path -PathType Container $Target)) {
  [Console]::Error.WriteLine("No folder at '$Target'. Give the folder of your project (a git repository), for example: .\install.ps1 -Target C:\Users\you\Git\my-project")
  exit 1
}
$target = (Resolve-Path $Target).Path
$src = Join-Path $here 'skill/parallel-delivery'
$version = (Get-Content (Join-Path $here 'VERSION') -Raw).Trim()
foreach ($name in 'parallel-delivery', 'log-defect') {
  if (-not (Test-Path (Join-Path $here "skill/$name/SKILL.md"))) { throw "The skill is missing from $(Join-Path $here "skill/$name")." }
}
# Runs git without Windows PowerShell 5.1 turning its stderr into a terminating error; returns stdout and the exit code.
function Invoke-Git {
  $ErrorActionPreference = 'Continue'
  $out = & git @args 2>$null
  [pscustomobject]@{ Out = ($out -join "`n").Trim(); Code = $LASTEXITCODE }
}
$top = Invoke-Git -C $target rev-parse --show-toplevel
if ($top.Code -ne 0) { [Console]::Error.WriteLine("$target is not a git repository."); exit 1 }
# The skill's scripts read delivery.yml from the top of the repository, so that is where it goes.
if ((Invoke-Git -C $target rev-parse --show-prefix).Out) {
  [Console]::Error.WriteLine("$target is inside a git repository, not at its top. Give the top folder: $($top.Out)")
  exit 1
}

# Reads a text file as UTF-8 (Windows PowerShell 5.1 would read a file without a BOM in the ANSI code page) and
# writes it back the same way, keeping a BOM if it had one.
$utf8 = New-Object System.Text.UTF8Encoding($false)
function Read-Utf8([string]$path) {
  if (-not (Test-Path $path)) { return '' }
  [System.IO.File]::ReadAllText($path, $utf8).TrimStart([char]0xFEFF)
}
function Write-Utf8([string]$path, [string]$text) {
  $bom = $false
  if (Test-Path $path) {
    $head = [System.IO.File]::ReadAllBytes($path)
    $bom = $head.Length -ge 3 -and $head[0] -eq 0xEF -and $head[1] -eq 0xBB -and $head[2] -eq 0xBF
  }
  [System.IO.File]::WriteAllText($path, $text, (New-Object System.Text.UTF8Encoding($bom)))
}

# Check fleet: spelling without Node, in the same words as scripts/fleet/settings.cjs.
function Test-FleetSpelling([string]$path) {
  if (-not (Test-Path -PathType Leaf $path)) { return $true }
  $n = 0; $ok = $true
  foreach ($line in ((Read-Utf8 $path) -split "\r\n?|\n")) {
    $n++
    if ($line -cnotmatch '^([A-Za-z0-9_.-]+[ \t]*):') { continue }
    $key = $Matches[1]
    if ($key.TrimEnd().ToLowerInvariant() -ceq 'fleet' -and $key -cne 'fleet') {
      [Console]::Error.WriteLine("delivery.yml line ${n}: '${key}:' is not read. Write 'fleet:', in this letter case and with no space before the colon.")
      $ok = $false
    }
  }
  return $ok
}

# Read fleet: without Node, the same way scripts/fleet/settings.cjs reads it.
function Get-FleetSetting([string]$path) {
  if (-not (Test-Path -PathType Leaf $path)) { return '' }
  foreach ($line in ((Read-Utf8 $path) -split "\r?\n")) {
    if ($line.StartsWith('fleet:')) {
      $v = $line.Substring(6).TrimStart()
      $v = $v -replace '^#.*$', '' -replace '\s+#.*$', ''
      return $v.TrimEnd()
    }
  }
  return ''
}
$settings = Join-Path $target 'delivery.yml'
if (-not (Test-FleetSpelling $settings)) { exit 1 }
$wroteWorkflows = $false
if ((Get-FleetSetting $settings) -ceq 'on') {
  $nodeCmd = Get-Command node -ErrorAction SilentlyContinue
  if (-not $nodeCmd) {
    [Console]::Error.WriteLine('fleet is on in delivery.yml, which needs Node 22 or later, and node was not found.')
    exit 1
  }
  $ErrorActionPreference = 'Continue'
  $nodeVersion = (& $nodeCmd.Source -p 'process.versions.node' 2>$null | Out-String).Trim()
  $nodeExit = $LASTEXITCODE
  $ErrorActionPreference = 'Stop'
  $nodeMajor = 0
  if ($nodeExit -eq 0 -and $nodeVersion -match '^(\d+)\.') { $nodeMajor = [int]$Matches[1] }
  if ($nodeMajor -lt 22) {
    $shown = if ($nodeVersion) { $nodeVersion } else { 'unknown' }
    [Console]::Error.WriteLine("fleet is on in delivery.yml, which needs Node 22 or later (found Node $shown).")
    exit 1
  }
  # Run before anything else is written, so a refusal leaves the project untouched.
  $wfArgs = @((Join-Path $src 'scripts/fleet-workflows.cjs'), $target)
  if ($PublicRepositoryIsSafe) { $wfArgs += '--public-repository-is-safe' }
  $ErrorActionPreference = 'Continue'
  $wfLines = & $nodeCmd.Source @wfArgs
  $wfExit = $LASTEXITCODE
  $ErrorActionPreference = 'Stop'
  foreach ($line in @($wfLines)) { if ($null -ne $line) { $line } }
  if ($wfExit -ne 0) { exit $wfExit }
  foreach ($line in @($wfLines)) {
    if ($line -match '^(Installed|Updated) ') { $wroteWorkflows = $true; break }
  }
} else {
  $tplDir = Join-Path $src 'templates/workflows'
  $oldWorkflows = @()
  if (Test-Path -PathType Container $tplDir) {
    foreach ($tpl in (Get-ChildItem -Path $tplDir -Filter '*.yml' | Sort-Object Name)) {
      if (Test-Path (Join-Path $target ".github/workflows/$($tpl.Name)")) {
        $oldWorkflows += $tpl.Name
      }
    }
  }
  if ($oldWorkflows.Count -gt 0) {
    [Console]::Error.WriteLine("WARNING: fleet is not on in delivery.yml, but these fleet workflow(s) are still in .github/workflows and remain active: $($oldWorkflows -join ', '). To stop them, disable them in GitHub Actions or delete them from .github/workflows and push to the default branch.")
  }
}

foreach ($name in 'parallel-delivery', 'log-defect') {
  foreach ($root in '.agents/skills', '.claude/skills') {
    $dest = Join-Path $target "$root/$name"
    # Copy beside the old one first, so a failed copy leaves the installed skill as it was.
    New-Item -ItemType Directory -Force (Split-Path $dest) | Out-Null
    if (Test-Path "$dest.new") { Remove-Item -Recurse -Force "$dest.new" }
    Copy-Item -Recurse (Join-Path $here "skill/$name") "$dest.new"
    if (Test-Path $dest) { Remove-Item -Recurse -Force $dest }
    Move-Item "$dest.new" $dest
    Set-Content -NoNewline -Path (Join-Path $dest 'VERSION') -Value "$version`n"
    "Installed $dest ($version)"
  }
}

if (Test-Path $settings) { 'Kept delivery.yml' } else {
  Copy-Item (Join-Path $src 'delivery.example.yml') $settings
  'Created delivery.yml: fill it in before the first use'
}

$section = @"
<!-- parallel-delivery:start -->
## Parallel delivery

This project runs its work with the parallel-delivery skill ($version): stories as GitHub issues, built in parallel on
their own branches, reviewed, merged only when their checks pass, deployed to the test server, and reported plainly.
Read ``.agents/skills/parallel-delivery/SKILL.md`` before planning work, starting or splitting stories, reviewing or
merging a pull request, redeploying the test server, or answering what is done and what is left. The project's
settings for it are in ``delivery.yml``. A tester's request to log a problem found while testing follows
``.agents/skills/log-defect/SKILL.md``: the problem becomes an issue, never a fix. The rules in this file come first.
<!-- parallel-delivery:end -->
"@ -replace "`r`n", "`n"

$agents = Join-Path $target 'AGENTS.md'
$text = Read-Utf8 $agents
$eol = if ($text -match "`r`n") { "`r`n" } else { "`n" }
$block = $section -replace "`n", $eol
$pattern = '(?s)<!-- parallel-delivery:start -->.*?<!-- parallel-delivery:end -->'
$starts = [regex]::Matches($text, '<!-- parallel-delivery:start -->').Count
$ends = [regex]::Matches($text, '<!-- parallel-delivery:end -->').Count
# Replace only a whole, single section: with a marker missing or doubled, replacing could delete the user's text.
if (($starts -gt 0 -or $ends -gt 0) -and -not ($starts -eq 1 -and $ends -eq 1 -and $text -match $pattern)) {
  [Console]::Error.WriteLine("AGENTS.md has $starts '<!-- parallel-delivery:start -->' and $ends '<!-- parallel-delivery:end -->' lines; it needs exactly one of each, start first. Fix them by hand (or remove both and the text between), then run this again.")
  exit 1
}
if ($text -match $pattern) {
  $text = [regex]::Replace($text, $pattern, [System.Text.RegularExpressions.MatchEvaluator] { param($m) $block })
  'Updated the section in AGENTS.md'
} else {
  if ($text.Length -gt 0) { $text = $text.TrimEnd("`r", "`n") + $eol + $eol }
  $text += $block + $eol
  'Added a section to AGENTS.md'
}
Write-Utf8 $agents $text

$attributes = Join-Path $target '.gitattributes'
$rule = '*.sh text eol=lf'
$attrText = Read-Utf8 $attributes
if (-not (($attrText -split "\r?\n") -contains $rule)) {
  $attrEol = if ($attrText -match "`r`n") { "`r`n" } else { "`n" }
  # A last line without its newline would otherwise get the rule glued onto it.
  if ($attrText.Length -gt 0 -and -not $attrText.EndsWith("`n")) { $attrText += $attrEol }
  Write-Utf8 $attributes ($attrText + $rule + $attrEol)
  "Added '$rule' to .gitattributes (shell scripts keep LF line endings on Windows)"
}
if ((Invoke-Git -C $target check-ignore -q .claude/skills/parallel-delivery/SKILL.md).Code -eq 0) {
  "WARNING: .gitignore ignores .claude/skills, so Claude Code's copy will not be committed. Ignore '.claude/*' instead of '.claude/' and add the line '!.claude/skills/'."
}
if ($wroteWorkflows) {
  'Done. Commit .agents/skills, .claude/skills, .github/workflows, AGENTS.md, delivery.yml and .gitattributes.'
} else {
  'Done. Commit .agents/skills, .claude/skills, AGENTS.md, delivery.yml and .gitattributes.'
}
