#!/usr/bin/env bash
# Pre-flight readiness check: is the project, and every agent tool and model taking part, ready for a delivery run?
# Reads delivery.yml. Checks the settings, git, GitHub, labels, the check and deploy commands, the test server and the
# agent monitor, then each agent: installed, signed in, and a small real run in a throwaway worktree (the probe).
# It reports and suggests fixes; it never installs, updates, signs in, changes a setting or pushes.
set -uo pipefail

usage() {
  cat <<'EOF'
Usage: preflight.sh [--quick] [--agent <tool or tool:model>] [--run-check]

  --quick      skip the probe runs (no allowance used): only installed and signed-in checks for each agent (for agy with a model it also reads the model list)
  --agent X    check only this agent (it need not be listed in agents: in delivery.yml)
  --run-check  also run setup_command and check_command in a fresh worktree of the working branch

Each line is OK, WARN or FAIL. Exit codes: 0 ready (no FAIL), 1 not ready.
The probe spends a little of each agent's allowance; its worktree is created beside the project and removed after.
EOF
}

quick=0; only=""; runcheck=0
while [ $# -gt 0 ]; do
  case "$1" in
    -h|--help) usage; exit 0 ;;
    --quick) quick=1 ;;
    --agent) only="${2:-}"; shift ;;
    --run-check) runcheck=1 ;;
    *) echo "Unknown option: $1" >&2; usage >&2; exit 1 ;;
  esac
  shift
done

