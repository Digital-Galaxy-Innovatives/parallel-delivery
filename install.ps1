# Install or update the parallel-delivery skill in a project.
#   .\install.ps1 [-Target <path to the project>]        (default: the current folder)
# Copies the skills parallel-delivery and log-defect to .agents/skills/ (Codex and tools that read the shared skills
# folder) and .claude/skills/ (Claude Code), adds a section to AGENTS.md, and creates delivery.yml if it is missing.
# Running it again updates the skill; delivery.yml and the rest of AGENTS.md are never overwritten.
param([string]$Target = '.', [switch]$Help)
$ErrorActionPreference = 'Stop'
if ($Help) { Get-Content $PSCommandPath | Select-Object -Skip 1 -First 4 | ForEach-Object { $_ -replace '^# ?', '' }; exit 0 }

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
git -C $target rev-parse --show-toplevel *> $null
if ($LASTEXITCODE -ne 0) { throw "$target is not a git repository." }

foreach ($name in 'parallel-delivery', 'log-defect') {
  foreach ($root in '.agents/skills', '.claude/skills') {
    $dest = Join-Path $target "$root/$name"
    if (Test-Path $dest) { Remove-Item -Recurse -Force $dest }
    New-Item -ItemType Directory -Force (Split-Path $dest) | Out-Null
    Copy-Item -Recurse (Join-Path $here "skill/$name") $dest
    Set-Content -NoNewline -Path (Join-Path $dest 'VERSION') -Value "$version`n"
    "Installed $dest ($version)"
  }
}

$settings = Join-Path $target 'delivery.yml'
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
$text = if (Test-Path $agents) { (Get-Content $agents -Raw) } else { '' }
$eol = if ($text -match "`r`n") { "`r`n" } else { "`n" }
$block = $section -replace "`n", $eol
$pattern = '(?s)<!-- parallel-delivery:start -->.*?<!-- parallel-delivery:end -->'
if ($text -match $pattern) {
  $text = [regex]::Replace($text, $pattern, [System.Text.RegularExpressions.MatchEvaluator] { param($m) $block })
  'Updated the section in AGENTS.md'
} else {
  if ($text.Length -gt 0) { $text = $text.TrimEnd("`r", "`n") + $eol + $eol }
  $text += $block + $eol
  'Added a section to AGENTS.md'
}
[System.IO.File]::WriteAllText($agents, $text)

$attributes = Join-Path $target '.gitattributes'
$rule = '*.sh text eol=lf'
if (-not ((Test-Path $attributes) -and ((Get-Content $attributes) -contains $rule))) {
  Add-Content -Path $attributes -Value $rule
  "Added '$rule' to .gitattributes (shell scripts keep LF line endings on Windows)"
}
git -C $target check-ignore -q .claude/skills/parallel-delivery/SKILL.md
if ($LASTEXITCODE -eq 0) {
  "WARNING: .gitignore ignores .claude/skills, so Claude Code's copy will not be committed. Ignore '.claude/*' instead of '.claude/' and add the line '!.claude/skills/'."
}
'Done. Commit .agents/skills, .claude/skills, AGENTS.md, delivery.yml and .gitattributes.'
