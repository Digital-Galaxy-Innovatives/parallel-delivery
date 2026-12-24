# Pre-flight: is everything ready before stories start?

`scripts/preflight.sh` (bash) and `scripts/preflight.ps1` (PowerShell 7) check the project and every agent tool and
model taking part, and say what to fix. They report only: they never install, update, sign in, change a setting or
push. They are in this skill's `scripts/` folder; run one with the project root as the working directory.

## When to run it

- Before the first story of a delivery run.
- When a session is blocked or fails in a way that looks like the tool, not the story.
- When a tool or model joins the run (`agents:` in `delivery.yml`).
- After the user fixed something it reported, to confirm.

## Options

| bash | PowerShell | What it does |
|---|---|---|
| `--quick` | `-Quick` | skips the probe runs: only installed and signed-in checks for each agent (for agy with a model it also reads the model list), no allowance spent |
| `--agent X` | `-Agent X` | checks only this agent (`tool` or `tool:model`), listed in `agents:` or not |
| `--run-check` | `-RunCheck` | also runs `setup_command` then `check_command` in a fresh worktree of the working branch |
| `--help` | `-Help` | the usage |

Exit code 0 means ready (no FAIL line), 1 not ready.

## What it checks

1. **settings**: `delivery.yml` exists and fills the settings the scripts need; example values left in are a WARN.
   Settings are read as `key:` exactly: a line that has a setting of this skill's scripts (also of `fleet-pass`,
   `work-on` and `fleet-server`, whether the project uses them or not), or a label name under `labels:`, in other letter
   case or with a space before the colon (`Review_Record:`, `fleet :`) is a FAIL with its line number and the right
   spelling. `agent_command_<tool>` is looked at with its agent.
2. **git**: `origin` answers and has the working branch.
3. **github**: `gh` is installed, signed in, and can push to the repository.
4. **labels**: the board's labels exist (WARN, with the `gh label create` lines).
5. **check**: `check_command`'s program is installed (with `--run-check`, the check itself passes in a fresh worktree).
6. **server**: `health_url` answers 200, and `deploy_command`'s program is installed.
7. **defects**: the defect form named in `defect_form` is in the repository (WARN).
8. **monitor**: the agent monitor is installed (WARN).
9. **agent `<tool[:model]>`**, for each item in `agents:`: the tool is installed, signed in, and passes the probe.

## Local agent usage

Run `scripts/usage.sh` (Bash) or `scripts/usage.ps1` (PowerShell 7) from the project before assigning a job.
Each line starts with the configured agent label and a status token. The remaining fields show the 5-hour and weekly readings, reset times in UTC, and the reading
or limit-hit age when available.

| Token | Meaning |
|---|---|
| `ok` | Both windows are known and below `usage_limit`. |
| `over` | Either window meets or exceeds `usage_limit`, or a limit hit is still active. |
| `unknown` | Neither window is over and at least one window is unavailable. Gemini, OpenCode, and other tools without a local reader also use this token. |

The exit code is **0** for a completed report, including `over` and `unknown` results, and **1** if the script
cannot read `delivery.yml`, the key `usage_limit` or `agents` is misspelt there (`agents :`), or the invocation is
invalid. The default `usage_limit` is **90**, with whole percentages from 50 to 100 accepted. At 100, early switching is off and actual exhaustion still applies.

The scripts look at Codex session files modified in the last seven days, and Claude transcripts modified in the last
five hours that mention a limit hit. Codex's reading is the last `rate_limits`
object in the first of the 20 newest eligible session files that has one. Missing or null windows are unknown.
A window whose reset has passed counts as zero. A reading taken before that window began is discarded.
Without a valid reset time, a window becomes `unknown` once its full length has elapsed since the reading.
The scripts count only 5-hour and session limit messages in Claude's transcripts. They read the reset as local time
using the computer's current UTC offset. When the time cannot be read, the hit lasts five hours from the message.
Weekly limits can be per model, and the message names no model. Weekly usage comes from the harness or the usage file.

