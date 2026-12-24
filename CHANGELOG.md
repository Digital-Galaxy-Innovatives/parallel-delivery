# Changelog

## Unreleased

- **Scripts:** a comment counts only when its author can push to the repository, or is the account the script runs as.
  `wait-and-merge` and `fleet-pass.cjs` ask GitHub for the author's permission, once per author, instead of going by
  "member" or "collaborator", which GitHub also says of people with only the Read role: such a person could pass a
  review, of their own fork's pull request too. The same holds for a job result, a server card, a
  `Shared files I will change:` line and the author of the `Delivery status` issue. An app's comment does not count,
  unless the script runs as that app. When GitHub does not say what an author may do, `wait-and-merge` refuses and names
  the author, and the pass and the fleet's pre-flight job stop before they write anything. A broken `fleet:` marker is
  dropped without a line in the pass's output, unless the pass's own account wrote it. **To do when updating:** run
  these scripts with an account that can push, and have reviews recorded by one.
- **Scripts:** `fleet-pass.cjs`, `work-on.cjs` and `fleet-server.cjs check` refuse a line of `delivery.yml` that has one
  of the settings they read, or a label name they read under `labels:`, in other letter case or with a space or tab
  before the colon, in the same words as `wait-and-merge`. They exit 1 before anything is claimed, merged or run. They
  used to pass over such a line without a word: `fleet : on` read as a fleet that is off, and `work_modes : server-common`
  let `work-on` claim the story. They also read a setting on the first line of a file saved with a byte order mark.
  Pre-flight names the misspelt settings of these programs too. **To do when updating:** run pre-flight, and correct the
  lines it names.
- **Scripts:** the bash and PowerShell versions of `wait-and-merge`, `preflight`, `release-check`, `status` and `usage`
  read the settings in `delivery.yml` alike: `key:` exactly. A line that has one of their settings in other letter case
  or with a space or tab before the colon (`review_record : off`, `REVIEW_RECORD: off`) is refused with its line number
  and the right spelling; pre-flight reports it as a FAIL and goes on. PowerShell used to read such a line, so
  `review_record : off` skipped the review there, and bash passed over it without a word. Bash now also reads a setting
  on the first line of a file saved with a byte order mark, as PowerShell did. **To do when updating:** run pre-flight,
  and correct the lines it names.
- **Scripts:** `wait-and-merge` no longer counts a `Review: pass at <commit>` comment by just anyone, and says so when only
  accounts that do not count wrote one (who counts: the first entry above).
  Both versions refuse an unknown option, or a second pull request number, before `gh` is called; the bash version used
  to drop an option it did not know when the number came after it. The PowerShell version reads `review_record` with its
  letter case, as the bash version does: `OFF` is refused as an unknown value and no longer skips the review.
- **Scripts:** new `fleet-pass.cjs` reads the project's board on GitHub, decides by fixed rules what happens next
  (claim and build a ready story, review, fix, retry, watch two branches that change one file, merge, deploy), asks
  `coordinator_agent` only for judgement, records it all on the board and the `Delivery status` issue, and ends. It
  does nothing unless `delivery.yml` says `fleet: on`; `--dry-run` prints the actions and does none. It merges only
  when `merge_working_branch_by` is `coordinator`, and otherwise lists what is ready for a person. Its jobs ask for
  runners labelled `fleet`, `server-<name>` and `agent-<tool>`. One pass at a time runs in a checkout (a file per pass
  in the git directory), and `deploy_command` runs only when the checkout stands at the commit being deployed. It needs `gh`
  2.48 or later, `wait-and-merge --no-check`, and the `fleet-build.yml` and `fleet-review.yml` workflows. A story
  branch's checks on the working branch's head commit no longer count as the working branch's.
- **Fleet workflows:** new `fleet-job.cjs` runs unattended build, review, preflight, and check jobs on self-hosted
  servers, with five matching workflow templates in `skill/parallel-delivery/templates/workflows/` (no default runner
  labels). It strips workflow tokens from child environments, refuses the known permission-skipping flags in
  `agent_command_<tool>` (no list knows every flag, so read this setting yourself), pushes work periodically, and posts
  results or server cards.
