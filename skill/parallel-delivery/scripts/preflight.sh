#!/usr/bin/env bash
# Pre-flight readiness check: is the project, and every agent tool and model taking part, ready for a delivery run?
# Reads delivery.yml. Checks the settings, git, GitHub, labels, the check and deploy commands, the test server and the
# agent monitor, then each agent: installed, signed in, and a small real run in a throwaway worktree (the probe).
# It reports and suggests fixes; it never installs, updates, signs in, changes a setting or pushes.
set -uo pipefail

usage() {
  cat <<'EOF'
Usage: preflight.sh [--quick] [--agent <tool or tool:model>] [--run-check]

  --quick      skip the probe runs (no allowance used): only installed and signed-in checks for each agent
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
clean() { tr -d '\r' | sed 's/[[:space:]]\{1,\}#.*$//; s/^[[:space:]]*//; s/[[:space:]]*$//'; }
get() { [ -f "$cfg" ] && sed -n "s/^$1:[[:space:]]*//p" "$cfg" | head -1 | clean || true; }
get_label() { [ -f "$cfg" ] && tr -d '\r' <"$cfg" | sed -n '/^labels:/,/^[^[:space:]#]/p' |
  sed -n "s/^[[:space:]]\{1,\}$1:[[:space:]]*//p" | head -1 | clean || true; }

# ---- 1. settings ----
if [ ! -f "$cfg" ]; then
  say FAIL settings "no delivery.yml at $root" "copy delivery.example.yml from the skill's folder and fill it in"
  summary
fi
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
  else
    say OK settings "delivery.yml has the settings the scripts need"
  fi
fi
working=$(get working_branch); working=${working:-dev}

# ---- 2. git ----
if git -C "$root" ls-remote --exit-code origin "refs/heads/$working" >/dev/null 2>&1; then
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
    claude) echo 'claude -p --permission-mode acceptEdits --model {model}' ;;
    codex) echo 'codex exec --sandbox workspace-write -m {model}' ;;
    gemini) echo 'gemini --approval-mode auto_edit -m {model} -p' ;;
    opencode) echo 'opencode run -m {model}' ;;
  esac
}
signin_fix() {
  case "$1" in
    claude) echo 'claude auth login' ;; codex) echo 'codex login' ;;
    gemini) echo 'gemini (sign in when it asks)' ;; opencode) echo 'opencode auth login' ;;
  esac
}
# 0 signed in, 1 not, 2 the tool cannot say without a run.
signed_in() {
  local out
  case "$1" in
    claude) out=$(claude auth status 2>&1) && printf '%s' "$out" | grep -q '"loggedIn": *true' ;;
    codex) out=$(codex login status 2>&1) && ! printf '%s' "$out" | grep -qi 'not logged in' ;;
    opencode) opencode providers list >/dev/null 2>&1 ;;
    *) return 2 ;;
  esac
}
note_for() { [ "$1" = claude ] && printf ' (command line; desktop sessions share its sign-in and models)'; return 0; }

agents=$(get agents)
[ -n "$only" ] && agents="$only"
if [ -z "$agents" ]; then
  say FAIL agents "no agents listed in delivery.yml" "add a line agents: claude, codex (the agent tools taking part, optionally tool:model)"
fi
IFS=',' read -r -a items <<<"$agents"
for raw in "${items[@]}"; do
  item=$(printf '%s' "$raw" | clean); [ -n "$item" ] || continue
  tool=${item%%:*}; model=""; [ "$item" != "$tool" ] && model=${item#*:}
  area="agent $item"; note=$(note_for "$tool")
  template=$(get "agent_command_$tool"); [ -n "$template" ] || template=$(builtin_run "$tool")
  if [ -z "$template" ]; then
    say FAIL "$area" "unknown tool" "add agent_command_$tool: <how to run it unattended> to delivery.yml"; continue
  fi
  exe=$(first_word "$template")
  if ! has "$exe" || ! version=$("$exe" --version 2>&1 | head -1 | tr -d '\r'); then
    say FAIL "$area" "not installed ($exe not found)$note" "install $tool, then run pre-flight again"; continue
  fi
  signed_in "$tool"; s=$?
  if [ "$s" = 1 ]; then
    say FAIL "$area" "not signed in$note" "$(signin_fix "$tool") (for you to run)"; continue
  fi
  signed="signed in"; [ "$s" = 2 ] && signed="sign-in is checked by the probe"
  if [ "$quick" = 1 ]; then
    say OK "$area" "installed ($version), $signed; probe skipped$note"; passed+=("$item"); continue
  fi
  say FAIL "$area" "the probe is not available yet"
done

summary