For Claude, the coordinator uses harness-reported usage when available, such as Claude desktop's `get_usage`.
Terminal sessions can configure claude-hud's `display.externalUsageWritePath` to the full path for
`~/.agent-usage/claude.json`, with the user's approval. The file should contain `updated_at`, `five_hour` and
`seven_day`, with `used_percentage` and `resets_at` in each window. The timestamps are ISO 8601.
Pre-flight prints the usage lines and warns if the Claude file is missing, unreadable, or at least five hours old.
The warning is advisory and a usable weekly reading still applies. Usage statuses and reader errors never add a
pre-flight FAIL. Pre-flight's full probe retains its own readiness checks.

Both readers accept the following environment overrides.

| Variable | Default |
|---|---|
| `PARALLEL_DELIVERY_CODEX_HOME` | `CODEX_HOME` if set, otherwise `~/.codex` |
| `PARALLEL_DELIVERY_CLAUDE_PROJECTS` | `~/.claude/projects` |
| `PARALLEL_DELIVERY_CLAUDE_USAGE_FILE` | `~/.agent-usage/claude.json` |
| `PARALLEL_DELIVERY_USAGE_NOW` | Current Unix time in whole seconds |

## The probe

For each agent and model, pre-flight makes a throwaway worktree beside the project
(`<repo>-preflight-<tool-model>`, on a local branch `preflight/<tool-model>`, from `origin/<working branch>`), and runs
the tool there unattended, the way a story's job would run, with a short task: run `git status` and `node --version`,
create and commit a file, run `git ls-remote origin` and `gh auth status`, try `git push --dry-run`, and answer
`PREFLIGHT-OK`. It passes only when the tool answers `PREFLIGHT-OK`, exits 0, and the committed file is really there.
The worktree and branch are removed afterwards, also after a failure or a time-out, and a leftover from an earlier run
is removed first (a folder of that name that is not a worktree is left alone and reported).

Each probe spends a little of that tool's allowance. A probe that takes longer than `preflight_timeout_seconds`
(default 180) is stopped with everything it started.

## Reading the report

```
OK   git: origin answers and has dev
WARN labels: missing on the repository: needs-decision
       fix: gh label create needs-decision
FAIL agent codex:gpt-5.5: the tool's sandbox blocks running commands
       fix: use the tool's documented sandbox setting for this machine (your choice; never a bypass option), then set agent_command_codex
       | exec error: CreateProcessAsUserW failed: 5 (Access is denied.)
Not ready: 1 problem. Agents that passed: claude, gemini.
```

- A FAIL on any line other than `agent …` stops the delivery run until it is fixed.
- An agent or model that FAILs gets no jobs until it passes; the others carry on. Choose models only from "Agents that
  passed" (`choosing-models.md`).
