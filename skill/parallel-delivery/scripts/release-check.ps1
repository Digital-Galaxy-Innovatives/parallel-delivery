# Before releasing working_branch into release_branch, list every pull request (or direct push) since the last
# release whose changed files match owner_review_paths in delivery.yml, and whether it carries owner_approved_label.
# Reads delivery.yml. Reads only: never merges, labels or comments. Needs git, gh and PowerShell 7.
#Requires -Version 7
param([switch]$Help)
$ErrorActionPreference = 'Stop'
if ($Help) {
  @'
Usage: release-check.ps1

Lists pull requests (and direct pushes) on working_branch since release_branch whose changed files match
owner_review_paths in delivery.yml, and shows whether each carries owner_approved_label (default owner-approved).
Reads only: never merges, labels or comments.

Exit codes: 0 nothing waits for owner approval (or no owner_review_paths configured),
            1 changes wait for owner approval, or an error happened.
'@
  exit 0
}
function Stop-With([string]$Message, [int]$Code = 1) { [Console]::Error.WriteLine($Message); exit $Code }
if ($args.Count -gt 0) {
  [Console]::Error.WriteLine("Unknown option: $($args[0])")
  exit 1
}
function Invoke-Gh {
  $out = & gh @args 2>$null
  if ($LASTEXITCODE -ne 0) { Stop-With "gh $($args -join ' ') failed (exit $LASTEXITCODE)." }
  return $out
}

$root = (git rev-parse --show-toplevel 2>$null)
if ($LASTEXITCODE -ne 0 -or -not $root) { Stop-With 'Not inside a git repository.' }
$root = $root.Trim()
$cfg = Join-Path $root 'delivery.yml'
if (-not (Test-Path $cfg)) { Stop-With "No delivery.yml at ${root}: fill it in first (delivery.example.yml)." }
$cfgLines = @(Get-Content $cfg | ForEach-Object { $_ -replace "`r$", '' })
function Get-Setting([string]$Key) {
  $line = $cfgLines | Where-Object { $_ -match "^$Key\s*:" } | Select-Object -First 1
  if (-not $line) { return '' }
  # A value that is only a comment (key:   # note) is empty.
  return ((($line -replace "^$Key\s*:\s*", '') -replace '^#.*$', '') -replace '\s+#.*$', '').Trim()
}

$working = Get-Setting 'working_branch'; if (-not $working) { $working = 'dev' }
$release = Get-Setting 'release_branch'; if (-not $release) { $release = 'main' }
$label = Get-Setting 'owner_approved_label'; if (-not $label) { $label = 'owner-approved' }

$ownerPaths = [System.Collections.Generic.List[string]]::new()
$inPaths = $false
foreach ($line in $cfgLines) {
  if (-not $inPaths) {
    if ($line -match '^owner_review_paths:(.*)$') {
      $inPaths = $true
      $rest = ((($Matches[1] -replace '^#.*$', '') -replace '\s+#.*$', '')).Trim()
      if ($rest -and $rest -ne '[]') {
        $rest = $rest.TrimStart('[').TrimEnd(']')
        foreach ($rawItem in ($rest -split ',')) {
          $item = $rawItem.Trim().Trim('"', "'")
          if ($item) { $ownerPaths.Add($item) }
        }
      }
    }
  } else {
    if ($line -match '^\s*(#.*)?$') { continue }
    if ($line -match '^\s+-(.*)$') {
      $item = ((($Matches[1] -replace '^#.*$', '') -replace '\s+#.*$', '')).Trim().Trim('"', "'")
      if ($item) { $ownerPaths.Add($item) }
    } elseif ($line -match '^\S') {
      break
    }
  }
}

if ($ownerPaths.Count -eq 0) {
  'No owner_review_paths configured in delivery.yml: nothing to check.'
  exit 0
}

