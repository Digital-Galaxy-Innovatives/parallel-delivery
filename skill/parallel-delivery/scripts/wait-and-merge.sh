#!/usr/bin/env bash
# Wait for a pull request's checks, then merge it (squash by default) into the working branch, and optionally redeploy the test
# server. Refuses the release branch, a failing or missing check, a conflict, a missing review record, and a commit pushed while waiting.
# Reads delivery.yml. Needs git and gh.
set -euo pipefail

usage() {
  cat <<'EOF'
Usage: wait-and-merge.sh <pr-number> [--deploy] [--no-wait] [--no-check]

  --deploy   after the merge, run deploy_command from delivery.yml and check health_url
  --no-wait  do not wait: merge only if every check has already passed
  --no-check skip the local working-branch check (for a project whose working-branch check runs elsewhere); nothing else merges or deploys until that check is green. Refused with --deploy

After every merge it names the open pull requests that change the same files (only those need bringing up to date),
then runs check_command on the working branch in this checkout, unless --no-check is given; it deploys only when that check passed.
One check runs at a time: a second run waits for the first (a lock file in the git directory). With
check_database_prefix set, each check gets a database of its own, dropped when it ends.
Waits at most checks_timeout_minutes (delivery.yml, default 60) for the checks, and as long for another run's check.
Exit codes: 0 done, 1 refused or failed, 2 health check failed, 3 merged but the working branch fails its checks,
4 merged but the working branch was not checked, so nothing was deployed; also 4 when the check could not run
(for example spawn UNKNOWN on a busy machine), with or without --deploy.

Merge only after the pull request has been reviewed (expects a "Review: pass at <commit>" comment by an account that can push to
this repository, or the one this runs as, unless review_record is off). Never use this for the release branch.
EOF
}
die() { echo "$*" >&2; exit 1; }
pr=""; words=0; deploy=0; wait=1; nocheck=0
for arg in "$@"; do
  case "$arg" in
    -h|--help) usage; exit 0 ;;
    --deploy) deploy=1 ;;
    --no-wait) wait=0 ;;
    --no-check) nocheck=1 ;;
    -*) die "Unknown option '$arg': --help lists the options." ;;
    # Counted, not [ -z "$pr" ]: an empty word, as an unset variable in quotes gives, is a word too.
    *) [ "$words" = 0 ] || die "Give one pull request number: got '$pr' and '$arg'."; pr="$arg"; words=1 ;;
  esac
done
[ -n "$pr" ] || { usage; exit 1; }
case "$pr" in *[!0-9]*) die "The pull request number is '$pr': give a number." ;; esac
[ "$deploy$nocheck" != "11" ] || die "Cannot use --no-check with --deploy: a branch that was not checked is not deployed."

root=$(git rev-parse --show-toplevel)
cfg="$root/delivery.yml"
[ -f "$cfg" ] || die "No delivery.yml at $root: fill it in first (delivery.example.yml)."
# delivery.yml without the byte order mark and carriage returns some Windows editors save: the mark would hide the key on
# the first line, and each value would end in a carriage return.
settings() { LC_ALL=C sed $'1s/^\xef\xbb\xbf//' "$cfg" | tr -d '\r'; }
# A value that is only a comment (key:   # note) is empty.
get() { settings | sed -n "s/^$1:[[:space:]]*//p" | sed 's/^#.*$//; s/[[:space:]]\{1,\}#.*$//; s/[[:space:]]*$//' | head -1; }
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
wrong=$(misspelt working_branch release_branch release_branch_by merge_method review_record checks_timeout_minutes \
  check_command check_database_prefix check_database_variable check_database_from check_database_drop_command \
  check_machine_errors deploy_command health_url)
