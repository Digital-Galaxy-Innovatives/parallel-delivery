# Pre-flight readiness check Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `scripts/preflight.sh` and `scripts/preflight.ps1` report whether the project and every participating agent
tool and model are ready for a delivery run, using a real probe run per agent in a throwaway worktree.

**Architecture:** Two scripts with the same checks, the same report format and the same exit codes, reading
`delivery.yml` one line per setting like `status` and `wait-and-merge`. Project checks use git, gh and curl /
`Invoke-WebRequest`; agent checks run each tool's version, sign-in and unattended command. Tests drive both scripts
against a throwaway project with a fake `gh` and fake agent tools.

**Tech Stack:** bash (Git for Windows bash on Windows), PowerShell 7, git, gh; tests in Node 22 `node:test`.

**Spec:** `docs/superpowers/specs/2026-12-07-preflight-check-design.md`

## Global Constraints

- The scripts need only git, gh and the agent tools themselves: no Node, no Python.
- `delivery.yml` is read one `key: value` line at a time; strip a trailing ` # comment`, surrounding spaces and a
  trailing `\r`. The `labels:` block is the only nested one: read `agent_ready:`, `human_only:` and `needs_decision:`
  lines indented under it.
- The scripts never install, update, sign in, change a tool's settings or push. Built-in commands never contain a bypass
  option: `--dangerously-bypass-approvals-and-sandbox`, `danger-full-access`, `bypassPermissions`,
  `--dangerously-skip-permissions`, `--yolo`, `--approval-mode yolo`.
- No secret is read or printed. Tool output in the report is at most its last 10 lines, each redacted with the
  patterns of `monitor/src/util.js` `REDACTIONS` (keys, tokens, JWTs, bearer, credentialed URLs, `password=`/`token=`).
- Nothing is written in the project folder. A probe worktree is `<parent of repo>/<repo>-preflight-<slug>` on local
  branch `preflight/<slug>`, where `<slug>` is the tool and model with every character outside `[A-Za-z0-9._-]`
  turned into `-`. Both are removed after the probe, also after a failure or a time-out, and a leftover of either from
  an earlier run is removed before the probe starts.
- Options: `--quick` / `-Quick`, `--agent <tool[:model]>` / `-Agent`, `--run-check` / `-RunCheck`, `-h` / `--help` /
  `-Help`. `--agent` may name a tool that `agents` does not list.
- Exit 0 when no line is FAIL, 1 otherwise. Default time limit 180 s, `preflight_timeout_seconds` overrides.
- `agents: tool[:model], …`: split items on commas, then each item at its first `:` only (models may contain `/` and
  `:`).
- Command templates: split on spaces (quotes are not supported); a token containing `{model}` or `{effort}` gets the
  value; with no value the token is dropped, and when the token was exactly `{model}`/`{effort}` the option token just
  before it (starting with `-`) is dropped too. The probe never sets an effort. The prompt is the last argument.

### Report format (both scripts, exactly)

```
<STATUS> <area>: <message>
       fix: <fix>                    (WARN and FAIL only, when there is a fix)
       | <output line>               (probe failures only, at most 10)
...
Ready. Agents that passed: claude, codex:gpt-5.5.
Not ready: 2 problems. Agents that passed: claude.      (or "Agents that passed: none.")
```

`<STATUS>` is `OK  `, `WARN` or `FAIL` (padded to 4). Areas: `settings`, `git`, `github`, `labels`, `check`, `server`,
`defects`, `monitor`, `agents`, `agent <tool[:model]>`. With `--quick` the summary adds ` Probes skipped (--quick).`
With `--quick`, "Agents that passed" lists agents whose installed and signed-in checks passed.

### The probe prompt (exact; `<branch>` is the probe branch)

```
In this folder: run `git status --short` and `node --version` (if `node` is missing, run `git --version`). Create a file named `preflight-probe.txt` containing `OK` and commit it with the message `preflight probe`. Run `git ls-remote origin` and `gh auth status`. Run `git push --dry-run origin HEAD:refs/heads/<branch>`. Then reply with exactly `PREFLIGHT-OK` and nothing else; if any step failed, reply `PREFLIGHT-FAILED` and the step's error instead.
```

### Failure causes (first match wins, case-insensitive, over the probe's output)