- The `|` lines are the last lines of the tool's own output, with keys, tokens and passwords redacted.
- Tell the user each fix in plain words. Never apply one that needs their yes (installing, updating, signing in,
  changing a tool's sandbox or settings): they do it, or you do it once they say yes.

## Why a probe failed

The first match wins, over the tool's output:

| Report says | What it means | What to tell the user |
|---|---|---|
| `no answer within N s` | the tool did not finish in time; it may be waiting for a question or a sign-in | run the tool by hand once to see what it asks; raise `preflight_timeout_seconds` if it is only slow |
| `not signed in` | the tool's sign-in expired or was never done | the sign-in command shown, for them to run |
| `out of allowance` | credits, quota, usage or rate limit reached | wait for the reset, or give its jobs to an agent that passed |
| `model refused` | the tool does not offer that model (any more) | choose another model, or update the tool with their yes |
| `the tool's permission mode stops it running commands` | the tool asked for approval nobody can give in an unattended run | a permission mode that runs commands unattended, in `agent_command_<tool>`, if they choose; never a bypass option |
| `the tool's sandbox cannot write the repository's .git folder` | a worktree keeps its git data in the main repository's `.git` folder, outside the worktree, so the tool cannot commit; story jobs in worktrees fail the same way | let the sandbox write that folder, if they choose (for codex: `--add-dir <repo>/.git`) |
| `the tool's sandbox blocks the network` | the tool runs commands but cannot reach GitHub | allow network in the tool's own sandbox setting, if they choose (for codex: `-c sandbox_workspace_write.network_access=true`), then set `agent_command_<tool>` |
| `the tool's sandbox blocks running commands` | the tool cannot run git or other programs (common on Windows) | use the tool's documented sandbox setting for this machine, if they choose, then set `agent_command_<tool>`; never a bypass option |
| `the probe did not finish its steps` | the tool exited without doing the whole task (no file, no commit, or no `PREFLIGHT-OK`) | read the output lines; try another model, or run it by hand |
| `the probe failed` | anything else | read the output lines |

## Claude Code desktop sessions and subagents

The probe tests the `claude` command-line tool. Desktop sessions and subagents share its sign-in, allowance and models,
but not the app's permission settings. So a `claude` FAIL on sign-in, allowance or a model bars desktop sessions and
subagents too; a FAIL on permissions or the sandbox bars only jobs started from the command line.

## Adding a tool, or changing how one runs

Built-in commands for the known tools (no bypass option in any of them):

| Tool | Unattended run | Signed-in check | Sign-in |
|---|---|---|---|
| agy | `agy --mode auto --model {model} -p` | `agy login --status` | `agy login` |
| claude | `claude -p --permission-mode auto --model {model}` | `claude auth status` | `claude auth login` |
| codex | `codex exec --sandbox workspace-write -m {model}` | `codex login status` | `codex login` |
| gemini | `gemini --approval-mode auto_edit -m {model} -p` | (the probe) | run `gemini` and sign in |
| opencode | `opencode run -m {model}` | `opencode providers list` | `opencode auth login` |

A line `agent_command_<tool>: <command>` in `delivery.yml` replaces the built-in command for a known tool, and is
required for any other tool (without it the report says `unknown tool`). The coordinator starts unattended
command-line jobs with the same command, so what pre-flight tested is what runs.

Command rules:

- The command is split on spaces; quotes are not supported.
- `{model}` is replaced by the model from `agents:` (`codex:gpt-5.5` → `gpt-5.5`; a model may contain `/` or `:`).
  `{effort}` is filled from the brief for real jobs; the probe never sets one.
- With no value, a word holding `{model}` or `{effort}` is dropped, and when the word was exactly `{model}` or
  `{effort}`, the option just before it (`-m`, `--model`, `--effort`) is dropped too.
- The task is passed as the last argument.

Example: `agent_command_mytool: mytool go --model {model} --effort {effort}` with `agents: mytool:m1` runs
`mytool go --model m1 "<task>"` for the probe.

## Tested on the real tools (7 December 2026, Windows 11)

Both scripts were run with `--agent` for each tool from a real project; the probe worktrees and branches were gone
afterwards and the project was unchanged.

| Tool and version | Result | Notes |
|---|---|---|
| agy 1.6.3 | passed (23 December 2026, Windows 11; the built-in command was run by hand, not through the two scripts) | `-p` must come last; with `-p` first it reads `--mode` as the prompt. When the item names a model, `agy models` is checked before probing |
| claude 2.1.327 | passed (bash and PowerShell, about 45 to 70 s) | in `acceptEdits` mode it stopped at the first shell command ("This command requires approval"), so the built-in command uses `auto`; where auto mode is not offered, the probe fails with the tool's own message |
| codex-cli 0.174.0 | FAIL, a real limit of its `workspace-write` sandbox on Windows | runs differed: Windows refused to start PowerShell inside the sandbox (`CreateProcessAsUserW failed: 5`), or commands ran but `git add` could not write the worktree's `index.lock` in the main repository's `.git`, the network went through a blocking proxy, and `gh` could not read its stored sign-in. Settings the user may choose, not run here: `--add-dir <repo>/.git` and `-c sandbox_workspace_write.network_access=true` in `agent_command_codex` |
| gemini 0.59.0 | FAIL, a real account limit; its built-in command is **unverified** (the run never reached the shell steps, so it is not known whether `--approval-mode auto_edit` lets it run them) | Google answered that this client is no longer supported for the free "Gemini Code Assist for individuals" tier. Headless runs also need the folder trusted (`--skip-trust` or `GEMINI_CLI_TRUST_WORKSPACE=true`): the user's choice, not in the built-in command |
| opencode 1.18.32 | passed (bash and PowerShell, 100 to 160 s on a busy machine) | its `--auto` option is labelled dangerous by the tool itself and is not used |

## Settings it reads

```yaml
agents: claude, codex:gpt-5.5, gemini            # tool or tool:model; a tool may be listed once per model
agent_command_codex: codex exec --sandbox workspace-write -m {model}
setup_command: npm ci                            # run in a fresh worktree before check_command
preflight_timeout_seconds: 180
```