- **Installers:** `install.sh` and `install.ps1` refuse an unknown option. When `delivery.yml` has `fleet: on`, they
  check for Node 22+ and a private or internal repository (unless `--public-repository-is-safe` /
  `-PublicRepositoryIsSafe` is passed), then call `fleet-workflows.cjs` to install or update unmodified fleet workflows
  and choose `fleet-check.yml` from `fleet_check_workflow`. When `fleet` is off, they warn if fleet workflows remain.
- **Fleet workflows and installers:** `fleet-job.cjs`, `fleet-workflows.cjs` and both installers also refuse a misspelt
  setting (`fleet : on`, `Fleet: on`) with its line number and the right spelling, before anything is written or run, so
  such a line is never taken for a fleet that is off. Pre-flight names the misspelt settings of the new programs too.
- **Installers:** `install.sh` updates an existing section in `AGENTS.md` on macOS too; the `awk` there refused the text and
  the installer stopped before the end.
- **Fleet ports:** new `fleet-slot.cjs` gives each issue a repeatable slot (`issue % 600`), a 20-port range (starting at
  `FLEET_PORT_START`, `/etc/parallel-delivery/port-start`, or `20000`; range `1024..53536`), and a database suffix
  (`_s<slot>`).
- **Fleet guide and settings:** new `skill/parallel-delivery/references/fleet.md` covers work servers, runners, setup,
  security, ports, troubleshooting, and stopping the fleet. `delivery.example.yml` adds the optional fleet settings
  block (default `fleet: off`); `SKILL.md` and `README.md` point to it. **To do when updating:** nothing, unless you
  turn the fleet on: then `references/fleet.md`.
- **Scripts:** new `work-on.cjs` claims an open story, creates or reopens its worktree (moving a local branch behind
  `origin` forward), runs `setup_command` once, prints the worktree path, and can open a `tmux` session with
  `--attach` (needs `tmux` 3.2+; exits `3` without it, keeping the worktree). It refuses a story that is closed,
  someone else's, the fleet's, or waiting for a decision; a bare or mirror clone, or one whose fetch rule writes to
  local branches; a `server-common`-only setup; and a branch in use elsewhere or one that has parted from `origin`.
  It never removes or resets anything.
- **Scripts:** new `fleet-server.cjs` checks a Linux work server (`check`, optional `--json`; warns on `tmux` older
  than 3.2, fails on a `gh` older than 2.48, and says what its capacity line does not count) and prints administrator
  commands for `user` and `runner` (check runners get their own user, `fleet-check`). It only prints commands, changes
  nothing itself, and never asks for a token. There is no `monitor` command yet.
- **Scripts:** pre-flight supports Antigravity (`agy`) with the built-in command `agy --mode auto --model {model} -p`,
  sign-in check `agy login --status` (fix: `agy login`), and model check via `agy models` before probing (also with
  `--quick`; if the list cannot be read or is empty, the probe decides). `usage` reports `unknown` for `agy` and
  `agy:<model>`.
- **Scripts:** `wait-and-merge` accepts `--no-check` (`-NoCheck`) for a project whose working-branch check runs
  elsewhere: it runs everything through the merge and overlap list, skips the lock, pull, database and `check_command`,
  works whatever branch the checkout is on, and exits `0`; nothing else merges or deploys until that check is green.
  It is refused with `--deploy` (`-Deploy`) before `gh` is called.
- **Hub:** save device sessions and project progress atomically (mode `0600`, throttled every 5 seconds on a monotonic
  clock, retried every 5 seconds while unsaved with one warning until a save succeeds, and flushed on clean stop) to
  `stateFile` (`--state-file`, default `hub-state.json` beside the config). `.gitignore` ignores `hub-state.json`,
  `hub-devices.json`, and their `.bad` and `.tmp` files; failed writes remove leftover `.tmp` files. Restored devices
  stay offline until heard from; revoked or expired devices, progress for projects without a token, and invalid saved
  entries are dropped and removed from the state file right away. Corrupt or unsupported state files are kept as
  `hub-state.json.bad` and the hub starts empty.