[ -z "$wrong" ] || die "$wrong"
working=$(get working_branch); release=$(get release_branch)
method=$(get merge_method); method=${method:-squash}
case "$method" in squash|merge|rebase) ;; *) die "merge_method in delivery.yml is '$method': use squash, merge or rebase." ;; esac
review_record=$(get review_record); review_record=${review_record:-required}
case "$review_record" in required|off) ;; *) die "review_record in delivery.yml is '$review_record': use required or off." ;; esac
timeout_min=$(get checks_timeout_minutes)
case "$timeout_min" in ''|*[!0-9]*) timeout_min=60 ;; esac
timeout_min=$((10#$timeout_min))   # 08 is eight, not an octal error

view=$(gh pr view "$pr" --json state,baseRefName,headRefOid,url --jq '"\(.state) \(.baseRefName) \(.headRefOid) \(.url)"' | tr -d '\r') ||
  die "Could not read #$pr."
read -r state base head pr_url <<<"$view"
# Where the pull request is, for gh api: left to itself that asks github.com, also for a project on another host.
IFS=/ read -r host owner repo _ <<<"${pr_url#https://}"
[ -n "$repo" ] || die "Could not read #$pr."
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

if [ "$review_record" = "off" ]; then
  echo "Review record was not checked (review_record: off in delivery.yml)."
else
  # Each first line comes after GitHub's word on who wrote it: whether the account this runs as did, and the login, or "-"
  # for an app or a deleted account. Asked with GraphQL: gh pr view gives an app the same name as a person's account.
  comments=$(gh api graphql --hostname "$host" --paginate -f "owner=$owner" -f "repo=$repo" -F "pr=$pr" \
    -f 'query=query($owner: String!, $repo: String!, $pr: Int!, $endCursor: String) { repository(owner: $owner, name: $repo) { pullRequest(number: $pr) { comments(first: 100, after: $endCursor) { pageInfo { hasNextPage endCursor } nodes { viewerDidAuthor author { __typename login } body } } } } }' \
    --jq '.data.repository.pullRequest.comments.nodes[] | "\(.viewerDidAuthor) \(if .author.__typename == "User" then .author.login else "-" end) " + (.body + "\n" | gsub("\r"; "") | split("\n")[0])' | tr -d '\r' | sed 's/[[:space:]]*$//') ||
    die "Could not read comments of #$pr."
  # Whether an account can push here: yes, no, or unread when GitHub does not say. Its association with the repository
  # does not tell: a member or a collaborator may have no more than read access. GitHub says write for the maintain role
  # too, and read for triage. gh prints GitHub's error text as an answer, so its exit code counts first.
  can_push() {
    local answer
    answer=$(gh api --hostname "$host" "repos/$owner/$repo/collaborators/$1/permission" --jq .permission </dev/null | tr -d '\r') || answer=
    case "$answer" in admin|write) echo yes ;; read|none) echo no ;; *) echo unread ;; esac
  }
  head_lc=$(printf '%s' "$head" | tr 'A-F' 'a-f')
  review_ok=0; untrusted=0; unread=""; asked=" "
  while IFS= read -r line; do
    own=${line%% *}; line=${line#* }; by=${line%% *}; first=${line#* }
    case "$first" in
      "Review: pass at "*)
        IFS=$' \t' read -r c _ <<<"${first#Review: pass at }" || true
        c=$(printf '%s' "$c" | tr 'A-F' 'a-f')
        case "$c" in
          ""|*[!0-9a-f]*) ;;
          *)
            if [ "${#c}" -ge 7 ]; then
              case "$head_lc" in
                "$c"*)
                  if [ "$own" = true ]; then review_ok=1; break; fi
                  untrusted=1
                  # Each author is asked for once.
                  case "$by" in ''|-*|*[!A-Za-z0-9_-]*) continue ;; esac
                  case "$asked" in *" $by "*) continue ;; esac
                  asked="$asked$by "
                  case "$(can_push "$by")" in
                    yes) review_ok=1; break ;;
                    unread) unread="${unread:+$unread, }$by" ;;
                  esac
                  ;;
              esac
            fi
            ;;
        esac
        ;;
    esac
  done <<<"$comments"
  if [ "$review_ok" != 1 ]; then
    short_head=${head:0:7}
    [ -z "$unread" ] || die "Not merging #$pr: could not read whether $unread can push to this repository, so a \"Review: pass at $short_head\" comment is not counted. GitHub answers that only to an account that can push here itself: check who gh is signed in as (gh auth status), then run this again."
    [ "$untrusted" = 0 ] || die "Not merging #$pr: every \"Review: pass at $short_head\" comment is by an account that does not count. Only an account that can push to this repository, or the one this runs as, counts: being a member or a collaborator is not enough. Review it, post the result as one that counts, then run this again."
    die "Not merging #$pr: no \"Review: pass at $short_head\" comment for its head commit $short_head. Review it, post the result, then run this again."
  fi
fi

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

if [ "$nocheck" = 1 ]; then
  echo "Did not check $working here (--no-check): the check that runs for the merge commit decides."
  exit 0
fi

# Check the working branch itself: what two stories break only together shows here, before the test server runs it.
checked=0
check=$(get check_command)
branch=$(git -C "$root" branch --show-current)