problems=0
passed=()
say() { # status area message [fix]
  printf '%-4s %s: %s\n' "$1" "$2" "$3"
  [ -n "${4:-}" ] && printf '       fix: %s\n' "$4"
  [ "$1" = FAIL ] && problems=$((problems + 1))
  return 0
}
summary() {
  local list="none" note=""
  [ ${#passed[@]} -gt 0 ] && list=$(printf '%s, ' "${passed[@]}") && list=${list%, }
  [ "$quick" = 1 ] && note=" Probes skipped (--quick)."
  if [ "$problems" -eq 0 ]; then
    echo "Ready. Agents that passed: $list.$note"; exit 0
  fi
  local word=problems; [ "$problems" -eq 1 ] && word=problem
  echo "Not ready: $problems $word. Agents that passed: $list.$note"; exit 1
}
has() { command -v "$1" >/dev/null 2>&1; }
first_word() { set -f; set -- $1; set +f; printf '%s' "${1:-}"; }

root=$(git rev-parse --show-toplevel 2>/dev/null) || { say FAIL git "not inside a git repository" "run it from the project folder"; summary; }
cfg="$root/delivery.yml"
# A value is the text before a " # comment"; a value that is only a comment (key:   # later) is empty.
clean() { tr -d '\r' | sed 's/[[:space:]]\{1,\}#.*$//; s/^[[:space:]]*//; s/^#.*$//; s/[[:space:]]*$//'; }
# delivery.yml without the byte order mark and carriage returns some Windows editors save: the mark would hide the key on
# the first line, and each value would end in a carriage return.
settings() { LC_ALL=C sed $'1s/^\xef\xbb\xbf//' "$cfg" | tr -d '\r'; }
get() { [ -f "$cfg" ] && settings | sed -n "s/^$1:[[:space:]]*//p" | head -1 | clean || true; }
get_label() { [ -f "$cfg" ] && settings | sed -n '/^labels:/,/^[^[:space:]#]/p' |
  sed -n "s/^[[:space:]]\{1,\}$1:[[:space:]]*//p" | head -1 | clean || true; }
# Reports each line that has one of these keys in other letter case or with a space before the colon; the exit code is 1
# when there is one. A setting is read as "key:" exactly, so such a line would be passed over without a word. The same
# in every script and its twin. labels/x is the name x under labels:.
check_spelling() { # area key...
  local area=$1 wrong message fix; shift
  wrong=$(settings | LC_ALL=C awk -v keys="$*" '
    BEGIN { n = split(keys, k, " "); for (i = 1; i <= n; i++) right[tolower(k[i])] = k[i] }
    /^[^ \t#]/ { inside = (tolower($0) ~ /^labels[ \t]*:/) }
    {
      text = $0; under = sub(/^[ \t]+/, "", text) ? "labels/" : ""
      if ((under != "" && !inside) || !match(text, /^[A-Za-z0-9_.-]+[ \t]*:/)) next
      key = name = substr(text, 1, RLENGTH - 1); sub(/[ \t]+$/, "", name); name = under tolower(name)
      if (!(name in right) || under key == right[name]) next
      printf "delivery.yml line %d: \047%s:\047 is not read\n", NR, key
      printf "write \047%s:\047, in this letter case and with no space before the colon\n", substr(right[name], length(under) + 1)
    }')
  [ -n "$wrong" ] || return 0
  while IFS= read -r message && IFS= read -r fix; do say FAIL "$area" "$message" "$fix"; done <<<"$wrong"
  return 1
}

# ---- 1. settings ----
if [ ! -f "$cfg" ]; then
  say FAIL settings "no delivery.yml at $root" "copy delivery.example.yml from the skill's folder and fill it in"
  summary
fi
# The settings of the other scripts too, the Node programs among them, so that they are put right before one of those
# refuses to run.
spelling_ok=1
check_spelling settings project working_branch release_branch release_branch_by check_command setup_command agents \
    usage_limit preflight_timeout_seconds merge_method checks_timeout_minutes review_record check_database_prefix \
    check_database_variable check_database_from check_database_drop_command check_machine_errors \
    merge_working_branch_by labels labels/agent_ready labels/human_only labels/needs_decision owner_review_paths \
    owner_approved_label deploy_command health_url defect_form branch_pattern work_modes fleet coordinator_agent \
    team_hub fleet_max_attempts fleet_max_review_rounds fleet_card_days fleet_job_timeout_minutes \
    fleet_usage_limit fleet_supervise_every_minutes fleet_check_workflow overlap_ignore || spelling_ok=0
missing=""
for k in working_branch release_branch check_command merge_working_branch_by; do
  [ -n "$(get "$k")" ] || missing="$missing $k"
done
if [ -n "$missing" ]; then
  say FAIL settings "delivery.yml leaves empty:$missing" "fill them in (delivery.example.yml explains each)"
else
  placeholders=""
  [ "$(get project)" = "My Project" ] && placeholders="project: My Project"
  grep -q 'test\.example\.com' "$cfg" && placeholders="${placeholders:+$placeholders, }test.example.com"
  if [ -n "$placeholders" ]; then
    say WARN settings "delivery.yml still has example values: $placeholders" "replace them with the project's own"
  elif [ "$spelling_ok" = 1 ]; then
    say OK settings "delivery.yml has the settings the scripts need"
  fi
fi
working=$(get working_branch); working=${working:-dev}

# ---- 2. git ----
# No credential prompt: a dialog waiting for a password would stop pre-flight with no message.
export GIT_TERMINAL_PROMPT=0 GCM_INTERACTIVE=never
if git -C "$root" ls-remote --exit-code origin "refs/heads/$working" </dev/null >/dev/null 2>&1; then
  say OK git "origin answers and has $working"
else
  say FAIL git "origin does not answer, or has no branch $working" "check the remote (git remote -v), the network, and working_branch"
fi

# ---- 3. GitHub ----
gh_ok=0
if ! has gh; then
  say FAIL github "gh is not installed" "install the GitHub CLI (https://cli.github.com), then gh auth login"
elif ! gh auth status >/dev/null 2>&1; then
  say FAIL github "gh is not signed in" "gh auth login (for you to run)"
else
  perm=$(gh repo view --json viewerPermission --jq .viewerPermission 2>/dev/null | tr -d '\r')
  case "$perm" in
    WRITE|MAINTAIN|ADMIN) say OK github "signed in, with push access ($perm)"; gh_ok=1 ;;
    "") say FAIL github "gh cannot read this repository" "check the remote and that your account can see the repository" ;;
    *) say FAIL github "no push access to the repository (permission $perm)" "ask the repository's owner for write access" ;;
  esac
fi

# ---- 4. labels ----
if [ "$gh_ok" = 1 ]; then
  if names=$(gh label list --limit 200 --json name --jq '.[].name' 2>/dev/null); then
    names=$(printf '%s\n' "$names" | tr -d '\r')
    gone=()
    for key in agent_ready human_only needs_decision; do
      l=$(get_label "$key"); [ -n "$l" ] || l=$(printf '%s' "$key" | tr _ -)
      printf '%s\n' "$names" | grep -qxF -- "$l" || gone+=("$l")
    done
    if [ ${#gone[@]} -eq 0 ]; then
      say OK labels "the board's labels exist"
    else
      fix=$(printf 'gh label create %s; ' "${gone[@]}"); fix=${fix%; }
      say WARN labels "missing on the repository: ${gone[*]}" "$fix"
    fi
  else
    say WARN labels "could not list the repository's labels" "gh label list"
  fi
fi

# ---- 5. check command ----
check=$(get check_command)
if [ -n "$check" ]; then
  prog=$(first_word "$check")
  if has "$prog"; then
    say OK check "check_command's program $prog is installed"
  else
    say FAIL check "check_command needs $prog, which is not installed" "install $prog, or correct check_command"
  fi
fi

# ---- 6. test server ----
health=$(get health_url)
if [ -n "$health" ]; then
  code=$(curl -s -o /dev/null -m 15 -w '%{http_code}' "$health" 2>/dev/null || true)
  if [ "$code" = 200 ]; then
    say OK server "health_url answers 200"
  else
    say FAIL server "health_url answers ${code:-nothing} ($health)" "check the test server before starting stories"
  fi
fi
deploy=$(get deploy_command)
if [ -n "$deploy" ]; then
  prog=$(first_word "$deploy")
  if has "$prog"; then
    say OK server "deploy_command's program $prog is installed"
  else
    say FAIL server "deploy_command needs $prog, which is not installed" "install $prog, or correct deploy_command"
  fi
fi

# ---- 7. defect form ----
form=$(get defect_form)
if [ -n "$form" ]; then
  if [ -f "$root/$form" ]; then say OK defects "defect form $form is in the repository"
  else say WARN defects "defect_form $form is not in the repository" "copy templates/defect-form.yml there (references/reporting.md)"; fi
fi

# ---- 8. agent monitor ----
mon="${AGENT_MONITOR_HOME:-$HOME/.agent-monitor}"
if [ -f "$mon/src/index.js" ]; then
  say OK monitor "the agent monitor is installed"
else
  say WARN monitor "the agent monitor is not installed" "run install-monitor.sh (or install-monitor.ps1) from the parallel-delivery repository"
fi

# ---- agents ----
# Built-in commands for the known tools: version, sign-in status, how to sign in, the unattended run.
builtin_run() {
  case "$1" in
    agy) echo 'agy --mode auto --model {model} -p' ;;
    claude) echo 'claude -p --permission-mode auto --model {model}' ;;
    codex) echo 'codex exec --sandbox workspace-write -m {model}' ;;
    gemini) echo 'gemini --approval-mode auto_edit -m {model} -p' ;;
    opencode) echo 'opencode run -m {model}' ;;
  esac
}
signin_fix() {
  case "$1" in
    agy) echo 'agy login' ;;
    claude) echo 'claude auth login' ;; codex) echo 'codex login' ;;
    gemini) echo 'gemini (sign in when it asks)' ;; opencode) echo 'opencode auth login' ;;
  esac
}
# Runs a command with no input and a time limit; prints its output (stdout only with --stdout) and returns its exit
# code, 124 when it ran out of time (it is stopped, with everything it started).
bounded() { # [--stdout] seconds command...
  local stdout_only=0 secs out pid start rc
  if [ "${1:-}" = --stdout ]; then stdout_only=1; shift; fi
  secs=$1
  shift
  out=$(mktemp)
  # Its own process group (set -m), so kill_tree stops what it started too, not only the launcher.
  set -m
  if [ "$stdout_only" = 1 ]; then
    "$@" </dev/null >"$out" 2>/dev/null &
  else
    "$@" </dev/null >"$out" 2>&1 &
  fi
  pid=$!
  set +m
  start=$SECONDS
  while kill -0 "$pid" 2>/dev/null; do
    if [ $((SECONDS - start)) -ge "$secs" ]; then
      kill_tree "$pid"; wait "$pid" 2>/dev/null; cat "$out"; rm -f "$out"; return 124
    fi
    sleep 0.2
  done
  wait "$pid"; rc=$?
  cat "$out"; rm -f "$out"
  return "$rc"
}
# 0 signed in, 1 not, 2 the tool cannot say without a run, 124 it did not answer in time.
signed_in() {
  local out rc
  case "$1" in
    agy) out=$(bounded "$quick_s" agy login --status); rc=$? ;;
    claude) out=$(bounded "$quick_s" claude auth status); rc=$? ;;
    codex) out=$(bounded "$quick_s" codex login status); rc=$? ;;
    opencode) out=$(bounded "$quick_s" opencode providers list); rc=$? ;;
    *) return 2 ;;
  esac
  [ "$rc" = 124 ] && return 124
  [ "$rc" = 0 ] || return 1
  case "$1" in
    claude) printf '%s' "$out" | grep -q '"loggedIn": *true' ;;
    codex) ! printf '%s' "$out" | grep -qi 'not logged in' ;;
  esac
}
note_for() { [ "$1" = claude ] && printf ' (command line; desktop sessions share its sign-in and models)'; return 0; }