- **Hub:** new `add-progress <project>` command creates a progress-only bearer token (`list-devices` shows it,
  `revoke-device <project>` removes it). Project names for progress tokens are stored in lower case and matched
  case-insensitively by `add-progress` and `revoke-device` (device names keep matching exactly). Duplicate checks
  between a device name and a progress project name ignore case so one `revoke-device` can never remove both kinds.
  When run as root on Unix, registry writes use a random temporary file opened with `wx` and mode `0600`, read the
  owner and group with `lstatSync` (failing if an existing registry file is not a regular file), and apply them with
  `fchownSync` on the open descriptor before closing and renaming; any failure closes the descriptor and removes the
  temporary file.
  Registry files with valid JSON of the wrong shape fail at start with a clear message and are ignored (keeping the old
  registry and state, logging one line) during reload. Revoking a project's token drops its progress row when the
  registry is re-read (emitting `progress-remove` to open viewers) and removes it from the saved state file; unreadable
  registries drop nothing. `POST /api/progress` accepts exact story counts, `workingBranchGreen`, `lastMergeAt` and
  `lastDeployAt` (401/403 token isolation, 400 strict validation, 413 over 4096 bytes), sends progress in `/api/sessions`
  and the event stream, and shows a progress row above each project (including projects with no sessions).
- **Hub:** add `hub/deploy/agent-hub.service` and `hub/deploy/Caddyfile.example`, and expand `hub/README.md` with
  ordered server setup steps under "Run it on a server" (system user, paths, commands run as `agent-hub`) and the
  recommendation to set `historyHours` to `168` for a fleet project.

## 0.9.1 (22 December 2026)

- **Scripts:** new `release-check` (`.sh` and `.ps1`) lists pull requests and direct pushes on `working_branch` since
  `release_branch` touching `owner_review_paths` in `delivery.yml`, shows whether each has `owner_approved_label`
  (default `owner-approved`), and exits `1` until none wait for approval.
- **Scripts:** `wait-and-merge` checks the pull request's comments after its checks pass and refuses to merge when none
  starts with `Review: pass at <commit>` matching the head commit (full or at least 7 characters); set
  `review_record: off` in `delivery.yml` to skip this check.
- **Scripts:** `wait-and-merge` runs one working-branch check at a time per checkout: a second merge waits for the
  first one's pull and check (a lock file in the git directory holding the pull request, process and start time, let
  go even when the check fails, and only by the run that took it) and says `Waiting for the dev check of #N`, and when
  the lock looks stale. With the new `check_database_prefix` in `delivery.yml`, each check gets a database of its own,
  `<prefix>_<pr>`, handed over in `check_database_variable` and dropped by `check_database_drop_command` afterwards,
  passed or failed; no address is printed. A check the machine could not run (`spawn UNKNOWN` and the like,
  `check_machine_errors`) is reported as not checked, exit 4, instead of as failing.
- Route new jobs using local Claude and Codex usage and active limit hits. Pre-flight reports usage as advisory.
- Monitor shows local Codex and Claude usage, active limit hits, and reset times on rate-limited sessions.
- Monitor: background commands show live elapsed time, real progress when their output gives a count or percentage, and a note when they go quiet.
- Monitor redesign: Floor and Cards views with a robot per session, summary row, needs-you banner, readable detail panel, keyboard shortcuts, and a demo mode (`npm run demo`).
- **Secrets:** the monitor's redactor now catches real-format Anthropic and OpenAI project keys (with hyphens),
  GitLab, npm, Hugging Face and Google keys, private keys, Slack webhooks, `Authorization: Basic`, secrets passed as
  flags (`--password x`, `--api-key x`, `--with-token x`), `curl -u user:pass`, `mysql -pPASS` and credentials in any
  URL (passwords may contain `/`). `--author` and an `Authorization` header's scheme are kept. Redacting twice no
  longer leaves `[redacted]]]`. Pre-flight's own redaction of probe output uses the same rules.