# One check at a time in this checkout: a second merge's pull would change the files under the first check, and the two
# would share whatever the check uses (a test database). The lock is a file under the git directory, shared by every
# worktree and by the PowerShell twin. It holds "<pr> <pid> <start>": the pull request whose check holds it, the process
# that took it (its Windows process id under Git Bash, as the PowerShell twin writes) and when, in Unix seconds.
gitdir=$(git -C "$root" rev-parse --git-common-dir)
case "$gitdir" in /*|[A-Za-z]:*) ;; *) gitdir="$root/$gitdir" ;; esac
lock="$gitdir/parallel-delivery-check.lock"
log="$gitdir/parallel-delivery-check-$pr.log"
scratch=""; dbvar=""; drop_cmd=""
my_pid=$(cat "/proc/$$/winpid" 2>/dev/null) || my_pid=$$
my_lock="$pr $my_pid $(date +%s)"
take_lock() {
  # noclobber creates the file only when it is not there (O_EXCL), so two runs never both get it.
  ( set -C; printf '%s\n' "$my_lock" > "$lock" ) 2>/dev/null
}
pid_alive() {
  if [ -e "/proc/$$/winpid" ]; then
    tasklist //NH //FI "PID eq $1" 2>/dev/null | grep -q "[[:space:]]$1[[:space:]]"
  else
    ps -p "$1" >/dev/null 2>&1
  fi
}
wait_for_lock() {
  local deadline=$((SECONDS + timeout_min * 60)) said="" stale_said="" held holder pid start age
  until take_lock; do
    held=$(head -1 "$lock" 2>/dev/null) || held=""
    read -r holder pid start _ <<<"$held" || true
    case "$holder" in ''|*[!0-9]*) holder="" ;; esac
    case "$pid" in ''|*[!0-9]*) pid="" ;; esac
    case "$start" in ''|*[!0-9]*) start="" ;; esac
    if [ -n "$holder" ] && [ "$said" != "$held" ]; then
      age=""
      [ -z "$start" ] || age="started $(( ($(date +%s) - start) / 60 )) minutes ago, "
      echo "Waiting for the $working check of #$holder to finish (${age}at most $timeout_min minutes)..."
      said=$held
    fi
    if [ -n "$pid" ] && [ "$stale_said" != "$held" ] && ! pid_alive "$pid"; then
      echo "The lock looks stale: process $pid, which took it for #$holder, is no longer running on this machine. If no check is running, delete $lock."
      stale_said=$held
    fi
    [ "$SECONDS" -lt "$deadline" ] || return 1
    sleep 5
  done
}
# On every way out, once: drop the check's own database, then let the next check in.
finish_check() {
  if [ -n "$scratch" ]; then
    local name=$scratch; scratch=""
    if [ -z "$drop_cmd" ]; then
      echo "Left the check's database $name in place: no check_database_drop_command in delivery.yml. Drop it by hand." >&2
    elif (cd "$root" && bash -c "$drop_cmd") >/dev/null 2>&1; then
      echo "Dropped the check's database $name."
    else
      echo "Could not drop the check's database $name: drop it by hand. The check's result stands." >&2
    fi
    unset "$dbvar"
  fi
  rm -f "$log"
  # Only this run's own lock: one deleted by hand and taken by another run since stays.
  if [ "$(head -1 "$lock" 2>/dev/null)" = "$my_lock" ]; then rm -f "$lock"; fi
}
trap finish_check EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# A value from the environment, else from .env at the top of the repository (KEY=value, quoted or not).
setting_from_env() {
  local value=${!1:-}
  if [ -z "$value" ] && [ -f "$root/.env" ]; then
    value=$(tr -d '\r' < "$root/.env" | sed -n -E "s/^[[:space:]]*(export[[:space:]]+)?$1[[:space:]]*=[[:space:]]*//p" | tail -1)
    case "$value" in
      \"*\") value=${value#\"}; value=${value%\"} ;;
      \'*\') value=${value#\'}; value=${value%\'} ;;
      *) value=$(printf '%s' "$value" | sed -E 's/[[:space:]]+#.*$//; s/[[:space:]]*$//') ;;
    esac
  fi
  printf '%s' "$value"
}
# With check_database_prefix set, the check gets a database of its own, <prefix>_<pr>: the address in the first of
# check_database_from that is set, with only the database name changed, in the variable check_database_variable.
# Neither address is ever printed. Sets why_not and fails when it cannot.
why_not=""
own_database() {
  # Never trace the address, even under bash -x.
  local had_x=0 rc=0
  case $- in *x*) had_x=1; { set +x; } 2>/dev/null ;; esac
  own_database_untraced || rc=$?
  [ "$had_x" = 0 ] || set -x
  return "$rc"
}
own_database_untraced() {
  local prefix from name base="" v url got
  prefix=$(get check_database_prefix)
  [ -n "$prefix" ] || return 0
  dbvar=$(get check_database_variable); dbvar=${dbvar:-TEST_DATABASE_URL}
  from=$(get check_database_from); from=${from:-TEST_DATABASE_URL DATABASE_URL}
  drop_cmd=$(get check_database_drop_command)
  name="${prefix}_$pr"
  if ! [[ "$name" =~ ^[a-z][a-z0-9_]*$ ]] || ! [[ "$prefix" =~ (^|_)(test|scratch)(_|$) ]] || [ "${#name}" -gt 63 ]; then
    why_not="check_database_prefix in delivery.yml must be lower-case letters, digits and _, have test or scratch as a word of its own (my_test_merge), and leave the name (${name:0:80}) at most 63 characters"
    return 1
  fi
  for v in $dbvar $from; do
    [[ "$v" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]] || { why_not="'$v' in delivery.yml is not a variable name"; return 1; }
  done
  for v in $from; do
    base=$(setting_from_env "$v")
    [ -z "$base" ] || break
  done
  [ -n "$base" ] || { why_not="none of $from is set, in the environment or in .env"; return 1; }
  # Scheme, credentials, host, port and options stay; only the database name changes. The authority ends at the first
  # / ? or #, so an @ in the options cannot move it.
  url=$(printf '%s' "$base" | sed -E "s|^([A-Za-z][A-Za-z0-9+.-]*://[^/?#]*)(/[^?#]*)?|\\1/$name|")
  # The database the check will use is the path before any ? or #: it must be exactly the new name.
  got=$(printf '%s' "${url%%[?#]*}" | sed -E 's|^[A-Za-z][A-Za-z0-9+.-]*://[^/?#]*/||')
  case "$url" in [A-Za-z]*://*) ;; *) got="" ;; esac
  if [ "$got" != "$name" ]; then
    why_not="$v does not hold a database address (scheme://host/name)"; return 1
  fi
  export "$dbvar=$url"
  scratch=$name
}

