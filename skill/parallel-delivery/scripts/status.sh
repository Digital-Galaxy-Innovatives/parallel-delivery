#!/usr/bin/env bash
# The state of the work, for a status report: open pull requests, open issues by label, the latest merges on the
# working branch, and the test server's health. Reads delivery.yml at the repository root. Needs git and gh.
set -euo pipefail

if [ "${1:-}" = "-h" ] || [ "${1:-}" = "--help" ]; then
  echo "Usage: status.sh [--merges N]   (default 10 latest merges on the working branch)"
  exit 0
fi
merges=10
[ "${1:-}" = "--merges" ] && merges="${2:-10}"

root=$(git rev-parse --show-toplevel)
cfg="$root/delivery.yml"
# delivery.yml without the byte order mark and carriage returns some Windows editors save: the mark would hide the key on
# the first line, and each value would end in a carriage return.
settings() { LC_ALL=C sed $'1s/^\xef\xbb\xbf//' "$cfg" | tr -d '\r'; }
get() { [ -f "$cfg" ] && settings | sed -n "s/^$1:[[:space:]]*//p" | sed 's/[[:space:]]\{1,\}#.*$//; s/[[:space:]]*$//' | head -1 || true; }
# Names each line that has one of these keys in other letter case or with a space before the colon. A setting is read as
# "key:" exactly, so such a line would be passed over without a word. The same in every script and its twin.
misspelt() {
  settings | LC_ALL=C awk -v keys="$*" '
    BEGIN { n = split(keys, k, " "); for (i = 1; i <= n; i++) right[tolower(k[i])] = k[i] }
    match($0, /^[A-Za-z0-9_.-]+[ \t]*:/) {
      key = name = substr($0, 1, RLENGTH - 1); sub(/[ \t]+$/, "", name); name = tolower(name)
      if ((name in right) && key != right[name])
        printf "delivery.yml line %d: \047%s:\047 is not read. Write \047%s:\047, in this letter case and with no space before the colon.\n", NR, key, right[name]
    }'
}
if [ -f "$cfg" ]; then
  wrong=$(misspelt working_branch health_url)
  [ -z "$wrong" ] || { echo "$wrong" >&2; exit 1; }
fi
working=$(get working_branch); working=${working:-dev}
health=$(get health_url)

echo "== Open pull requests"
gh pr list --state open --json number,title,headRefName,baseRefName \
  --jq '.[] | "#\(.number) \(.title)  [\(.headRefName) -> \(.baseRefName)]"'

echo
echo "== Open issues by label"
gh issue list --state open --limit 300 --json number,title,labels \
  --jq 'map({l: ([.labels[].name] | sort | join(",") | if . == "" then "(no label)" else . end), n: .number, t: .title})
        | sort_by(.l, .n) | .[] | "[\(.l)] #\(.n) \(.t)"'

echo
echo "== Latest merges on $working"
git -C "$root" fetch -q origin "$working" && git -C "$root" log --oneline -n "$merges" "origin/$working"

echo
if [ -n "$health" ]; then
  code=$(curl -s -o /dev/null -m 15 -w '%{http_code}' "$health") || code="no answer"
  echo "== Test server health: $code ($health)"
else
  echo "== Test server: no health_url in delivery.yml"
fi
