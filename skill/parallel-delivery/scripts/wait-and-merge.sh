#!/usr/bin/env bash
# Wait for a pull request's checks, then squash-merge it into the working branch, and optionally redeploy the test
# server. Refuses the release branch, a failing or missing check, and a conflict. Reads delivery.yml. Needs git and gh.
set -euo pipefail

usage() {
  cat <<'EOF'
Usage: wait-and-merge.sh <pr-number> [--deploy] [--no-wait]

  --deploy   after the merge, run deploy_command from delivery.yml and check health_url
  --no-wait  do not wait: merge only if every check has already passed

Merge only after the pull request has been reviewed. Never use this for the release branch.
EOF
}
pr=""; deploy=0; wait=1
for arg in "$@"; do
  case "$arg" in
    -h|--help) usage; exit 0 ;;
    --deploy) deploy=1 ;;
    --no-wait) wait=0 ;;
    *) pr="$arg" ;;
  esac
done
[ -n "$pr" ] || { usage; exit 1; }

root=$(git rev-parse --show-toplevel)
cfg="$root/delivery.yml"
[ -f "$cfg" ] || { echo "No delivery.yml at $root: fill it in first (delivery.example.yml)." >&2; exit 1; }
get() { sed -n "s/^$1:[[:space:]]*//p" "$cfg" | sed 's/[[:space:]]\{1,\}#.*$//' | head -1; }
working=$(get working_branch); release=$(get release_branch)

read -r state base <<<"$(gh pr view "$pr" --json state,baseRefName --jq '"\(.state) \(.baseRefName)"')"
[ "$state" = "OPEN" ] || { echo "#$pr is $state, not open." >&2; exit 1; }
[ "$base" != "$release" ] || { echo "#$pr goes into the release branch $release: only $(get release_branch_by) merges that." >&2; exit 1; }
[ "$base" = "$working" ] || { echo "#$pr goes into $base, not the working branch $working." >&2; exit 1; }

# Checks can take a moment to appear after a push.
for _ in $(seq 1 12); do
  n=$(gh pr checks "$pr" --json name --jq 'length' 2>/dev/null || echo 0)
  [ "$n" -gt 0 ] && break
  [ "$wait" = 1 ] || break
  sleep 10
done
[ "${n:-0}" -gt 0 ] || { echo "No check has run on #$pr: not merging." >&2; exit 1; }

if [ "$wait" = 1 ]; then
  echo "Waiting for the checks of #$pr..."
  gh pr checks "$pr" --watch --fail-fast --interval 20 >/dev/null || true
fi
bad=$(gh pr checks "$pr" --json name,bucket --jq '[.[] | select(.bucket != "pass" and .bucket != "skipping")] | map("\(.name): \(.bucket)") | join(", ")')
[ -z "$bad" ] || { echo "Not merging #$pr: $bad" >&2; exit 1; }

mergeable=$(gh pr view "$pr" --json mergeable --jq .mergeable)
[ "$mergeable" != "CONFLICTING" ] || { echo "#$pr conflicts with $working: bring the branch up to date first." >&2; exit 1; }

gh pr merge "$pr" --squash --delete-branch
echo "Merged #$pr into $working."
if [ "$(git -C "$root" branch --show-current)" = "$working" ]; then git -C "$root" pull -q --ff-only; fi

if [ "$deploy" = 1 ]; then
  cmd=$(get deploy_command)
  [ -n "$cmd" ] || { echo "No deploy_command in delivery.yml." >&2; exit 1; }
  echo "Deploying: $cmd"
  bash -c "$cmd"
  health=$(get health_url)
  if [ -n "$health" ]; then
    code=$(curl -s -o /dev/null -m 20 -w '%{http_code}' "$health" || echo "no answer")
    echo "Health: $code ($health)"
    [ "$code" = "200" ] || exit 2
  fi
fi
