# Merge Without Rebasing Every Branch Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `wait-and-merge` merges a pull request on its own green checks, then checks the working branch, deploys only when that passes, and names the few open pull requests that need updating, so no branch is rebased and rechecked after every merge.

**Architecture:** Both scripts (`wait-and-merge.sh`, `wait-and-merge.ps1`) gain the same four behaviours after their existing safety checks: a "behind" refusal before merging, and after merging an overlap list, a working-branch check and a deploy gate. A new test harness at the repository root runs both scripts against a throwaway git repository with a fake `gh` that answers from rules the test gives it.

**Tech Stack:** bash 5, PowerShell 7, `gh` 2.x, Node 22+ (`node:test`) for the tests only.

**Spec:** `docs/superpowers/specs/2026-12-05-merge-without-rebase-design.md`

## Global Constraints

- The two scripts behave the same; their messages are word for word the same (only option spelling differs: `--deploy` / `-Deploy`).
- Exit codes: `0` merged (and checked, and deployed if asked); `1` refused or failed before or during the merge; `2` health check failed after deploy (unchanged); `3` merged, but the working branch fails its checks; `4` merged, the working branch was not checked, and `--deploy` was asked, so nothing was deployed.
- No new dependency for the scripts: still only git and gh. The tests use Node 22+ and nothing else.
- Tests live in `tests/scripts/` at the repository root, outside `skill/`, so the installers never copy them into projects.
- Never push to the working branch, never change GitHub settings: the scripts only read, merge and tell.
- Plain-language messages, in the style of the existing ones (see the copy below).

### Exact copy (`<pr>` = number, `<working>` = working branch, `<check>` = check_command)

- Behind: `#<pr> is behind <working> and GitHub requires branches to be up to date before merging. That rule reruns every pull request's checks after each merge; turning it off for <working> is your choice (see references/merge-and-deploy.md). Otherwise bring the branch up to date and run this again.`
- Overlap header: `Bring these up to date before merging them (they change files #<pr> changed):` then one line per pull request: `  #<n> <path>, <path>`
- No overlap: `No open pull request into <working> changes the files #<pr> changed: the others merge as they are.`
- List failed: `Could not list the open pull requests into <working>: check by hand which ones change the files #<pr> changed.`
- Check start: `Checking <working>: <check>`
- Check passed: `<working> passes its checks after #<pr>.`
- Check failed: `<working> fails its checks after #<pr>. Do not merge or deploy anything else until a pull request (a revert or a fix) makes it green again.`
- Not checked: `Did not check <working>: the main checkout is not on <working>, has uncommitted changes, or could not be pulled.`
- Not checked, with deploy: the line above, then `Not deploying a branch that was not checked.`
- Conflict (changed): `#<pr> conflicts with <working>: bring the branch up to date first, then run this again.`

### Order after the merge

merge → overlap list → (pull + check) → deploy. The overlap list prints even when the check later fails.

## Review Focus

1. The main checkout is on another branch and `--deploy` is given: a person expects no deploy and exit 4, not a deploy of an unchecked branch. (Task 2 and Task 3 test `unchecked_branch_refuses_deploy`.)
2. The main checkout has an uncommitted or untracked file: not pulled, not checked, said so. (Test `dirty_checkout_is_not_checked`.)
3. `gh pr list` fails after the merge: the script must not print "No open pull request…" and must still check and deploy. (Test `list_failure_is_said_and_does_not_stop`.)
4. A changed file path contains a space: it is matched and printed whole. (Test `overlap_handles_spaces_in_paths`.)
5. The check command fails: no deploy, exit 3, and the overlap list was still printed. (Test `red_working_branch_blocks_deploy`.)

---

### Task 1: Test harness and today's behaviour

**Files:**
- Create: `tests/scripts/harness.js`
- Create: `tests/scripts/wait-and-merge.test.js`
- Create: `tests/scripts/package.json` (`{"private": true, "scripts": {"test": "node --test \"*.test.js\""}}`)

