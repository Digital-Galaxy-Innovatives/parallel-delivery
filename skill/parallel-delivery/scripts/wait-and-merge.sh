#!/usr/bin/env bash
# Wait for a pull request's checks, then merge it (squash by default) into the working branch, and optionally redeploy the test
# server. Refuses the release branch, a failing or missing check, a conflict, and a commit pushed while waiting.
# Reads delivery.yml. Needs git and gh.
set -euo pipefail

usage() {
  cat <<'EOF'
Usage: wait-and-merge.sh <pr-number> [--deploy] [--no-wait]

  --deploy   after the merge, run deploy_command from delivery.yml and check health_url
  --no-wait  do not wait: merge only if every check has already passed

After every merge it names the open pull requests that change the same files (only those need bringing up to date),
then runs check_command on the working branch in this checkout; it deploys only when that check passed.
Waits at most checks_timeout_minutes (delivery.yml, default 60) for the checks.
Exit codes: 0 done, 1 refused or failed, 2 health check failed, 3 merged but the working branch fails its checks,
4 merged but the working branch was not checked, so nothing was deployed.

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
# tr -d '\r': a delivery.yml saved with Windows line endings would otherwise give values ending in a carriage return.
get() { tr -d '\r' < "$cfg" | sed -n "s/^$1:[[:space:]]*//p" | sed 's/[[:space:]]\{1,\}#.*$//; s/[[:space:]]*$//' | head -1; }
working=$(get working_branch); release=$(get release_branch)
method=$(get merge_method); method=${method:-squash}
case "$method" in squash|merge|rebase) ;; *) die "merge_method in delivery.yml is '$method': use squash, merge or rebase." ;; esac
timeout_min=$(get checks_timeout_minutes)
case "$timeout_min" in ''|*[!0-9]*) timeout_min=60 ;; esac
timeout_min=$((10#$timeout_min))   # 08 is eight, not an octal error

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

# Wait until no check is pending or one has failed, for at most checks_timeout_minutes: a stuck or queued check would
# otherwise keep the coordinator waiting forever. Whatever is still pending then is named below and nothing merges.
if [ "$wait" = 1 ]; then
  echo "Waiting for the checks of #$pr (at most $timeout_min minutes)..."
  deadline=$((SECONDS + timeout_min * 60))
  misses=0
  while :; do
    line=$(checks '"WAIT \([.[] | select(.bucket == "pending")] | length) \([.[] | select(.bucket == "fail" or .bucket == "cancel")] | length)"' | head -1)
    case "$line" in
      "WAIT 0 "*) break ;;
      WAIT\ *\ 0) ;;
      WAIT\ *) break ;;
      # gh failed to answer: a network blip should not end a long wait, three in a row do.
      *) misses=$((misses + 1)); [ "$misses" -lt 3 ] || break ;;
    esac
    case "$line" in WAIT\ *) misses=0 ;; esac
    if [ "$SECONDS" -ge "$deadline" ]; then echo "Stopped waiting after $timeout_min minutes." >&2; break; fi
    sleep 20
  done
