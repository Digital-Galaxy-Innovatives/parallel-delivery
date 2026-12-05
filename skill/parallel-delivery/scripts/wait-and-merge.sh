#!/usr/bin/env bash
# Wait for a pull request's checks, then squash-merge it into the working branch, and optionally redeploy the test
# server. Refuses the release branch, a failing or missing check, a conflict, and a commit pushed while waiting.
# Reads delivery.yml. Needs git and gh.
set -euo pipefail

usage() {
  cat <<'EOF'
Usage: wait-and-merge.sh <pr-number> [--deploy] [--no-wait]

  --deploy   after the merge, run deploy_command from delivery.yml and check health_url
  --no-wait  do not wait: merge only if every check has already passed

Merge only after the pull request has been reviewed. Never use this for the release branch.
EOF
}
die() { echo "$*" >&2; exit 1; }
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
[ -f "$cfg" ] || die "No delivery.yml at $root: fill it in first (delivery.example.yml)."
get() { sed -n "s/^$1:[[:space:]]*//p" "$cfg" | sed 's/[[:space:]]\{1,\}#.*$//' | head -1; }
working=$(get working_branch); release=$(get release_branch)

view=$(gh pr view "$pr" --json state,baseRefName,headRefOid --jq '"\(.state) \(.baseRefName) \(.headRefOid)"') ||
  die "Could not read #$pr."
read -r state base head <<<"$view"
[ "$state" = "OPEN" ] || die "#$pr is $state, not open."
[ "$base" != "$release" ] || die "#$pr goes into the release branch $release: only $(get release_branch_by) merges that."
[ "$base" = "$working" ] || die "#$pr goes into $base, not the working branch $working."

# gh pr checks exits non-zero while a check is pending or after one failed, so its answer is read from a tagged line,
# and a missing tag means gh itself failed.
checks() { gh pr checks "$pr" --json name,bucket --jq "$1" 2>/dev/null || true; }

# Checks can take a moment to appear after a push.
count=0
for _ in $(seq 1 12); do
  line=$(checks '"COUNT \(length)"' | head -1)
  case "$line" in COUNT\ *) count=${line#COUNT } ;; esac
  [ "$count" -gt 0 ] && break
  [ "$wait" = 1 ] || break
  sleep 10
done
[ "$count" -gt 0 ] || die "No check has run on #$pr: not merging."

if [ "$wait" = 1 ]; then
  echo "Waiting for the checks of #$pr..."
  gh pr checks "$pr" --watch --fail-fast --interval 20 >/dev/null 2>&1 || true
fi
line=$(checks '"BAD " + ([.[] | select(.bucket != "pass" and .bucket != "skipping") | "\(.name): \(.bucket)"] | join(", "))' | head -1)
case "$line" in BAD\ *|BAD) ;; *) die "Could not read the checks of #$pr: not merging." ;; esac
bad=${line#BAD}; bad=${bad# }
[ -z "$bad" ] || die "Not merging #$pr: $bad"

now=$(gh pr view "$pr" --json headRefOid,mergeable --jq '"\(.headRefOid) \(.mergeable)"') || die "Could not read #$pr."
read -r now_head mergeable <<<"$now"
[ "$now_head" = "$head" ] || die "A new commit was pushed to #$pr while waiting: run this again for it."
[ "$mergeable" != "CONFLICTING" ] || die "#$pr conflicts with $working: bring the branch up to date first."

# --match-head-commit: GitHub refuses the merge if the branch moved after these checks.
gh pr merge "$pr" --squash --delete-branch --match-head-commit "$head"
echo "Merged #$pr into $working."
if [ "$(git -C "$root" branch --show-current)" = "$working" ]; then git -C "$root" pull -q --ff-only; fi

if [ "$deploy" = 1 ]; then
  cmd=$(get deploy_command)
  [ -n "$cmd" ] || die "No deploy_command in delivery.yml."
  echo "Deploying: $cmd"
  bash -c "$cmd" || die "The deploy command failed."
  health=$(get health_url)
  if [ -n "$health" ]; then
    code=$(curl -s -o /dev/null -m 20 -w '%{http_code}' "$health" || echo "no answer")
    echo "Health: $code ($health)"
    [ "$code" = "200" ] || exit 2
  fi
fi