# ---- the probe ----
timeout_s=$(get preflight_timeout_seconds)
case "$timeout_s" in ''|*[!0-9]*) timeout_s=180 ;; esac
# Seconds a tool gets to print its version or sign-in status.
quick_s=30; [ "$timeout_s" -lt "$quick_s" ] && quick_s=$timeout_s
repo_parent=$(dirname "$root"); repo_name=$(basename "$root")
read -r -d '' PROMPT <<'EOF'
In this folder: run `git status --short` and `node --version` (if `node` is missing, run `git --version`). Create a file named `preflight-probe.txt` containing `OK` and commit it with the message `preflight probe`. Run `git ls-remote origin` and `gh auth status`. Run `git push --dry-run origin HEAD:refs/heads/<branch>`. Then reply with exactly `PREFLIGHT-OK` and nothing else; if any step failed, reply `PREFLIGHT-FAILED` and the step's error instead.
EOF

# A word in any letter case, as a sed pattern in REPLY (BSD sed has no case-insensitive flag). Pure bash: starting a
# program per letter costs seconds on Windows.
ci() {
  local s=$1 c i k L=abcdefghijklmnopqrstuvwxyz U=ABCDEFGHIJKLMNOPQRSTUVWXYZ
  REPLY=""
  for ((i = 0; i < ${#s}; i++)); do
    c=${s:i:1}; k=${L%%"$c"*}
    if [ ${#k} -lt 26 ]; then REPLY="$REPLY[$c${U:${#k}:1}]"; else REPLY="$REPLY$c"; fi
  done
}
# The monitor's redaction rules (monitor/src/util.js SECRET_RULES), in portable sed -E (no lookahead: the text is
# redacted once). A private key's lines between its BEGIN and END lines are dropped.
redact() {
  local B='(^|[^A-Za-z0-9_])' words="" flags w auth bearer
  for w in password passwd pwd secret token api+key apikey access+key private+key client+secret auth; do
    ci "$w"; words="$words${words:+|}${REPLY//+/[_-]?}"
  done
  # As a flag name, a bare "auth" would also catch --author.
  ci 'auth+token'; flags="${words%|*}|${REPLY//+/[_-]?}"
  ci authorization; auth=$REPLY
  ci bearer; bearer=$REPLY
  sed -E \
    -e '/-----BEGIN [A-Z ]*PRIVATE KEY-----/,/-----END [A-Z ]*PRIVATE KEY-----/c\
[redacted-private-key]' \
    -e "s/${B}sk-(ant|proj|svcacct|admin|or-v1)-[A-Za-z0-9_-]{20,}/\1[redacted-key]/g" \
    -e "s/${B}sk-(live-|test-)?[A-Za-z0-9_]{20,}/\1[redacted-key]/g" \
    -e "s/${B}[spr]k_(live|test)_[A-Za-z0-9]{16,}/\1[redacted-key]/g" \
    -e "s/${B}gh[pousr]_[A-Za-z0-9]{20,}/\1[redacted-token]/g" \
    -e "s/${B}github_pat_[A-Za-z0-9_]{20,}/\1[redacted-token]/g" \
    -e "s/${B}glpat-[A-Za-z0-9_-]{20,}/\1[redacted-token]/g" \
    -e "s/${B}npm_[A-Za-z0-9]{36}/\1[redacted-token]/g" \
    -e "s/${B}hf_[A-Za-z0-9]{30,}/\1[redacted-token]/g" \
    -e "s/${B}AIza[0-9A-Za-z_-]{35}/\1[redacted-key]/g" \
    -e "s/${B}(AKIA|ASIA)[0-9A-Z]{16}([^A-Za-z0-9_]|$)/\1[redacted-key]\3/g" \
    -e "s/${B}xox[abeprs]-[A-Za-z0-9-]{10,}/\1[redacted-token]/g" \
    -e "s#https://hooks\.slack\.com/(services|workflows|triggers)/[A-Za-z0-9/_-]+#[redacted-webhook]#g" \
    -e "s/${B}eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/\1[redacted-jwt]/g" \
    -e "s/(${auth}[\"']?[[:space:]]*[:=][[:space:]]*[\"']?)[^[:space:]\"',;]+([[:space:]]+[^[:space:]\"',;]+)?/\1[redacted]/g" \
    -e "s/(${bearer}[[:space:]]+)[A-Za-z0-9._~+\/=-]{16,}/\1[redacted]/g" \
    -e "s#([A-Za-z][A-Za-z0-9+.-]*://)[^[:space:]:@/]+:[^[:space:]@]+@#\1[redacted]@#g" \
    -e "s/([[:space:]](-u|--user)[[:space:]=]*[\"']?)[^[:space:]\"':]+:[^[:space:]\"']+/\1[redacted]/g" \
    -e "s/(mysql(dump|admin)?[[:space:]][^|;&]*[[:space:]]-p)[^[:space:]-][^[:space:]]*/\1[redacted]/g" \
    -e "s/([[:space:]]--?(with-)?(${flags})[A-Za-z0-9_-]*([[:space:]]+|=)[\"']?)[^[:space:]\"'[][^[:space:]\"']*/\1[redacted]/g" \
    -e "s/((${words})[A-Za-z0-9_]*[\"']?[[:space:]]*[:=][[:space:]]*[\"']?)[^][:space:]\"',;)}[][^][:space:]\"',;)}]{3,}/\1[redacted]/g"
}
# The last 10 lines of a probe's output, without terminal colour codes, redacted, as report lines.
ESC=$(printf '\033')
show_output() {
  printf '%s\n' "$1" | tr -d '\r' | sed "s/${ESC}\[[0-9;]*[A-Za-z]//g" | redact | grep -v '^[[:space:]]*$' |
    tail -n 10 | sed 's/^/       | /'
}

# The command words for one agent: the template's words with {model} filled in; with no value the word is dropped,
# and when the word was just {model} or {effort}, the option before it too. The probe never sets an effort.
build_cmd() { # template model
  cmd=()
  local w n
  set -f
  for w in $1; do
    case "$w" in
      *'{model}'*|*'{effort}'*)
        if [ -n "$2" ] && [ "${w#*\{effort\}}" = "$w" ]; then cmd+=("${w//'{model}'/$2}"); continue; fi
        n=${#cmd[@]}
        if { [ "$w" = '{model}' ] || [ "$w" = '{effort}' ]; } && [ "$n" -gt 0 ] && [ "${cmd[n - 1]#-}" != "${cmd[n - 1]}" ]; then
          unset "cmd[$((n - 1))]"; cmd=("${cmd[@]+"${cmd[@]}"}")
        fi ;;
      *) cmd+=("$w") ;;
    esac
  done
  set +f
}

# Stop a probe and everything it started: on Windows through the process's Windows pid, elsewhere its process group.
# Both, on Windows: taskkill stops the Windows programs, the process group the Git Bash ones (an MSYS sh's children).
kill_tree() {
  if [ -r "/proc/$1/winpid" ] && has taskkill; then
    taskkill //T //F //PID "$(cat "/proc/$1/winpid")" >/dev/null 2>&1
  fi
  kill -TERM -- "-$1" 2>/dev/null || kill -TERM "$1" 2>/dev/null
  sleep 1; kill -KILL -- "-$1" 2>/dev/null
  kill -KILL "$1" 2>/dev/null
  return 0
}

# Whether git lists this exact folder as a worktree of this repository on the given pre-flight branch.
is_probe_worktree() { # dir branch
  local want
  want=$(printf '%s' "$1" | tr '\\' '/' | tr 'A-Z' 'a-z')
  git -C "$root" worktree list --porcelain 2>/dev/null | tr -d '\r' |
    awk -v want="$want" -v br="branch refs/heads/$2" '
      /^worktree / { p = tolower(substr($0, 10)); gsub(/\\/, "/", p) }
      $0 == br && p == want { found = 1 }
      END { exit !found }'
}

# Remove a probe worktree and its branch. Anything else at that path (a folder, another repository, a worktree on
# another branch) is left alone (returns 1): only a worktree git lists on preflight/<slug> is ever removed.
remove_probe() { # dir branch
  local i
  if [ -e "$1" ]; then
    is_probe_worktree "$1" "$2" || return 1
    for i in 1 2 3; do
      git -C "$root" worktree remove --force "$1" >/dev/null 2>&1
      [ -e "$1" ] || break
      sleep 1
    done
    # Still there (a file held open on Windows): git has confirmed it is our probe worktree, so delete the folder.
    [ -e "$1" ] && rm -rf "$1" 2>/dev/null
  fi
  git -C "$root" worktree prune >/dev/null 2>&1
  if git -C "$root" show-ref --verify --quiet "refs/heads/$2"; then git -C "$root" branch -q -D "$2" >/dev/null 2>&1; fi
  [ ! -e "$1" ]
}

# Run the probe for one agent; sets p_msg, p_fix and p_out when it fails (returns 1).
probe() { # item tool
  local slug dir branch log rc pid start timed=0 low got
  p_msg=""; p_fix=""; p_out=""
  slug=$(printf '%s' "$1" | tr -c 'A-Za-z0-9._-' '-')
  dir="$repo_parent/$repo_name-preflight-$slug"; branch="preflight/$slug"
  if ! remove_probe "$dir" "$branch"; then
    p_msg="a folder that is not a probe worktree is in the way: $dir"; p_fix="move or remove it, then run pre-flight again"; return 1
  fi
  if ! p_out=$(git -C "$root" worktree add -q -b "$branch" "$dir" "origin/$working" 2>&1); then
    p_msg="could not create the probe worktree"; p_fix="check that origin/$working exists (git fetch origin)"; return 1
  fi
  log=$(mktemp)
  set -m
  ( cd "$dir" && exec "${cmd[@]}" "${PROMPT//'<branch>'/$branch}" ) </dev/null >"$log" 2>&1 &
  pid=$!
  set +m
  start=$SECONDS
  while kill -0 "$pid" 2>/dev/null; do
    if [ $((SECONDS - start)) -ge "$timeout_s" ]; then timed=1; kill_tree "$pid"; break; fi
    sleep 0.5
  done
  wait "$pid" 2>/dev/null; rc=$?
  p_out=$(tr -d '\r' <"$log"); rm -f "$log"
  got=$(git -C "$dir" show HEAD:preflight-probe.txt 2>/dev/null | tr -d '\r\n[:space:]')
  if [ "$timed" = 0 ] && [ "$rc" = 0 ] && printf '%s\n' "$p_out" | grep -qx '[[:space:]]*PREFLIGHT-OK[[:space:]]*' &&
    [ "$got" = OK ] && [ "$(git -C "$dir" rev-list --count "origin/$working..HEAD" 2>/dev/null)" -ge 1 ] 2>/dev/null; then
    remove_probe "$dir" "$branch"; p_out=""; return 0
  fi
  remove_probe "$dir" "$branch"
  # Causes are read from the output without git's ref lines (a hash, then a ref name), whose hex digits and branch
  # names would otherwise read as a 401, a 429 or "credit".
  low=$(printf '%s\n' "$p_out" | grep -vE '^[[:space:]]*[0-9a-fA-F]{40}[[:space:]]' | tr 'A-Z' 'a-z')
  matches() { printf '%s\n' "$low" | grep -qE "$1"; }
  if [ "$timed" = 1 ]; then
    p_msg="no answer within $timeout_s s"
    p_fix="rerun with --agent $1 and check the tool interactively; raise preflight_timeout_seconds if it is only slow"
  elif matches 'not logged in([^t]|$)|login required|not authenticated|authentication required|please (log|sign) in|unauthorized|(^|[^0-9a-z_])401([^0-9a-z_]|$)'; then
    # Not a bare "log in", nor gh's "not logged into any GitHub hosts": gh's sign-in inside the probe is not the agent
    # tool's.
    p_msg="not signed in"; p_fix="$(signin_fix "$2")"; p_fix="${p_fix:-sign in to $2} (for you to run)"
  elif matches 'credit|quota|usage limit|rate limit|(^|[^0-9a-z_])429([^0-9a-z_]|$)'; then
    p_msg="out of allowance"; p_fix="wait for the reset or give its jobs to an agent that passed"
  elif matches 'model.*(not found|not supported|does not exist|unknown|invalid)'; then
    p_msg="model refused"; p_fix="update the tool (with your yes) or choose another model"
  elif matches 'requires approval|needs approval|approval required|was not approved'; then
    p_msg="the tool's permission mode stops it running commands"
    p_fix="set agent_command_$2 in delivery.yml with a permission mode that runs commands unattended (your choice; never a bypass option)"
  elif matches 'index\.lock'; then
    p_msg="the tool's sandbox cannot write the repository's .git folder, which worktrees share"
    p_fix="let the tool's sandbox write $root/.git (your choice)"
    [ "$2" = codex ] && p_fix="$p_fix: add --add-dir $root/.git to agent_command_codex"
  elif matches 'could not resolve host|network is unreachable|connection refused|unable to access|could not connect|failed to connect|through proxy'; then
    p_msg="the tool's sandbox blocks the network"
    p_fix="allow network in the tool's own sandbox setting (your choice), then set agent_command_$2 in delivery.yml"
    [ "$2" = codex ] && p_fix="$p_fix (for codex: -c sandbox_workspace_write.network_access=true)"
  elif matches 'access is denied|createprocess|operation not permitted|permission denied|blocked by (the )?sandbox'; then
    p_msg="the tool's sandbox blocks running commands"
    p_fix="use the tool's documented sandbox setting for this machine (your choice; never a bypass option), then set agent_command_$2"
  elif [ "$rc" = 0 ]; then
    p_msg="the probe did not finish its steps"
  else
    p_msg="the probe failed"
  fi
  return 1
}

# Usage is advisory, independent of whether the agents can run the probe.
usage_args=(--preflight)
[ -z "$only" ] || usage_args+=(--agent "$only")
usage_script="$(dirname "${BASH_SOURCE[0]}")/usage.sh"
if usage_lines=$(bash "$usage_script" "${usage_args[@]}" 2>/dev/null); then
  while IFS= read -r usage_line; do
    [ -n "$usage_line" ] || continue
    case "$usage_line" in
      'warning '*) say WARN usage "${usage_line#warning }" "see references/preflight.md for Claude usage setup" ;;
      *' ok'|*' ok  '*) say OK usage "$usage_line" ;;
      *) say WARN usage "$usage_line" ;;
    esac
  done <<<"$usage_lines"
else
  say WARN usage "could not read local agent usage"
fi

agents=$(get agents)
[ -n "$only" ] && agents="$only"
if [ -z "$agents" ]; then
  say FAIL agents "no agents listed in delivery.yml" "add a line agents: claude, codex (the agent tools taking part, optionally tool:model)"
fi
items=()
IFS=',' read -r -a items <<<"$agents"
# "${items[@]+...}": bash 3.2 (macOS) treats an empty array as unset under set -u.
for raw in "${items[@]+"${items[@]}"}"; do
  item=$(printf '%s' "$raw" | clean); [ -n "$item" ] || continue
  tool=${item%%:*}; model=""; [ "$item" != "$tool" ] && model=${item#*:}
  area="agent $item"; note=$(note_for "$tool")
  check_spelling "$area" "agent_command_$tool" || continue
  template=$(get "agent_command_$tool"); [ -n "$template" ] || template=$(builtin_run "$tool")
  if [ -z "$template" ]; then
    say FAIL "$area" "unknown tool" "add agent_command_$tool: <how to run it unattended> to delivery.yml"; continue
  fi
  exe=$(first_word "$template")
  if ! has "$exe"; then
    say FAIL "$area" "not installed ($exe not found)$note" "install $tool, then run pre-flight again"; continue
  fi
  version=$(bounded "$quick_s" "$exe" --version); rc=$?
  if [ "$rc" = 124 ]; then
    say FAIL "$area" "$exe --version gave no answer within $quick_s s$note" "run $exe --version yourself and see what it waits for"; continue
  elif [ "$rc" != 0 ]; then
    say FAIL "$area" "not installed ($exe --version failed)$note" "install $tool, then run pre-flight again"; continue
  fi
  version=$(printf '%s\n' "$version" | tr -d '\r' | grep -v '^[[:space:]]*$' | head -1)
  signed_in "$tool"; s=$?
  if [ "$s" = 124 ]; then
    say FAIL "$area" "its sign-in status gave no answer within $quick_s s$note" "run the tool yourself and see what it waits for"; continue
  fi
  if [ "$s" = 1 ]; then
    say FAIL "$area" "not signed in$note" "$(signin_fix "$tool") (for you to run)"; continue
  fi
  signed="signed in"; [ "$s" = 2 ] && signed="sign-in is checked by the probe"
  if [ "$tool" = agy ] && [ -n "$model" ]; then
    models_out=$(bounded --stdout "$quick_s" agy models); mrc=$?
    if [ "$mrc" = 0 ]; then
      model_list=$(printf '%s\n' "$models_out" | tr -d '\r' | awk 'NF { print $1 }')
      if [ -n "$model_list" ] && ! grep -qxF -- "$model" <<<"$model_list"; then
        say FAIL "$area" "model refused$note" "choose a model listed by agy models"; continue
      fi
    fi
  fi
  if [ "$quick" = 1 ]; then
    say OK "$area" "installed ($version), $signed; probe skipped$note"; passed+=("$item"); continue
  fi
  build_cmd "$template" "$model"
  if probe "$item" "$tool"; then
    say OK "$area" "installed ($version), signed in, probe passed$note"; passed+=("$item")
  else
    say FAIL "$area" "$p_msg$note" "$p_fix"
    [ -n "$p_out" ] && show_output "$p_out"
  fi
done

# ---- 9. the check in a fresh worktree (--run-check) ----
if [ "$runcheck" = 1 ] && [ -n "$check" ]; then
  setup=$(get setup_command)
  dir="$repo_parent/$repo_name-preflight-check"; branch="preflight/check"
  if ! remove_probe "$dir" "$branch"; then
    say FAIL check "a folder that is not a check worktree is in the way: $dir" "move or remove it, then run pre-flight again"
  elif ! out=$(git -C "$root" worktree add -q -b "$branch" "$dir" "origin/$working" 2>&1); then
    say FAIL check "could not create the check worktree" "check that origin/$working exists (git fetch origin)"
    show_output "$out"
  else
    if [ -n "$setup" ] && ! out=$(cd "$dir" && bash -c "$setup" </dev/null 2>&1); then
      say FAIL check "setup_command failed in a fresh worktree of origin/$working" "correct setup_command in delivery.yml"
      show_output "$out"
    elif out=$(cd "$dir" && bash -c "$check" </dev/null 2>&1); then
      say OK check "check_command passed in a fresh worktree of origin/$working"
    else
      fix="fix the check on $working"
      [ -z "$setup" ] && fix="if the check needs dependencies installed first, set setup_command in delivery.yml (for example npm ci); else $fix"
      say FAIL check "check_command failed in a fresh worktree of origin/$working" "$fix"
      show_output "$out"
    fi
    remove_probe "$dir" "$branch"
  fi
fi

summary
