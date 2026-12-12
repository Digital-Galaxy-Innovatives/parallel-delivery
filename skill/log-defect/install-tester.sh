#!/usr/bin/env bash
# Install the log-defect skill for one tester, on their own computer: no clone of the project is needed.
#   ./install-tester.sh <owner/repo> [<form path>] [<guide path>]
# Puts the skill in ~/.claude/skills/log-defect (Claude Code) and ~/.agents/skills/log-defect (Codex), and records the
# project in projects.txt there. Run it again for another project, or to update. Needs the GitHub CLI, signed in.
# Without the skill's files beside it, it downloads them from the project's .agents/skills/log-defect.
set -euo pipefail

if [ "${1:-}" = "-h" ] || [ "${1:-}" = "--help" ]; then sed -n '2,6p' "$0" | sed 's/^# \{0,1\}//'; exit 0; fi
if [ $# -lt 1 ]; then sed -n '2,6p' "$0" | sed 's/^# \{0,1\}//' >&2; exit 2; fi
repo="$1"; form="${2:-.github/ISSUE_TEMPLATE/defect.yml}"; guide="${3:-}"
case "$repo$form$guide" in *[[:space:]]*) echo "The repository, form and guide paths must not contain spaces." >&2; exit 1;; esac
claude_skills="${CLAUDE_SKILLS:-$HOME/.claude/skills}"; agents_skills="${AGENTS_SKILLS:-$HOME/.agents/skills}"

command -v gh >/dev/null || { echo "Install the GitHub CLI first: https://cli.github.com" >&2; exit 1; }
gh auth status >/dev/null 2>&1 || { echo "Sign the GitHub CLI in first: gh auth login" >&2; exit 1; }
gh api "repos/$repo/contents/$form" -H "Accept: application/vnd.github.raw" >/dev/null 2>&1 || {
  echo "Cannot read $form in $repo. Check the repository name, the form's path, and that your GitHub account has access." >&2
  exit 1
}

here=$(cd "$(dirname "$0")" && pwd)
skill=$(mktemp); trap 'rm -f "$skill"' EXIT
if [ -f "$here/SKILL.md" ]; then
  cp "$here/SKILL.md" "$skill"
elif ! gh api "repos/$repo/contents/.agents/skills/log-defect/SKILL.md" -H "Accept: application/vnd.github.raw" > "$skill"; then
  echo "$repo has no .agents/skills/log-defect/SKILL.md. Ask its owner to install parallel-delivery 0.3.0 or later." >&2
  exit 1
fi
line="$repo $form${guide:+ $guide}"

for root in "$claude_skills" "$agents_skills"; do
  dest="$root/log-defect"
  mkdir -p "$dest"
  tr -d '\r' < "$skill" > "$dest/SKILL.md"
  touch "$dest/projects.txt"
  { awk -v r="$repo" '$1 != r && NF' "$dest/projects.txt"; echo "$line"; } > "$dest/projects.txt.new"
  mv "$dest/projects.txt.new" "$dest/projects.txt"
  echo "Installed $dest for $repo"
done
echo 'Done. Start Claude Code or Codex anywhere and say, for example: "log a defect: <what happened>".'