**Interfaces:**
- Produces, in `harness.js`:
  - `makeProject({ deliveryExtra?: string }) -> { root: string, outside: string, cleanup(): void }`: a bare remote plus a clone in a temp dir, on branch `dev`, pushed, with `delivery.yml` (`working_branch: dev`, `release_branch: main`, `release_branch_by: product owner`, `check_command: node check.js`, `deploy_command: node deploy.js`, `health_url:` empty, plus `deliveryExtra`), `check.js` (exits with the number in `$outside/check-exit` if present, else 0; appends `ran` to `$outside/check-log`) and `deploy.js` (appends `deployed` to `$outside/deploy-log`), all committed. `outside` is a temp dir outside the clone for markers and the gh log.
  - `fakeGh(outside, rules: Array<{ match: RegExp, out?: string, code?: number }>) -> string` (the bin dir): writes `gh.js`, an extensionless `gh` (shebang `#!/usr/bin/env node`, chmod 755) and `gh.cmd` (`@node "%~dp0gh.js" %*`) into a new dir. `gh.js` joins its args with spaces, appends the line to `$outside/gh-log`, and answers with the first rule whose `match` tests true (`out` to stdout, exit `code ?? 0`); with no rule matching it exits 1.
  - `runScript(kind: 'sh' | 'ps1', args: string[], { root, bin }) -> { code: number, stdout: string, stderr: string }`: runs `bash <abs path to wait-and-merge.sh>` or `pwsh -NoProfile -File <abs path to wait-and-merge.ps1>` synchronously with cwd `root` and `PATH` = `bin` first.
  - `rulesFor(kind, scenario) -> rules`: builds the rule list for a scenario object `{ pr, base='dev', state='OPEN', head='abc', checks: 'green'|'red', mergeable='MERGEABLE', mergeState='CLEAN', files: string[], open: Array<{ number, files }>, listFails?: boolean }`. For `sh` it answers the `--jq` forms the bash script uses (e.g. `OPEN dev abc`, `COUNT 1`, `BAD ` / `BAD lint: fail`); for `ps1` the plain JSON the PowerShell script parses. One function, so each test states a scenario once and runs it for both scripts.
- Every test in this plan runs for both `sh` and `ps1` (a loop over the two kinds).

- [ ] **Step 1: Write today's tests** in `wait-and-merge.test.js`:
  - `green_pr_merges`: green checks → exit 0, `gh-log` has a line matching `/pr merge 7 --squash --delete-branch --match-head-commit abc/`.
  - `red_checks_refuse`: checks red → exit 1, stderr contains `Not merging #7: lint: fail`, no `pr merge` in `gh-log`.
  - `release_base_refused`: base `main` → exit 1, no merge.
  - `conflict_refused`: mergeable `CONFLICTING` → exit 1, no merge.
- [ ] **Step 2: Run** `cd tests/scripts && npm test`. Expected: the four tests pass for both kinds except `conflict_refused`'s message check if it asserts the new copy (assert only the exit code and "no merge" here). If a harness problem (PATH, `gh.cmd` quoting, cygwin paths) fails a test, fix the harness, not the scripts.
- [ ] **Step 3: Commit** `test: a harness for wait-and-merge with a fake gh`.

### Task 2: The new behaviour in `wait-and-merge.sh`

**Files:**
- Modify: `skill/parallel-delivery/scripts/wait-and-merge.sh` (from the `now=` line to the end; usage text)
- Test: `tests/scripts/wait-and-merge.test.js`

**Interfaces:**
- Consumes: Task 1's harness.
- Produces: the behaviour and copy in Global Constraints; Task 3 mirrors it.

- [ ] **Step 1: Write the failing tests** (both kinds; Task 3 makes `ps1` pass):
  - `behind_is_explained`: mergeState `BEHIND` → exit 1, stderr contains `GitHub requires branches to be up to date before merging`, no `pr merge`.
  - `conflict_message`: `CONFLICTING` → stderr contains `bring the branch up to date first, then run this again.`
  - `overlap_lists_only_sharing_prs`: merged files `README.md`, `src/a.js`; open #8 `[src/a.js]`, #9 `[src/b.js]` → stdout contains `Bring these up to date before merging them (they change files #7 changed):` and `  #8 src/a.js`, and does not contain `#9`.
  - `no_overlap_said`: open #9 `[src/b.js]` only → stdout contains `No open pull request into dev changes the files #7 changed: the others merge as they are.`
  - `overlap_handles_spaces_in_paths`: merged `docs/a b.md`, open #8 `[docs/a b.md]` → stdout contains `  #8 docs/a b.md`.
  - `list_failure_is_said_and_does_not_stop`: `listFails` → stdout or stderr contains `Could not list the open pull requests into dev`, does not contain `No open pull request`, `check-log` has `ran`, exit 0.
  - `green_working_branch_deploys`: `--deploy` → stdout contains `Checking dev: node check.js` and `dev passes its checks after #7.`, `deploy-log` has `deployed`, exit 0.
  - `red_working_branch_blocks_deploy`: `check-exit` = 1, `--deploy` → exit 3, stderr contains `dev fails its checks after #7. Do not merge or deploy anything else`, no `deploy-log`, stdout still has the overlap line.
  - `check_runs_without_deploy`: no `--deploy`, green → `check-log` has `ran`, exit 0.
  - `unchecked_branch_refuses_deploy`: clone switched to a new branch `other` before running, `--deploy` → exit 4, output contains `Did not check dev` and `Not deploying a branch that was not checked.`, no `check-log`, no `deploy-log`.
  - `unchecked_without_deploy_is_said`: same, no `--deploy` → exit 0, output contains `Did not check dev`.
  - `dirty_checkout_is_not_checked`: an untracked `scratch.txt` in the clone, `--deploy` → exit 4, no `check-log`.