- **Installers:** `install.ps1` no longer garbles non-ASCII text in `AGENTS.md` under Windows PowerShell 5.1. Both
  installers refuse an `AGENTS.md` whose markers are missing, doubled or out of order instead of deleting text, add the
  `.gitattributes` rule on its own line when the file has no final newline (and only once in a CRLF file), refuse a
  subfolder of a repository, and copy the new skill beside the old one before replacing it.
- **Scripts:** `wait-and-merge` waits at most `checks_timeout_minutes` (default 60) for checks, merges by
  `merge_method` (default `squash`), carries on when gh errors after GitHub has merged (a worktree still holding the
  branch), and reads a `delivery.yml` with Windows line endings correctly on Linux and macOS. On Linux its list of
  pull requests to bring up to date no longer reads `#8 , a.js` (gawk and mawk). `preflight` gives each
  tool's `--version` and sign-in check a time limit, never waits on a git credential prompt, and no longer stops under
  macOS's bash 3.2 when `agents:` is empty; a tool that hangs is stopped with everything it started, in Git Bash too.
  `preflight.ps1` run from your own pwsh puts git's credential settings back afterwards. `wait-and-merge` keeps waiting
  through a failed read of the checks (three in a row end it) and reads `checks_timeout_minutes: 08` as eight. The
  skill's PowerShell scripts state that they need PowerShell 7.
- **The skill** applies only in a project with a `delivery.yml` (or when asked to set it up), so installed for every
  project it leaves ordinary pull request reviews alone. It says where its scripts are once installed, and that a full
  pre-flight spends a little of each agent's allowance.
- **Repository:** MIT `LICENSE`, `SECURITY.md`, `.gitignore`, CI on Linux, macOS and Windows, executable bits on the
  `.sh` files, and a README with requirements and a first run. A monitor test that failed about one run in four no
  longer races the reporter, and its Windows-only path checks run only on Windows: the monitor's tests pass on Linux.

- `dev` is now the working branch: changes merge there by pull request, and `main` takes releases only.
- New `CONTRIBUTING.md`: one change per issue, branch and worktree; the areas that can be built in parallel; the
  shared files to claim; changes add to "Unreleased" here and leave `VERSION` to the release.

## 0.9.0 (7 December 2026)

- **Pre-flight** (`scripts/preflight.sh`, `scripts/preflight.ps1`): before stories start, checks the project (settings,
  git, GitHub sign-in and push access, labels, the check and deploy programs, the test server, the defect form, the
  monitor) and every agent tool and model taking part, for any tool, not only Codex. Each agent is checked for being
  installed and signed in, then runs a small real task in a throwaway worktree (git, node, a commit, `gh`, a dry-run
  push), so a sandbox that blocks commands or the network, an expired sign-in, a used-up allowance or a refused model
  shows before a story fails on it. Each problem comes with a fix for the user; the script changes nothing itself.
  `--quick` skips the real runs; `--run-check` also runs `setup_command` and `check_command` in a fresh worktree.
- `delivery.yml`: `agents` (tool or tool:model), `agent_command_<tool>` (how a tool runs unattended; required for a tool
  pre-flight does not know), `setup_command`, `preflight_timeout_seconds`.
- The skill runs pre-flight before the first story and when a session is blocked; only agents and models that passed
  get jobs, and unattended command-line jobs start with the same command pre-flight tested. New
  `references/preflight.md`.
- Unattended `claude` jobs started from the command line run with `--permission-mode auto` (Claude's own
  classifier-reviewed mode, not `bypassPermissions`): in `acceptEdits` mode Claude stops at the first shell command, so
  it could not run a story's check. Set `agent_command_claude` to choose another mode.

## 0.8.0 (7 December 2026)

- New: the team hub (`hub/`). One view-only dashboard of every developer's and device's shared sessions, grouped
  project → developer → device, live. Sign-in with one team password; a token per device; TLS required off the hub's
  own machine. A device silent for 3 minutes shows as offline.
- The agent monitor can report to team hubs (`report` in its config). A session is sent only when its repository's
  `origin` is listed for that hub by the developer and `delivery.yml` names the hub (`team_hub:`) in both the
  session's checkout and the main checkout. Subagents follow the session that started them.