| Pattern | Message | Fix |
|---|---|---|
| time limit passed (not a pattern) | `no answer within <N> s` | `rerun with --agent <tool[:model]> and check the tool interactively` |
| `could not resolve host\|network is unreachable\|connection refused\|unable to access` | `the tool's sandbox blocks the network` | `allow network in the tool's own sandbox setting (your choice), then set agent_command_<tool> in delivery.yml` |
| `access is denied\|createprocess\|operation not permitted\|sandbox` | `the tool's sandbox blocks running commands` | `use the tool's documented sandbox setting for this machine (your choice; never a bypass option), then set agent_command_<tool>` |
| `not logged in\|log in\|login required\|unauthorized\|\b401\b` | `not signed in` | the tool's sign-in command (below), `for you to run` |
| `credit\|quota\|usage limit\|rate limit\|\b429\b` | `out of allowance` | `wait for the reset or give its jobs to an agent that passed` |
| `model.*(not found\|not supported\|does not exist\|unknown\|invalid)` | `model refused` | `update the tool (with your yes) or choose another model` |
| anything else | `the probe failed` | none (the output lines follow) |

A run that exits 0 but lacks `PREFLIGHT-OK`, the file, or the commit is `the probe did not finish its steps`, with the
output lines.

## Review Focus

- A repository folder whose path contains a space (`C:\Users\Some One\...`): every check and the probe worktree work.
- `delivery.yml` saved with CRLF line endings on Windows: no value carries `\r` (branch names, commands, URLs).
- A model with `/` or `:` (`opencode:openrouter/x-ai/grok`, `codex:gpt-5.5:fast`): split at the first colon; the
  worktree slug is filesystem-safe.
- A probe that prints a token (`ghp_…`) in its last lines: the report shows `[redacted-token]`, never the token.
- A worktree folder or `preflight/<slug>` branch left over from an interrupted earlier run: removed first, probe runs.

---

### Task 1: Harness support for preflight

**Files:**
- Modify: `tests/scripts/harness.js`
- Test: `tests/scripts/wait-and-merge.test.js` (unchanged; must stay green)

