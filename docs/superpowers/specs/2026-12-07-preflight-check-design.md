# Pre-flight readiness check (design)

Date: 7 December 2026. Size: project. Target version: the next minor after what `main` holds when it merges (0.7.0 if
the monitor's pull request #6 has not merged yet, 0.8.0 if it has).

## Why

Stories stopped in the middle of unattended runs for reasons that were true before they started:

- Codex's Windows sandbox refused to start processes ("CreateProcessAsUserW failed: 5 (Access is denied.)");
- a Codex workspace was out of credits;
- a model was refused by an old tool version.

Each cost a builder session, a coordinator rescue and rework. A check run before the work starts would have found all
three in a minute. The user wants it for every agent tool and model taking part in the project, not only Codex.

## Goals

- One command, `scripts/preflight` (`preflight.ps1` and `preflight.sh`), tells the coordinator and the person whether
  the project and every participating agent tool and model are ready, and what to do about each problem.
- It catches what only shows when a tool really works: sign-in, credits, a refused model, sandbox and permission
  blocks. It does so with a small real run of each agent in a throwaway worktree.
- A clear answer: exit 0 ready, exit 1 something must be fixed first. Warnings do not fail it.
- Works for any agent tool: Claude Code, Codex, Gemini CLI and OpenCode out of the box, any other through a command in
  `delivery.yml`.
- The SKILL tells the coordinator to run it before starting stories and to give jobs only to agents that passed.

## Non-goals

- Fixing problems. It reports each with a suggested fix; installing, updating, signing in and changing settings need
  the user's yes (guardrails) and are done by them or with their yes, not by the script.
- Usage-limit tracking and moving queued work between agents (a later feature). Running out of credits is caught only
  as far as the probe run fails on it.
- Checking Claude Code desktop sessions and subagents started from the app: the probe tests the `claude`
  command-line tool, which shares the sign-in, allowance and models but not the app's permission settings. A `claude`
  FAIL on sign-in, allowance or a model bars desktop sessions and subagents too; a FAIL on permissions or sandbox bars
  only jobs started from the command line. The report says so. (Builder's call, settled in the design.)
- Running the full `check_command` by default (minutes long). An option runs it.
- Testing the package registry (npm, pip and the like) from inside each tool: the probe proves network access to
  GitHub; a registry behind a proxy or allow-list is not covered.

## Anti-goals

- Spending real allowance in the test suite: tests use fake agent tools.
- Printing a secret: no token, key, `.env` content or credential file is read or printed. Tool output shown in the
  report is the last few lines, after redaction of anything that looks like a key or token.
- Touching the user's working tree, branches or remote: the probe works in a temporary worktree outside the project
  and removes it (and its branch, which is never pushed) afterwards, even when a probe fails.
- Weakening a tool's sandbox to make the probe pass. The probe uses exactly the command the real jobs use.

## Approaches

- **A. Two scripts, PowerShell and sh, like `status` and `wait-and-merge` (chosen by the user).** Same way to run and
  configure as the existing scripts, works where only git and gh are installed, tested with the existing harness and
  fake tools. Cost: every check written twice and kept in step.
- B. One Node script. One implementation, but the skill does not require Node today; a machine without it could not
  run the check.
- C. A checklist in SKILL.md with no script. Nothing to build, but results vary from run to run and nothing gives a
  dependable yes or no.

## The design

### Settings in `delivery.yml`

New lines (one line each, like the others, so the scripts can read them with a plain text search):

```yaml
# Agent tools that take part in this project, optionally with the models the coordinator will use:
# tool or tool:model, comma-separated. Known tools: claude, codex, gemini, opencode; any other needs agent_command_<tool>.
agents: claude, codex:gpt-5.5, codex:gpt-5.5-mini

# How the coordinator starts each tool for an unattended job; pre-flight runs exactly this. Optional for known tools.
# The prompt is appended as the last argument; {model} and {effort} are replaced, or their option is dropped when
# the job names none.
agent_command_codex: codex exec --sandbox workspace-write -m {model} -c model_reasoning_effort={effort}

# Optional: what a fresh worktree needs before check_command can run (for example npm ci). Used by --run-check, and
# named in every story's brief.
setup_command: npm ci
```

- `agents` missing or empty: the project checks still run, and the report fails with "no agents listed" and the line
  to add.
- A tool listed twice with different models is probed once per model (a model refusal is per model).
- `agent_command_<tool>` overrides the built-in command for a known tool and is required for an unknown one.
- `parallel-sessions.md` (the brief) says the coordinator starts unattended command-line jobs with that same command,
  so what pre-flight tested is what runs. Claude Code jobs started as desktop sessions or subagents are unchanged.
- Effort: `{effort}` is filled from the brief. Pre-flight probes each tool and model once, without an effort option:
  a tool refuses a model far more often than an effort level. (Builder's call, settled in the design.)

### Built-in commands for known tools

The builder confirms each against the tool's current `--help` and records the version it checked. Starting points
from the versions on the user's machine (Claude Code 2.1.327, codex-cli 0.174.0, Gemini CLI 0.59.0, OpenCode 1.18.32):

| Tool | Installed and version | Signed in (no allowance used) | Unattended run (prompt appended) | Model option |
|---|---|---|---|---|
| claude | `claude --version` | `claude auth status` (JSON, `loggedIn`) | `claude -p` with a permission mode that lets it run the probe's two commands and write one file | `--model` |
| codex | `codex --version` | `codex login status` | `codex exec --sandbox workspace-write` | `-m` |
| gemini | `gemini --version` | none: the probe decides | `gemini --approval-mode auto_edit -p` (or what lets it run the two commands) | `-m` |
| opencode | `opencode --version` | `opencode providers list` has at least one credential | `opencode run` | `-m provider/model` |

### What it checks

Each check prints one line: `OK`, `WARN` or `FAIL`, the area, what was found, and for WARN/FAIL the fix.

Project (no allowance used):

1. `delivery.yml` exists, and the keys the scripts need are filled (`working_branch`, `release_branch`,
   `check_command`, `merge_working_branch_by`); values still equal to the example's placeholders (`My Project`,
   `test.example.com`) are a WARN.
2. git: inside a repository; `origin` answers and has the working branch (`git ls-remote`).
3. gh: installed, signed in (`gh auth status`), can read the repository, and the user can push
   (`viewerPermission` is WRITE, MAINTAIN or ADMIN). FAIL otherwise.
4. The labels in `delivery.yml` exist on the repository (WARN with the `gh label create` line when missing).
5. `check_command`: its first program is on PATH (FAIL if not). With `--run-check`, it runs `setup_command` (if set)
   and then `check_command` in a fresh worktree of the working branch, and FAILs on a non-zero exit; without
   `setup_command` a failure is reported with the hint that a fresh worktree may need one.
6. Test server, when set: `health_url` answers 200 (FAIL otherwise); `deploy_command`'s first program is on PATH.
7. `defect_form`, when set, exists in the repository (WARN).
8. The agent monitor is installed (`~/.agent-monitor/src/index.js`; WARN with the install line).

Each agent tool, and each listed model:

1. Installed: the command is on PATH and answers its version (FAIL with how to install).
2. Signed in, where the tool can say so without a run (FAIL with the sign-in command for the user to run).
3. The probe (skipped with `--quick`, which says so in the report): in a temporary worktree cut from
   `origin/<working_branch>`, placed where story worktrees go (`../<repo>-preflight-<tool>`, so a tool's folder trust
   and sandbox see the same kind of path as a real story; one worktree per probe), run the tool's unattended command with this prompt:

   > In this folder: run `git status --short` and `node --version` (if `node` is missing, run `git --version`). Create
   > a file named `preflight-probe.txt` containing `OK` and commit it with the message `preflight probe`. Run
   > `git ls-remote origin` and `gh auth status`. Run `git push --dry-run origin HEAD:refs/heads/<probe branch>`.
   > Then reply with exactly `PREFLIGHT-OK` and nothing else; if any step failed, reply `PREFLIGHT-FAILED` and the
   > step's error instead.

   This is what a real story needs from inside the tool's sandbox: run commands, write and commit files, reach the
   remote over the network, use GitHub's sign-in, and have push access. `--dry-run` checks the push without changing
   anything on GitHub; the commit stays on the probe's local branch, which is deleted with its worktree.

   It passes when the command exits 0 within the time limit, its output contains `PREFLIGHT-OK`, the file exists with
   `OK`, and the probe branch has one new commit. If a tool can do all of this only in a mode that turns off its
   sandbox or approvals, the probe FAILs and says so: running that tool that way (for example inside a container) is
   the user's decision, never the script's. On failure the report names the likely cause from the output, then shows its last 10 lines (redacted):

   | Output contains | Reported cause | Suggested fix |
   |---|---|---|
   | could not resolve host, network, connection refused (from `ls-remote`, `gh` or the push) | the tool's sandbox blocks the network | the tool's documented network setting, chosen by the user |
| access is denied, CreateProcess, sandbox, operation not permitted | the tool's sandbox blocks running commands | the tool's documented sandbox setting for this machine, chosen by the user; never the bypass options |
   | not logged in, login, unauthorized, 401 | not signed in | the tool's sign-in command, for the user to run |
   | credits, quota, usage limit, rate limit, 429 | out of allowance | wait for the reset or use another tool; the report says which tools passed |
   | model … not found / not supported / does not exist | model refused | update the tool (with the user's yes), or choose another model |
   | the time limit passed | no answer in time | rerun with `--agent <tool>`; check the tool interactively |
   | anything else | the probe failed | the shown lines |

   Probes run one after another (simpler in both shells, and keeps a slow tool's output apart). The time limit is
   `preflight_timeout_seconds` in `delivery.yml`, default 180.

### Running it

```
scripts/preflight.sh [--quick] [--agent <tool or tool:model>] [--run-check]
scripts/preflight.ps1 [-Quick] [-Agent <tool or tool:model>] [-RunCheck]
```

- Exit 0: no FAIL. Exit 1: at least one FAIL. The last line sums up: "Ready", or "Not ready: N problems", and which
  agents passed (so the coordinator can still use those).
- The report goes to standard output only; nothing is written in the project.

### In the skill

- `SKILL.md`: a short section before the stages: run `scripts/preflight` before starting stories in a delivery run,
  again when a session is blocked or a new tool or model joins, and after the user fixes something. A FAIL in the
  project stops the run; an agent that FAILs gets no jobs until it passes again, and the coordinator tells the user the
  fix. Keep it to a few lines; details in a reference.
- New `references/preflight.md`: what it checks, how to read the report, what the coordinator may fix itself (nothing
  that needs a yes: it tells the user) and how to add an unknown tool.
- `references/choosing-models.md`: choose only from agents and models that passed pre-flight in this run.
- `references/parallel-sessions.md`: the brief starts unattended jobs with the tool's `agent_command_<tool>` or
  built-in command, the one pre-flight tested.
- `delivery.example.yml`: `agents`, an `agent_command_<tool>` example and `preflight_timeout_seconds`, commented.
- `README.md` and `CHANGELOG.md`; `VERSION` per the target above.

### Tests

In `tests/scripts/`, with the existing harness style (throwaway project and remote, fake `gh`), both scripts:

- fake agent tools on PATH (small Node programs with a wrapper each, like the fake `gh`) that can: succeed; print
  "Access is denied" and exit 1; say not logged in; say out of credits; refuse a model; hang past a short time limit;
  exit 0 without writing the file.
- each project check's OK and FAIL paths (missing `delivery.yml`, no push permission, missing label, check program
  missing, health URL down using a local HTTP server).
- `--quick` runs no agent; `--agent` runs one; exit codes; the temporary worktree and branch are gone afterwards, even
  after a failing or hanging probe; the project's files, branches and remote are unchanged.
- the two scripts give the same results for the same scenario.

## Decided

- Two scripts (PowerShell and sh), chosen by the user.
- A real probe run per agent tool and model by default; `--quick` skips it.
- The probe tests what a real story needs (commands, a commit, network to the remote, GitHub sign-in, push access by
  dry run), chosen by the user.
- Every participating agent tool and model, not only Codex.
- It reports and suggests; it never installs, updates, signs in or changes a setting.

## Left to the builder

- The exact unattended command and permission option for each known tool, confirmed against its `--help`.
- The exact wording of the report lines and the patterns for the likely causes, from real error texts where they can
  be found (the agent monitor's transcripts hold several).
- How the hanging probe is stopped in each shell, as long as its whole process tree goes.