# Lines that say the machine, not the code, stopped the check: a test file that never started is not a failing test.
machine_errors=$(get check_machine_errors)
# Case-sensitive, and the error codes as words of their own: openFile is not ENFILE.
machine_errors=${machine_errors:-(^|[^A-Za-z0-9_])(spawn (UNKNOWN|EAGAIN|ENOMEM)|EMFILE|ENFILE)([^A-Za-z0-9_]|\$)|Cannot allocate memory|Resource temporarily unavailable}
not_run() {
  echo "$1 $working was not checked after #$pr: do not merge or deploy anything else until a check of $working has run." >&2
  exit 4
}

if [ -z "$check" ]; then
  echo "Did not check $working: no check_command in delivery.yml."
elif [ "$branch" != "$working" ]; then
  echo "Did not check $working: the main checkout is on ${branch:-a detached HEAD}, not $working. Switch to $working, pull it and run check_command by hand."
elif ! wait_for_lock; then
  not_run "Another check still holds $lock after $timeout_min minutes. If no check is running, delete that file and run check_command by hand."
else
  # Untracked files do not stop the check (a worktree folder inside the repository is one): git pull --ff-only already
  # refuses to overwrite one.
  changes=$(git -C "$root" status --porcelain --untracked-files=no)
  if [ -n "$changes" ]; then
    paths=$(printf '%s\n' "$changes" | awk 'NR <= 3 { printf "%s%s", (NR > 1 ? ", " : ""), substr($0, 4) }')
    echo "Did not check $working: the main checkout has uncommitted changes ($paths). Deal with them, then pull $working and run check_command by hand."
  elif ! git -C "$root" pull -q --ff-only 2>/dev/null; then
    echo "Did not check $working: git pull --ff-only failed. Pull $working by hand and run check_command."
  elif ! own_database; then
    not_run "Could not give the check its own database: $why_not."
  else
    echo "Checking $working: $check"
    [ -z "$scratch" ] || echo "The check runs on a database of its own, $scratch ($dbvar), dropped when it ends."
    code=0
    (cd "$root" && bash -c "$check") 2>&1 | tee "$log" || code=$?
    if [ "$code" != 0 ] && hits=$(grep -E -c -- "$machine_errors" "$log" 2>/dev/null) && [ "$hits" -gt 0 ]; then
      first=$(grep -E -m1 -- "$machine_errors" "$log" | sed -E 's#://[^/@[:space:]]*@#://[hidden]@#g' | cut -c1-160)
      not_run "The check could not run in full: the machine refused to start part of it ($hits line(s) such as: $first). That is not a test failure. Run check_command again when the machine is less busy."
    elif [ "$code" != 0 ]; then
      echo "$working fails its checks after #$pr. Do not merge or deploy anything else until a pull request (a revert or a fix) makes it green again." >&2
      exit 3
    fi
    echo "$working passes its checks after #$pr."
    checked=1
  fi
fi
finish_check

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