- What is sent is an explicit allow-list of summary fields, redacted, with local paths rewritten (`<repo>`, `~`,
  `…/last/two`), the OS user name removed and session keys hashed. Transcripts, later prompts, final messages,
  background command output and file lists never leave the machine; a blocker's text can be the first line of a failed
  tool's error.
- Cards being sent are marked "shared" on the local dashboard; a hub that fails shows in the banner.
- `delivery.example.yml`: `team_hub:`. `references/monitoring.md`: "Team hub".
- Not built: sending messages to, or stopping, sessions from the hub.

## 0.7.0 (7 December 2026)

- The agent monitor shows background commands: Bash and PowerShell commands run with `run_in_background`, and Monitor
  watches. Each session's or subagent's card says how many are running (and how many failed) and lists up to three
  running ones with their age and last output line. Its detail lists them all with status, exit code and duration.
  The card's own status is unchanged by them, so a dev server left running does not keep a session "running".
- A command ends with its `<task-notification>`, or with the `[exited with code N]` / `[killed]` line at the end of
  its output file. A subagent's notifications arrive in its parent's transcript and are routed back to the subagent.
  A background test, lint or build run now reports its real result, read from its output file.
- Fixed: a background task's notification was counted as a new prompt (shown as "Prompt: <task-notification>…"),
  and starting a background test run recorded a bogus "test no errors reported" result.
- `references/monitoring.md`: the snapshot's `background` field.

## 0.6.0 (7 December 2026)

- The agent monitor shows Claude subagents. Each one (Agent tool, background or not, and workflow agents) gets its own
  card right after the session that started it, with its own status, branch, plan, tests and final message. It is named
  after the description it was started with. The parent's card says how many of its subagents are running. Before,
  builders started as background subagents did not appear at all.
- A subagent's status comes from its own transcript and the `.meta.json` beside it: finished when the meta file says
  so or it hands its result back, otherwise alive while its parent's process is. A stopped subagent reads as **ended**,
  not **failed**. Its PID is its parent's.
- **Show / Hide subagents** in the toolbar; `--no-subagents` (or `AMD_NO_SUBAGENTS=1`) stops tracking them.
- `references/monitoring.md`: the snapshot's `parentKey` and `subagent` fields.

## 0.5.1 (6 December 2026)

- `wait-and-merge` was run against real GitHub for the first time, on a scratch repository, both versions: merge and
  deploy, the overlap list, a branch that is only behind merging as it is, a red check, the release branch, a conflict,
  the working branch red after a merge (exit 3), an uncommitted change (exit 4), and the "Require branches to be up to
  date" rule refusing a branch that is behind, with the explanation, then merging it once brought up to date. All
  behaved as designed.
- Fixed: just after another merge, GitHub answers "UNKNOWN" for a few seconds before it knows whether a branch
  conflicts, and `wait-and-merge` went straight to the merge, so a conflict showed GitHub's refusal and "The merge
  failed" instead of the script's own message. It now waits up to 15 seconds for GitHub's answer.
- `references/merge-and-deploy.md`: an agent never uses `--admin`, which GitHub's refusal suggests, to merge past the
  working branch's protection.

## 0.5.0 (5 December 2026)

Choosing the agent and model for each job, for any agent tool (Claude Code, Codex, Gemini CLI, OpenCode, Cursor and
others), instead of one model for everything:

- New `references/choosing-models.md`: the coordinator chooses the agent tool, model and effort for every build,
  review and check, from what the tools offer today, and names them in the brief with a reason. Small checks get the
  everyday model at low effort; the most capable model is kept for hard reviews (security, permissions, migrations,
  `owner_reviews` areas). The skill names no model.