- [ ] **Step 2: Run** `cd tests/scripts && npm test`. Expected: the new `sh` tests fail (messages missing, no check run).
- [ ] **Step 3: Implement in `wait-and-merge.sh`:**
  - Read `headRefOid,mergeable,mergeStateStatus` in the `now=` view; after the conflict test, `BEHIND` stops with the behind copy.
  - Before merging, read the PR's paths: `gh pr view "$pr" --json files --jq '.files[].path'` (stop with `Could not read #<pr>.` if it fails).
  - After the merge, list overlaps from `gh pr list --base "$working" --state open --limit 100 --json number,files --jq '.[] | .number as $n | .files[] | "\($n)\t\(.path)"'`, matching paths whole-line (`grep -Fxf` or an awk set), grouping by number in the order gh returned them, paths joined by `, `.
  - Replace the bare `git pull` with: on `$working`, `git status --porcelain` empty, `git pull -q --ff-only` succeeds → run `bash -c "$check"` in `$root`; else the not-checked copy. Exit 3 on a red check (to stderr), exit 4 when not checked and `--deploy`. The deploy block runs only after a passed check.
  - Usage text: one line saying the working branch is checked after every merge and deploy happens only when that passes, and the exit codes 3 and 4.
- [ ] **Step 4: Run** `npm test`. Expected: all `sh` tests pass; `ps1` new tests still fail.
- [ ] **Step 5: Commit** `feat(wait-and-merge.sh): check the working branch after the merge, deploy only on green, name branches to update`.

### Task 3: The same behaviour in `wait-and-merge.ps1`

**Files:**
- Modify: `skill/parallel-delivery/scripts/wait-and-merge.ps1` (from the `$now =` line to the end; usage text)

**Interfaces:**
- Consumes: Task 2's tests and copy.

- [ ] **Step 1: Implement** the same four behaviours: `mergeStateStatus` in the `$now` view; files via `Invoke-Gh pr view $Pr --json files` (`.files.path`); open pull requests via `& gh pr list --base $working --state open --limit 100 --json number,files` with `$LASTEXITCODE` checked (a failure prints the list-failed copy and goes on); clean check with `git status --porcelain`; the check with `Invoke-Expression $check` in `$root` (`Push-Location`/`Pop-Location`), its result read from `$LASTEXITCODE`; exit 3 and 4 as in Global Constraints.
- [ ] **Step 2: Run** `cd tests/scripts && npm test`. Expected: every test passes for both kinds.
- [ ] **Step 3: Commit** `feat(wait-and-merge.ps1): the same after-merge check, deploy gate and update list`.

### Task 4: The playbook, version and changelog

**Files:**
- Modify: `skill/parallel-delivery/SKILL.md` (stage 3 line 47, stage 5)
- Modify: `skill/parallel-delivery/references/merge-and-deploy.md` (the Merge section)
- Modify: `skill/parallel-delivery/references/parallel-sessions.md` (The coordinator)
- Modify: `VERSION` → `0.3.0`; `CHANGELOG.md` (new `## 0.3.0 (5 December 2026)` on top); `README.md` (one line: the script tests run with `npm test` in `tests/scripts/`)

- [ ] **Step 1: Edit the pages**, keeping their plain style:
  - SKILL.md stage 3: drop "bring the branch up to date"; say a branch is updated only when it conflicts or `wait-and-merge` names it. Stage 5: after the merge, the script checks the working branch and deploys only when it passes; if it is red, nothing else merges or deploys until a pull request (revert or fix) makes it green.
  - merge-and-deploy.md: the sequence becomes 1–8 (adds "stops if GitHub says the branch is behind", "names the open pull requests that change the same files", "checks the working branch", "deploys only after that check passed"); a short "Why no rebase after each merge" paragraph (each pull request's own checks plus the working-branch check; the split test makes combined breaks rare); "When the working branch is red after a merge" (stop merging, tell the user which merge, a revert or fix pull request, the coordinator decides which and says so); "GitHub's up-to-date rule" (what it costs, that turning off "Require branches to be up to date before merging" on the working branch is the user's choice, and that an agent does not change it); the exit codes 3 and 4.
  - parallel-sessions.md, The coordinator: it updates only the branches `wait-and-merge` names, and asks their sessions to do it when they are still running.
  - CHANGELOG: three or four lines in the existing voice saying what changed and why (waiting for reruns after every merge).
- [ ] **Step 2: Verify** `grep -rn "up to date" skill/` shows no instruction left to update every branch before each pull request; `cd tests/scripts && npm test` still passes.
- [ ] **Step 3: Commit** `feat: merge without rebasing every branch (0.3.0)` with the spec and plan files included.
