#!/usr/bin/env bash
# Install or update the parallel-delivery skill in a project.
#   ./install.sh <path to the project>        (default: the current folder)
# Copies the skills parallel-delivery and log-defect to .agents/skills/ (Codex and tools that read the shared skills
# folder) and .claude/skills/ (Claude Code), adds a section to AGENTS.md, and creates delivery.yml if it is missing.
# Running it again updates the skill; delivery.yml and the rest of AGENTS.md are never overwritten.
set -euo pipefail

if [ "${1:-}" = "-h" ] || [ "${1:-}" = "--help" ]; then sed -n '2,6p' "$0" | sed 's/^# \{0,1\}//'; exit 0; fi
here=$(cd "$(dirname "$0")" && pwd)
[ -d "${1:-.}" ] || { echo "No folder at '${1:-.}'. Give the folder of your project (a git repository), for example: ./install.sh ~/git/my-project" >&2; exit 1; }
target=$(cd "${1:-.}" && pwd)
src="$here/skill/parallel-delivery"
version=$(cat "$here/VERSION")
for name in parallel-delivery log-defect; do
  [ -f "$here/skill/$name/SKILL.md" ] || { echo "The skill is missing from $here/skill/$name." >&2; exit 1; }
done
git -C "$target" rev-parse --show-toplevel >/dev/null 2>&1 || { echo "$target is not a git repository." >&2; exit 1; }

for name in parallel-delivery log-defect; do
  for dest in "$target/.agents/skills/$name" "$target/.claude/skills/$name"; do
    rm -rf "$dest"
    mkdir -p "$(dirname "$dest")"
    cp -R "$here/skill/$name" "$dest"
    echo "$version" > "$dest/VERSION"
    chmod +x "$dest"/*.sh "$dest"/scripts/*.sh 2>/dev/null || true
    echo "Installed $dest ($version)"
  done
done

if [ -f "$target/delivery.yml" ]; then
  echo "Kept delivery.yml"
else
  cp "$src/delivery.example.yml" "$target/delivery.yml"
  echo "Created delivery.yml: fill it in before the first use"
fi

section="<!-- parallel-delivery:start -->
## Parallel delivery

This project runs its work with the parallel-delivery skill ($version): stories as GitHub issues, built in parallel on
their own branches, reviewed, merged only when their checks pass, deployed to the test server, and reported plainly.
Read \`.agents/skills/parallel-delivery/SKILL.md\` before planning work, starting or splitting stories, reviewing or
merging a pull request, redeploying the test server, or answering what is done and what is left. The project's
settings for it are in \`delivery.yml\`. A tester's request to log a problem found while testing follows
\`.agents/skills/log-defect/SKILL.md\`: the problem becomes an issue, never a fix. The rules in this file come first.
<!-- parallel-delivery:end -->"
agents="$target/AGENTS.md"
crlf=0
[ -f "$agents" ] && [ "$(tr -cd '\r' < "$agents" | wc -c)" -gt 0 ] && crlf=1
if [ -f "$agents" ] && grep -q '<!-- parallel-delivery:start -->' "$agents"; then
  awk -v section="$section" '
    /<!-- parallel-delivery:start -->/ { print section; skip = 1; next }
    /<!-- parallel-delivery:end -->/ { skip = 0; next }
    !skip { print }' "$agents" > "$agents.new" && mv "$agents.new" "$agents"
  echo "Updated the section in AGENTS.md"
else
  { [ -f "$agents" ] && [ -s "$agents" ] && printf '\n'; printf '%s\n' "$section"; } >> "$agents"
  echo "Added a section to AGENTS.md"
fi
# Keep the file's own line endings: a Windows (CRLF) AGENTS.md stays CRLF on every line.
if [ "$crlf" = 1 ]; then sed 's/\r*$/\r/' "$agents" > "$agents.new" && mv "$agents.new" "$agents"; fi

attributes="$target/.gitattributes"
rule='*.sh text eol=lf'
if ! { [ -f "$attributes" ] && grep -qxF "$rule" "$attributes"; }; then
  printf '%s\n' "$rule" >> "$attributes"
  echo "Added '$rule' to .gitattributes (shell scripts keep LF line endings on Windows)"
fi
if git -C "$target" check-ignore -q .claude/skills/parallel-delivery/SKILL.md; then
  echo "WARNING: .gitignore ignores .claude/skills, so Claude Code's copy will not be committed. Ignore '.claude/*'" \
       "instead of '.claude/' and add the line '!.claude/skills/'."
fi
echo "Done. Commit .agents/skills, .claude/skills, AGENTS.md, delivery.yml and .gitattributes."