- When a model is refused, check that the tool is up to date first (with the user's yes to update); when a tool is out
  of credits or quota, the step moves to another tool or a fresh session and the pull request says so.
- `SKILL.md`, `references/parallel-sessions.md` ("Tools") and `references/review.md` point to it. "Tools" now covers
  agent tools other than Claude Code and Codex.

## 0.4.0 (5 December 2026)

Merging without bringing every branch up to date after each merge, which made every open pull request run its checks
again though nothing in it had changed:

- `wait-and-merge` merges a pull request on its own green checks, then names the open pull requests that change the
  same files (only those need updating), runs `check_command` on the working branch, and deploys only when that
  passes. It exits 3 when the working branch is red after the merge, and 4 when it could not check it and so did not
  deploy.
- A branch that is only behind merges as it is. When GitHub refuses one for being behind, it explains: the "Require
  branches to be up to date before merging" rule is what brings the reruns back, and turning it off is the user's
  choice.
- `SKILL.md`, `references/merge-and-deploy.md` and `references/parallel-sessions.md` say when a branch is brought up
  to date, and what to do when the working branch is red after a merge.
- When it cannot check the working branch (another branch or a detached HEAD in the main checkout, an uncommitted
  change to a tracked file, a pull that fails), it says which, and what to do by hand. Untracked files do not stop it.
- Fixed: `wait-and-merge.ps1` passed its `--json` field lists to `gh` as separate arguments, so `gh` refused its
  first call and it never merged anything since 0.1.0. The lists are quoted now.
- Tests for both versions of `wait-and-merge`, with a fake `gh`, in `tests/scripts/` (`npm test` there). Every `gh`
  call both scripts make was also run read-only against a public repository; no real merge has been run yet.

## 0.3.1 (5 December 2026)

- `install-tester.ps1`: when it downloads the skill, it reads `gh`'s output as UTF-8 and keeps the final newline, so
  Windows PowerShell 5.1 installs the same file as the bash installer.

## 0.3.0 (5 December 2026)

- A second skill, `log-defect`, for testers: they describe a problem to their own Claude Code or Codex, which reads
  the project's defect form from GitHub, asks for what is missing, keeps real data out, checks for an open duplicate,
  shows the draft and files the issue on their yes. It never fixes anything.
- `install-tester.ps1` and `install-tester.sh` install it on a tester's own computer from the project's copy, for
  Claude Code and Codex, with no clone; the project installers now install `log-defect` beside `parallel-delivery`.
- `templates/defect-form.yml`, the `defect_form` and `defect_guide` settings, stage 8 "Defects" in `SKILL.md`, and
  "Defects from testers" in `references/reporting.md` (set-up and triage). The tester message points to it.

## 0.2.0 (5 December 2026)

- The agent monitor joins the repository (`monitor/`): a read-only local dashboard of every Claude Code and Codex
  session on the machine. `install-monitor.ps1` and `install-monitor.sh` install it once per machine in
  `~/.agent-monitor`.
- The skill uses it: `references/monitoring.md` says how the person watches sessions and how the coordinating
  agent reads a `--once` snapshot (statuses only) before reports and merges, and keeps it private.
- `SKILL.md`: removing a story's worktree once its pull request is merged.

## 0.1.3 (5 December 2026)

- The installers say plainly when the project folder does not exist, with an example, instead of a raw error.

## 0.1.2 (5 December 2026)

From the first end-to-end test, a Codex review of the install in DataAccurly Field:

- `wait-and-merge` merges only the commit whose checks passed (`--match-head-commit`) and stops if a commit was
  pushed while it waited.
- `wait-and-merge` reads `gh pr checks` from a tagged answer, so a pending or failed check, or a failed `gh` call,
  can no longer be mistaken for green; the PowerShell version checks every external command's exit code.
- `delivery.example.yml`: the deploy command must fail when the deploy fails (no `| tail` at the end).

## 0.1.1 (5 December 2026)

- The installers warn when `.gitignore` hides `.claude/skills`, and say how to let it be committed.
- The bash installer keeps a Windows (CRLF) `AGENTS.md` CRLF on every line.

## 0.1.0 (5 December 2026)

First version, written from how DataAccurly Field reached its UAT: the playbook (`SKILL.md`), six reference pages,
six templates, the project settings example, `status` and `wait-and-merge` scripts in bash and PowerShell, and the
installers.