fi
line=$(checks '"BAD " + ([.[] | select(.bucket != "pass" and .bucket != "skipping") | "\(.name): \(.bucket)"] | join(", "))' | head -1)
case "$line" in BAD\ *|BAD) ;; *) die "Could not read the checks of #$pr: not merging." ;; esac
bad=${line#BAD}; bad=${bad# }
[ -z "$bad" ] || die "Not merging #$pr: $bad"

# Just after another merge GitHub answers UNKNOWN for a while, until it has worked out whether this branch conflicts or
# is behind. Wait up to 15 seconds for its answer; after that the merge goes ahead and GitHub's own refusal decides.
for try in 1 2 3 4 5 6; do
  now=$(gh pr view "$pr" --json headRefOid,mergeable,mergeStateStatus --jq '"\(.headRefOid) \(.mergeable) \(.mergeStateStatus)"') ||
    die "Could not read #$pr."
  read -r now_head mergeable merge_state <<<"$now"
  [ "$mergeable" = "UNKNOWN" ] && [ "$try" -lt 6 ] || break
  [ "$try" -gt 1 ] || echo "GitHub is still working out whether #$pr conflicts with $working: waiting."
  sleep 3
done
[ "$now_head" = "$head" ] || die "A new commit was pushed to #$pr while waiting: run this again for it."
[ "$mergeable" != "CONFLICTING" ] || die "#$pr conflicts with $working: bring the branch up to date first, then run this again."

# The files this pull request changes, to name the open pull requests that change the same ones after the merge.
merged_files=$(gh pr view "$pr" --json files --jq '.files[].path') || die "Could not read #$pr."

# --match-head-commit: GitHub refuses the merge if the branch moved after these checks. A branch that is only behind
# merges, unless the repository requires branches to be up to date: only then is it refused, and that is explained.
code=0
gh pr merge "$pr" "--$method" --delete-branch --match-head-commit "$head" || code=$?
if [ "$code" != 0 ]; then
  # gh also deletes the local branch, which fails while a worktree still has it checked out: the merge itself may
  # have happened, so GitHub's answer decides.
  if [ "$(gh pr view "$pr" --json state --jq '"STATE \(.state)"' 2>/dev/null | head -1)" = "STATE MERGED" ]; then
    echo "gh reported an error after merging #$pr (exit $code), most likely deleting its branch; GitHub shows it merged. If its branch is still on GitHub, delete it there." >&2
  else
    [ "$merge_state" != "BEHIND" ] || die "GitHub refused #$pr: it is behind $working and the repository requires branches to be up to date before merging. That rule reruns every pull request's checks after each merge; turning it off for $working is your choice (see references/merge-and-deploy.md). Otherwise bring the branch up to date and run this again."
    die "The merge of #$pr failed (exit $code)."
  fi
fi
echo "Merged #$pr into $working."

# Only the open pull requests that change a file this one changed need bringing up to date; the rest merge as they are.
if open=$(gh pr list --base "$working" --state open --limit 100 --json number,files \
    --jq '.[] | .number as $n | .files[] | "\($n)\t\(.path)"' 2>/dev/null); then
  overlap=$(printf '%s\n' "$open" | awk -F'\t' '
    NR == FNR { if ($0 != "") changed[$0] = 1; next }
    # Not paths[$1] = ($1 in paths) ? ...: gawk and mawk create paths[$1] before testing it, giving "#8 , a.js".
    ($2 in changed) { if (!($1 in paths)) { order[++n] = $1; paths[$1] = $2 } else paths[$1] = paths[$1] ", " $2 }
    END { for (i = 1; i <= n; i++) print "  #" order[i] " " paths[order[i]] }
  ' <(printf '%s\n' "$merged_files") -)
  if [ -n "$overlap" ]; then
    echo "Bring these up to date before merging them (they change files #$pr changed):"
    printf '%s\n' "$overlap"
  else
    echo "No open pull request into $working changes the files #$pr changed: the others merge as they are."
  fi
else
  echo "Could not list the open pull requests into $working: check by hand which ones change the files #$pr changed." >&2
fi

# Check the working branch itself: what two stories break only together shows here, before the test server runs it.
checked=0
check=$(get check_command)
branch=$(git -C "$root" branch --show-current)
# Untracked files do not stop the check (a worktree folder inside the repository is one): git pull --ff-only already
# refuses to overwrite one.
changes=$(git -C "$root" status --porcelain --untracked-files=no)
if [ -z "$check" ]; then
  echo "Did not check $working: no check_command in delivery.yml."
elif [ "$branch" != "$working" ]; then
  echo "Did not check $working: the main checkout is on ${branch:-a detached HEAD}, not $working. Switch to $working, pull it and run check_command by hand."
elif [ -n "$changes" ]; then
  paths=$(printf '%s\n' "$changes" | awk 'NR <= 3 { printf "%s%s", (NR > 1 ? ", " : ""), substr($0, 4) }')
  echo "Did not check $working: the main checkout has uncommitted changes ($paths). Deal with them, then pull $working and run check_command by hand."
elif ! git -C "$root" pull -q --ff-only 2>/dev/null; then
  echo "Did not check $working: git pull --ff-only failed. Pull $working by hand and run check_command."
else
  echo "Checking $working: $check"
  if (cd "$root" && bash -c "$check"); then
    echo "$working passes its checks after #$pr."
    checked=1
  else
    echo "$working fails its checks after #$pr. Do not merge or deploy anything else until a pull request (a revert or a fix) makes it green again." >&2
    exit 3
  fi
fi

if [ "$deploy" = 1 ]; then
  [ "$checked" = 1 ] || { echo "Not deploying a branch that was not checked." >&2; exit 4; }
  cmd=$(get deploy_command)
  [ -n "$cmd" ] || die "No deploy_command in delivery.yml."
  echo "Deploying: $cmd"
  bash -c "$cmd" || die "The deploy command failed."
  health=$(get health_url)
  if [ -n "$health" ]; then
    code=$(curl -s -o /dev/null -m 20 -w '%{http_code}' "$health") || code="no answer"
    echo "Health: $code ($health)"
    [ "$code" = "200" ] || exit 2
  fi
fi
