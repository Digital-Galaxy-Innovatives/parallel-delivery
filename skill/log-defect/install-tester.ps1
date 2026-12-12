# Install the log-defect skill for one tester, on their own computer: no clone of the project is needed.
#   .\install-tester.ps1 -Repo <owner/repo> [-Form <path>] [-Guide <path>]
# Puts the skill in ~\.claude\skills\log-defect (Claude Code) and ~\.agents\skills\log-defect (Codex), and records the
# project in projects.txt there. Run it again for another project, or to update. Needs the GitHub CLI, signed in.
# Without the skill's files beside it, it downloads them from the project's .agents/skills/log-defect.
param(
  [Parameter(Mandatory = $true)][string]$Repo,
  [string]$Form = '.github/ISSUE_TEMPLATE/defect.yml',
  [string]$Guide = '',
  [string]$ClaudeSkills = (Join-Path $HOME '.claude/skills'),
  [string]$AgentsSkills = (Join-Path $HOME '.agents/skills')
)
$ErrorActionPreference = 'Stop'
if ("$Repo$Form$Guide" -match '\s') { throw 'The repository, form and guide paths must not contain spaces.' }

if (-not (Get-Command gh -ErrorAction SilentlyContinue)) { throw 'Install the GitHub CLI first: https://cli.github.com' }
# Runs gh with its output dropped and returns its exit code. With 'Stop', Windows PowerShell 5.1 would turn anything gh
# writes to stderr into an error of its own instead of the message below.
function Test-Gh { $ErrorActionPreference = 'Continue'; & gh @args *> $null; $LASTEXITCODE }
if ((Test-Gh auth status) -ne 0) { throw 'Sign the GitHub CLI in first: gh auth login' }
if ((Test-Gh api "repos/$Repo/contents/$Form" -H 'Accept: application/vnd.github.raw') -ne 0) { throw "Cannot read $Form in $Repo. Check the repository name, the form's path, and that your GitHub account has access." }

$skill = Get-Content -Raw -Encoding utf8 -ErrorAction SilentlyContinue (Join-Path $PSScriptRoot 'SKILL.md')
if (-not $skill) {
  # gh writes UTF-8; Windows PowerShell 5.1 would read it in the console's code page and drop the last newline.
  [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
  $skill = ((& gh api "repos/$Repo/contents/.agents/skills/log-defect/SKILL.md" -H 'Accept: application/vnd.github.raw') -join "`n") + "`n"
  if ($LASTEXITCODE -ne 0) { throw "$Repo has no .agents/skills/log-defect/SKILL.md. Ask its owner to install parallel-delivery 0.3.0 or later." }
}
$line = "$Repo $Form $Guide".TrimEnd()
$utf8 = New-Object System.Text.UTF8Encoding($false)

foreach ($root in @($ClaudeSkills, $AgentsSkills)) {
  $dest = Join-Path $root 'log-defect'
  New-Item -ItemType Directory -Force $dest | Out-Null
  [System.IO.File]::WriteAllText((Join-Path $dest 'SKILL.md'), ($skill -replace "`r`n", "`n"), $utf8)
  $list = Join-Path $dest 'projects.txt'
  $lines = @()
  if (Test-Path $list) { $lines = @(Get-Content -Encoding utf8 $list | Where-Object { $_ -and ($_ -split ' ')[0] -ne $Repo }) }
  $lines += $line
  [System.IO.File]::WriteAllText($list, (($lines -join "`n") + "`n"), $utf8)
  "Installed $dest for $Repo"
}
'Done. Start Claude Code or Codex anywhere and say, for example: "log a defect: <what happened>".'