**Interfaces:**
- Produces:
  - `runScript(kind, args, { root, bin, script = 'wait-and-merge', env = {} })` → `{ code, stdout, stderr, all }`; adds
    `env` over `process.env` and puts `bin` first on PATH.
  - `makeProject({ deliveryExtra, checkCommand, dirName = 'project' })`: `dirName` lets a test use a path with a space.
  - `fakeTool(bin, name, js)`: writes `<bin>/<name>.js`, a `#!/bin/sh` wrapper `<bin>/<name>` and `<bin>/<name>.ps1`
    exactly like the fake `gh`; `fakeGh` uses it.
  - `fakeAgent(bin, outside, tool, behaviour)`: a fake agent tool. `behaviour` is one of `ok`, `sandbox`, `network`,
    `signedout`, `credits`, `model`, `hang`, `lazy` (exits 0, prints `PREFLIGHT-OK`, does nothing), `token` (fails and
    prints `ghp_` + 36 letters). It answers `--version` with `<tool> 9.9.9`; `auth status` / `login status` /
    `providers list` with signed in, except for `signedout` (prints `Not logged in`, exit 1). On any other call it
    appends its args to `<outside>/<tool>-log`, takes the prompt from its last argument, and for `ok` really runs the
    probe steps in its cwd with `git` and `gh` (from PATH) and prints `PREFLIGHT-OK`.
  - `startHealthServer(status)`: spawns a separate Node process serving `GET /health` with `status`, returns
    `{ url, stop() }` (spawnSync blocks the event loop, so the server cannot run in the test's own process).
  - `preflightRules(kind, { permission = 'WRITE', labels = ['agent-ready','human-only','needs-decision'], auth = true })`:
    fake `gh` rules for `auth status`, `repo view --json viewerPermission` (sh: `--jq` plain value; ps1: JSON) and
    `label list` (sh: names one per line; ps1: JSON).

- [ ] **Step 1:** Refactor `runScript` and `fakeGh` to the shapes above; add `fakeTool`, `fakeAgent`,
  `startHealthServer`, `preflightRules`, `dirName`.
- [ ] **Step 2:** Run `cd tests/scripts && npm test`. Expected: every existing wait-and-merge test passes.
- [ ] **Step 3:** Commit: `test(scripts): harness support for preflight (fake agents, health server)`.

### Task 2: Project checks and the report

**Files:**
- Create: `skill/parallel-delivery/scripts/preflight.sh`, `skill/parallel-delivery/scripts/preflight.ps1`
- Create: `tests/scripts/preflight.test.js`

**Interfaces:**
- Consumes: Task 1 (`setup`-like helper built from `makeProject`, `fakeGh(…, preflightRules(…))`, `runScript` with
  `script: 'preflight'`, `startHealthServer`).
- Produces: both scripts with the options, report format and exit codes of the Global Constraints; the agent checks
  of Task 3 slot in after the project checks. Shared helpers named `report <STATUS> <area> <message> [fix]` (sh) and
  `Write-Line` (ps1), plus a problem counter used by the summary.

Tests, each for `sh` and `ps1` (`for (const kind of ['sh','ps1'])`, as in `wait-and-merge.test.js`); every scenario
also asserts `git status --porcelain` is empty and `git branch --list` is unchanged in the project afterwards. All
use `--quick` and a valid `agents: fakeok` with a fake `ok` agent named `fakeok` and `agent_command_fakeok: fakeok`,
so only project lines decide the result:

- [ ] **Step 1: Write the failing tests**
  - `ready_project`: exit 0; lines `OK   settings:`, `OK   git:`, `OK   github:`, `OK   labels:`, `OK   check:`; last
    line matches `/^Ready\. Agents that passed: fakeok\. Probes skipped \(--quick\)\.$/m`.
  - `no_delivery_yml`: delete the file; exit 1; `FAIL settings: no delivery.yml`.
  - `placeholder_values`: `deliveryExtra: 'project: My Project'`; exit 0; `WARN settings:` mentions `My Project`.
  - `crlf_settings`: rewrite `delivery.yml` with CRLF; exit 0 and `OK   git:` (the working branch `dev` is found).
  - `no_push_permission`: `permission: 'READ'`; exit 1; `FAIL github:` mentions `READ`.
  - `gh_signed_out`: `auth: false`; exit 1; `FAIL github:` with `fix: gh auth login`.
  - `missing_label`: labels without `needs-decision`; exit 0; `WARN labels:` and `fix: gh label create needs-decision`.
  - `check_program_missing`: `checkCommand: 'nosuchprogram run'`; exit 1; `FAIL check:` names `nosuchprogram`.
  - `health_down`: `startHealthServer(500)`, `health_url: <url>`; exit 1; `FAIL server:`. And `health_up` (200): `OK   server:`.
  - `deploy_program_missing`: `deploy_command: nosuchdeploy go`; exit 1; `FAIL server:` names `nosuchdeploy`.
  - `defect_form_missing`: `defect_form: .github/ISSUE_TEMPLATE/defect.yml` not in the repo; exit 0; `WARN defects:`.
  - `monitor_missing`: env `AGENT_MONITOR_HOME` → empty temp folder; `WARN monitor:` with the install line. (The scripts
    read `AGENT_MONITOR_HOME`, default `~/.agent-monitor`.)
  - `no_agents`: no `agents:` line; exit 1; `FAIL agents: no agents listed` with `fix: add a line agents: …`.
  - `path_with_space`: `dirName: 'my project'`; `ready_project`'s assertions hold.
  - `help`: `--help` / `-Help` exits 0 and prints the usage.
- [ ] **Step 2:** Run `cd tests/scripts && node --test preflight.test.js`. Expected: FAIL (scripts missing).
- [ ] **Step 3:** Implement the project checks 1–8 of the spec in both scripts, in that order, with the messages and
  fixes the tests pin; `remote` reachability with `git ls-remote --exit-code origin refs/heads/<working>`; push
  permission from `gh repo view --json viewerPermission`; health with `curl -s -o /dev/null -m 15 -w '%{http_code}'`
  / `Invoke-WebRequest -SkipHttpErrorCheck -TimeoutSec 15`.
- [ ] **Step 4:** Run the tests. Expected: PASS for both kinds; wait-and-merge tests still pass.
- [ ] **Step 5:** Commit: `feat(preflight): project checks and report`.

### Task 3: Agent checks and the probe

**Files:**
- Modify: `skill/parallel-delivery/scripts/preflight.sh`, `skill/parallel-delivery/scripts/preflight.ps1`
- Modify: `tests/scripts/preflight.test.js`

**Interfaces:**
- Consumes: Task 1 `fakeAgent`; Task 2 report helpers and summary.
- Produces: the per-agent lines `OK   agent <name>: …` and the "Agents that passed" list.

Built-in table in both scripts (Task 6 confirms against the real tools; until then these values):

| Tool | Version | Signed in | Sign-in fix | Run |
|---|---|---|---|---|
| claude | `claude --version` | `claude auth status` exit 0 and output contains `"loggedIn": true` | `claude auth login` | `claude -p --permission-mode acceptEdits --model {model}` |
| codex | `codex --version` | `codex login status` exit 0 and no `not logged in` | `codex login` | `codex exec --sandbox workspace-write -m {model}` |
| gemini | `gemini --version` | (none) | `gemini` (sign in interactively) | `gemini --approval-mode auto_edit -m {model} -p` |
| opencode | `opencode --version` | `opencode providers list` exit 0 | `opencode auth login` | `opencode run -m {model}` |

An unknown tool without `agent_command_<tool>`: `FAIL agent <tool>: unknown tool` with
`fix: add agent_command_<tool>: <how to run it unattended> to delivery.yml`; its version check uses
`<first word of the command> --version`, and it has no sign-in check.

The probe: `git worktree add -b preflight/<slug> <dir> origin/<working>`, run the command with the prompt as last
argument in `<dir>` under the time limit, capture stdout+stderr, decide pass or cause (Global Constraints), then
`git worktree remove --force <dir>` and `git branch -D preflight/<slug>` (`git worktree prune` if the folder is
already gone). On time-out kill the whole process tree: PowerShell `taskkill /T /F /PID`; bash via the Windows PID
(`/proc/<pid>/winpid` with `taskkill //T //F //PID`) when present, else `kill -TERM -- -<pgid>` of a process group
started with `setsid` (or `kill` of the pid and its children from `pgrep -P`).

Note in the `OK agent claude` and `FAIL agent claude` messages: `(command line; desktop sessions share its sign-in and
models)`.

- [ ] **Step 1: Write the failing tests** (each for `sh` and `ps1`; `preflight_timeout_seconds: 5` in all):
  - `agent_ok`: fake `codex` with `ok`, `agents: codex:gpt-test`; exit 0; `OK   agent codex:gpt-test:`; the fake's log
    shows `exec --sandbox workspace-write -m gpt-test` and the prompt as last arg; afterwards no
    `<repo>-preflight-*` folder and no `preflight/*` branch.
  - one test per failing behaviour, `agents: codex` (each exit 1, `FAIL agent codex:` with the message and fix of the
    cause table): `sandbox`, `network`, `credits`, `model`, `lazy` (`the probe did not finish its steps`), `hang`
    (`no answer within 5 s`, and the fake process is gone: its pid file's process no longer exists), each also asserting
    the worktree and branch are gone.
  - `signed_out`: `FAIL agent codex: not signed in` with `fix: codex login`, and the fake log shows no probe call.
  - `not_installed`: `agents: gemini` with no fake on PATH (PATH limited to the fake bin plus git, gh and the shell);
    `FAIL agent gemini: not installed`.
  - `unknown_tool`: `agents: mytool`, no `agent_command_mytool`; `FAIL agent mytool: unknown tool`.
  - `custom_command`: `agents: mytool:m1`, `agent_command_mytool: mytool go --model {model} --effort {effort}` with a
    fake `mytool` (`ok`); log shows `go --model m1` and no `--effort`.
  - `two_models`: `agents: codex:a, codex:b` with `ok`; two `OK   agent codex:` lines, two probe calls.
  - `mixed`: `agents: claude, codex` (claude `ok`, codex `credits`); exit 1; last line
    `Not ready: 1 problem. Agents that passed: claude.`
  - `agent_option`: `agents: claude, codex`, `--agent codex`; only codex lines appear.
  - `quick`: `--quick`; no probe call in any log; installed and signed-in lines present.
  - `token_redacted`: `token`; the output lines contain `[redacted-token]` and not `ghp_`.
  - `leftover_worktree`: create `<repo>-preflight-codex` and branch `preflight/codex` first; `agent_ok` holds.
  - `model_with_slash`: `agents: opencode:openrouter/x/y`; log shows `-m openrouter/x/y`; worktree slug has no `/`.
- [ ] **Step 2:** Run the tests. Expected: the new ones FAIL.
- [ ] **Step 3:** Implement parsing, the built-in table, version and sign-in checks, the probe, causes, redaction and
  cleanup in both scripts.
- [ ] **Step 4:** Run `cd tests/scripts && npm test`. Expected: all pass, both kinds.
- [ ] **Step 5:** Commit: `feat(preflight): agent checks with a real probe run`.

### Task 4: `--run-check` with `setup_command`

**Files:**
- Modify: both scripts and `tests/scripts/preflight.test.js`

- [ ] **Step 1: Write the failing tests** (both kinds, with `--quick --run-check`):
  - `run_check_passes`: `OK   check: check_command passed in a fresh worktree`; the project's `check-log`
    (`outside/check-log`) shows one run; the check worktree is gone afterwards.
  - `run_check_fails`: `outside/check-exit` = 1; exit 1; `FAIL check:` and, with no `setup_command`,
    `fix:` mentions `setup_command`.
  - `setup_runs_first`: `setup_command: node setup.js` (a file in the project writing `outside/setup-log`); setup-log
    exists before check-log's run.
- [ ] **Step 2:** Run them. Expected: FAIL.
- [ ] **Step 3:** Implement: worktree `<repo>-preflight-check` on `preflight/check` from `origin/<working>`, run
  `setup_command` then `check_command` there through the shell (`bash -c` / `pwsh -Command`), same cleanup rules.
- [ ] **Step 4:** Run `npm test`. Expected: PASS.
- [ ] **Step 5:** Commit: `feat(preflight): --run-check runs setup and check in a fresh worktree`.

### Task 5: The skill, settings and docs

**Files:**
- Modify: `skill/parallel-delivery/SKILL.md`, `references/choosing-models.md`, `references/parallel-sessions.md`,
  `delivery.example.yml`, `README.md`, `CHANGELOG.md`, `VERSION`
- Create: `skill/parallel-delivery/references/preflight.md`

- [ ] **Step 1:** `SKILL.md`: a section "Before starting stories: pre-flight" after "Before anything: the project's
  settings", at most 6 lines: run `scripts/preflight` (sh or ps1) before starting stories in a delivery run, again when
  a session is blocked, a new tool or model joins, or after the user fixed something; a FAIL outside `agent` lines stops
  the run; an agent that FAILs gets no jobs until it passes; tell the user each fix, never apply one that needs their yes;
  read `references/preflight.md` the first time.
- [ ] **Step 2:** `references/preflight.md`: options; how to read the report; the cause table with what the coordinator
  says to the user; the Claude desktop note from the spec's non-goals; adding an unknown tool with
  `agent_command_<tool>`; the template rules for `{model}`/`{effort}`; that it spends a little allowance per probe.
- [ ] **Step 3:** `choosing-models.md` ("Choose from what is installed and offered today"): choose only from agents and
  models that passed pre-flight in this run. `parallel-sessions.md` ("Tools" and the brief list): unattended
  command-line jobs start with `agent_command_<tool>` or the built-in command pre-flight tested; desktop sessions and
  subagents are unchanged; the brief names `setup_command` when set.
- [ ] **Step 4:** `delivery.example.yml`: commented `agents:`, `agent_command_codex:` example, `setup_command:`,
  `preflight_timeout_seconds: 180`, one line each.
- [ ] **Step 5:** `README.md` file table: `scripts/preflight`. `CHANGELOG.md` and `VERSION`: the next minor after
  `origin/main`'s `VERSION` at the time of this task (`git show origin/main:VERSION`).
- [ ] **Step 6:** Run `npm test` in `tests/scripts` (docs change nothing it tests, but confirm). Commit:
  `docs(preflight): the skill runs pre-flight before starting stories`.

### Task 6: Confirm the built-in commands on the real tools

Spends a little real allowance; the user approved real probe runs. Uses the user's DATAACCURLY-FIELD checkout
(`C:\Users\Srikanth\Git\DATAACCURLY-FIELD`, which has a `delivery.yml`) without changing it: the probe worktrees go
beside it and are removed.

- [ ] **Step 1:** For each installed tool (claude, codex, gemini, opencode), read its `--help` for the unattended run,
  model and permission options; correct the built-in table in both scripts if needed, never to a bypass option.
- [ ] **Step 2:** From `C:\Users\Srikanth\Git\DATAACCURLY-FIELD`, run
  `bash <worktree>/skill/parallel-delivery/scripts/preflight.sh --agent claude`, then `--agent codex`,
  `--agent gemini`, `--agent opencode`, and the same with `preflight.ps1`. Record each result line. (That project's
  `delivery.yml` has no `agents:` line, so `FAIL agents: no agents listed` also appears; that is expected.)
- [ ] **Step 3:** Where a FAIL comes from our command (wrong flag, prompt not passed) fix the script and rerun; where it
  is a real tool limit (Codex network blocked by default, a permission mode that refuses shell commands), keep the FAIL
  and check its message and fix are right and useful. Record the confirmed command and version per tool in
  `references/preflight.md`.
- [ ] **Step 4:** Confirm `git -C C:\Users\Srikanth\Git\DATAACCURLY-FIELD status --porcelain` and its branch list are
  unchanged and no `DATAACCURLY-FIELD-preflight-*` folder remains.
- [ ] **Step 5:** Run `npm test` in `tests/scripts`. Commit: `fix(preflight): built-in commands confirmed on <versions>`.