$matchers = foreach ($entry in $ownerPaths) {
  if ($entry.EndsWith('/')) {
    @{ Prefix = $entry; Regex = $null }
  } else {
    $escaped = [regex]::Escape($entry) -replace '\\\*', '[^/]*'
    @{ Prefix = $null; Regex = "^$escaped$" }
  }
}

function Get-MatchingFiles([string[]]$Files) {
  $matched = [System.Collections.Generic.List[string]]::new()
  foreach ($file in $Files) {
    if (-not $file) { continue }
    foreach ($m in $matchers) {
      if ($m.Prefix) {
        if ($file.StartsWith($m.Prefix, [System.StringComparison]::Ordinal)) { $matched.Add($file); break }
      } elseif ([regex]::IsMatch($file, $m.Regex, [System.Text.RegularExpressions.RegexOptions]::CultureInvariant)) {
        $matched.Add($file); break
      }
    }
  }
  return ($matched -join ', ')
}

git -C $root fetch -q origin 2>$null
if ($LASTEXITCODE -ne 0) { Stop-With 'Could not fetch origin.' }
$commits = @(git -C $root log --format=%H "origin/${release}..origin/${working}" 2>$null)
if ($LASTEXITCODE -ne 0) { Stop-With "Could not read commits for origin/${release}..origin/${working}." }
$commits = @($commits | ForEach-Object { $_.Trim() } | Where-Object { $_ })

if ($commits.Count -eq 0) {
  "Nothing in the owner's areas waits for approval."
  exit 0
}

$seenPrs = [System.Collections.Generic.HashSet[int]]::new()
$results = [System.Collections.Generic.List[string]]::new()
$unapproved = 0

foreach ($sha in $commits) {
  $pullsRaw = (Invoke-Gh api "repos/{owner}/{repo}/commits/$sha/pulls") -join "`n"
  $pulls = if ($pullsRaw.Trim()) { @($pullsRaw | ConvertFrom-Json) } else { @() }

  $foundPr = $false
  foreach ($pr in $pulls) {
    if (-not $pr.merged_at) { continue }
    $baseRef = if ($pr.base -and $pr.base.ref) { "$($pr.base.ref)" } else { '' }
    if ($baseRef -and $baseRef -ne $working) { continue }
    $foundPr = $true
    $prNum = [int]$pr.number
    if (-not $seenPrs.Add($prNum)) { continue }

    $filesJson = (Invoke-Gh pr view $prNum --json files) -join "`n"
    $files = @((($filesJson | ConvertFrom-Json).files) | ForEach-Object { $_.path })
    $matched = Get-MatchingFiles $files
    if (-not $matched) { continue }

    $labels = @($pr.labels | ForEach-Object { $_.name })
    if ($labels -ccontains $label) {
      $results.Add("#$prNum $($pr.title) [$label] ($matched)")
    } else {
      $results.Add("#$prNum $($pr.title) [not approved] ($matched)")
      $unapproved++
    }
  }

  if (-not $foundPr) {
    $files = @(git -C $root -c core.quotepath=false diff-tree --no-commit-id --name-only -r -m --first-parent --root $sha 2>$null)
    if ($LASTEXITCODE -ne 0) { Stop-With "Could not read files for commit $sha." }
    $files = @($files | ForEach-Object { "$_".Trim() } | Where-Object { $_ })
    $matched = Get-MatchingFiles $files
    if ($matched) {
      $shortSha = if ($sha.Length -gt 7) { $sha.Substring(0, 7) } else { $sha }
      $subject = (git -C $root log -1 --format=%s $sha | Select-Object -First 1)
      $results.Add("$shortSha $subject (direct push, no pull request) [not approved] ($matched)")
      $unapproved++
    }
  }
}

foreach ($line in $results) { $line }

if ($unapproved -eq 0) {
  "Nothing in the owner's areas waits for approval."
  exit 0
}
"Waiting for owner approval ($label): $unapproved change(s) in owner_review_paths."
exit 1
