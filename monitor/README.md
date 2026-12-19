# Agent Monitor

A local, **read-only** dashboard for watching parallel **Claude Code** and **Codex** sessions across
many Git worktrees and projects. It finds sessions on its own, tails their logs, and shows what each
one is doing live in a browser.

It lives outside every project repository and has **no dependencies** (Node 22+; developed on Node 24).

```powershell
node src/index.js            # then open http://127.0.0.1:4317
node src/index.js --once     # print a JSON snapshot and exit
npm test                     # no network, no real session data
```

## What you see

![The Floor view: a room per project, a desk and a robot per session, a needs-you banner above](../docs/images/monitor-floor.png)

**Floor** (the default) gives each project a room. Every session sits at a desk with a robot, a one-line speech
bubble ("Asking you", "Doing now", "What went wrong") and, when it has a plan, a progress bar. Idle and finished
sessions go on a shelf at the bottom of the room as small robots; click **show** to see them as desks. **Cards** is the
same sessions as a grouped list of cards (switch in the top right, or press `f` or `c`). Both have a summary row
(Needs you, Working, Failed, Idle, Finished: click one to filter), and a banner at the top that lists the sessions
waiting for you, each with an **Open session** button.

![Cards view](../docs/images/monitor-cards.png)

Orange robots are Claude Code, teal robots are Codex; small robots are helpers (subagents). The robot's pose says
what the session is doing, and the state is always written in words next to it too:

| Word | Pose |
|---|---|
| **Needs you** | waves one arm; a question is open or an edit/read looks like it is waiting for approval |
| **Working** | blinks and types with both arms |
| **Stuck** | still, eyes half-closed, orange body: a turn is open but the transcript has been silent for `--stall-minutes` |
| **Failed** | red body, crossed-out eyes (also shown as **Stopped** when the process died mid-turn) |
| **Idle** | faded, waiting for the next prompt |
| **Done** | smiling; the session finished or ended |

Motion stops when your system asks for reduced motion.

Click a desk or card (or focus it and press `Enter`) to open the detail panel with the full story:

![The detail panel on a failed session](../docs/images/monitor-panel.png)

Per session the panel shows what went wrong or what it is doing, the task, blockers, tests and checks, milestones,
the plan, changed files, and where it runs (project, worktree, branch, directory, PID), plus its subagents and
background commands.

**Keyboard**

| Key | Does |
|---|---|
| `/` | search sessions, branches and tasks |
| `j` / `k` (or the arrow keys on a desk or card) | move to the next / previous desk or card |
| `Enter` | open the focused session's panel |
| `Esc` | close the panel or the Filters menu, or clear the search |
| `f` / `c` | Floor view / Cards view |

**Try it without real sessions:** `npm run demo` (in `monitor/`) starts the monitor on made-up sessions of two
invented projects, `acme-shop` and `atlas-api`, on http://127.0.0.1:4398, and reads nothing of yours. See
`demo/README.md`.

Claude **subagents** (the Agent tool, background or not, and workflow agents) get an entry of their own, shown
with the session that started it and marked as a helper. The parent's card says how many of its
subagents are running, and its detail lists them; a subagent's detail links back to its parent. On the Floor they
sit as small helper robots by their parent's desk.

**Background commands** (Bash or PowerShell run with `run_in_background`, and Monitor watches) belong to the session or
subagent that started them. Its desk and card show up to two lines for the running ones, newest first, then "+N more".
Each line has the command's name, a live elapsed time, and then one of: a progress bar with its text, shown only when
the command's output prints a clear count or percentage (such as `45/120` or `60%`; never estimated); otherwise, once the
output file has not changed for `stallMinutes` (default 10), "no output for N min"; otherwise the latest output line.
Monitor watches never show the quiet note. The card also keeps the "N commands failed" tag when any exited non-zero in
the last hour. Open the detail panel for the full list under "Background commands", each with its status, exit code,
duration, start time and the same line. None of this changes the session's status: a long-running dev server does not
keep a desk or card "running", and a quiet command is information only.

Updates arrive over Server-Sent Events; the layout is responsive and follows light/dark mode.

### Limits

The **Limits** row shows 5-hour and weekly usage, local reset times, and the age of each reading. Usage is marked
**near limit** from 75% and **over limit** at `--usage-limit` (90% by default). An active hit is shown even if there
is no usage reading. When the reset is known, the session bubble and the **Blockers** line show it too.

Codex uses the last reading in the first transcript that has one among the 20 tracked transcripts most recently
modified. A reading taken before its window began stays unknown. A valid reading shows 0% after its window
resets. A reading with no valid reset becomes unknown after a full window. The demo includes a Codex window
near its limit, a Claude 5-hour hit, and an example tool marked **not tracked**. Usage readings and reset times
stay in the local monitor.

#### Set up Claude usage

The monitor reads `~/.agent-usage/claude.json` when available. To enable the snapshot, create the `.agent-usage`
directory under your home directory and set claude-hud's `display.externalUsageWritePath` to the absolute path
of `claude.json` in that directory. The same file works with [the skill's usage check](../skill/parallel-delivery/references/preflight.md#local-agent-usage).
Set `PARALLEL_DELIVERY_CLAUDE_USAGE_FILE` to read a different snapshot. The monitor checks the file on each discovery scan.

Without a readable snapshot, the row can still show a recent Claude 5-hour or session limit hit from a tracked
transcript. Model-specific weekly messages are excluded. When a Claude reset time is missing, the hit expires
five hours after the message.

List other tools by display name in `limitsOtherTools` in the JSON config, for example
`["OpenCode", "Cursor"]`. They appear as **not tracked**. The row stays hidden when neither agent has a
reading or active hit and the list is empty.

The raw `status` values in the API (`/api/sessions`) are: **running**, **waiting** (needs you: a question is open, or
an edit/read has been pending long enough to look like an approval prompt), **stalled** (a turn is open but the
transcript has been silent for `--stall-minutes`), **idle**, **completed**, **failed**, **interrupted** (process died
mid-turn) and **ended**. The page shows them as the words above, in this order of precedence:

| API status | Shown as |
|---|---|
| `failed` | Failed |
| `interrupted` | Failed (labelled **Stopped**) |
| `completed`, `ended` | Done |
| `waiting`, or any other live status with an open blocking blocker | Needs you |
| `running` | Working |
| `stalled` | Stuck |
| `idle` (and anything else) | Idle |

## Where the data comes from

| Agent | Discovery | Detail |
|---|---|---|
| Claude Code | `~/.claude/sessions/<pid>.json` (PID, name, busy/idle, start time) and `~/.claude/projects/*/<id>.jsonl`; transcripts with no registry entry (e.g. headless runs) are found by modification time | PID + `procStart` is checked against the live process table, so a reused PID is not mistaken for a live session |
| Claude subagents | `~/.claude/projects/*/<id>/subagents/agent-*.jsonl` and `…/subagents/workflows/<run>/agent-*.jsonl`, only for a tracked parent session `<id>` and only if the file moved within `--history-hours`. The `agent-*.meta.json` next to each gives its description (the card's name), type, and `finished` | A subagent has no process of its own: the PID shown is its parent's. It is finished once its meta file says so (or it called `SubagentHandback`, whose message is its final message), unless its transcript moved on afterwards because it was resumed; until then it is alive as long as the parent process is. A stopped subagent reads as **ended**, not failed; one whose parent exited mid-work reads as **interrupted** |
| Codex | `~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl` | Codex records no PID. A running `codex exec` process is matched to its rollout by start time and shown as `~pid` (**best effort**). Desktop/app-server threads have no process of their own, so their liveness is unknown and inferred from log activity |
| Background commands | In the transcript: the tool result "Command running in background with ID: …" (or "Monitor started (task …)"), then a `<task-notification>` with its status and exit code. A notification is not counted as a prompt. Claude Code delivers a subagent's notifications to its parent's transcript, so each is routed to whichever session or subagent started that task id. While one runs, the last 4 KB of its output file (named in the tool result, under Claude's temp folder) is read on each poll, read-only | Its last line is shown without colour codes and redacted. A command whose notification never reaches the transcript (common inside subagents) is ended by the `[exited with code N]` or `[killed]` line Claude writes at the end of its output file. When a test, lint or build command ends, the last 64 KB of its output give its test result. A running one in a session that has finished or exited reads as **no longer running** |
| Git | `.git/HEAD`, following a worktree's `.git` file and `commondir` | `git` is never run |
| Processes | Windows: one long-lived PowerShell helper answering WMI queries (~150 ms CPU per scan, every 15 s, plus a free `kill(pid, 0)` existence probe in between); elsewhere `ps` | Only used for liveness and Codex PID matching. Claude removes its registry file when a session exits, so a vanished entry whose PID is gone reads as dead (or *interrupted* if it died mid-turn) |

Derived fields: **tasks** (first prompt), **plan/milestones** (`TodoWrite`, `update_plan`; commits,
pushes, PRs, finished plan steps), **test results** (npm/node/pytest/jest/vitest/go/cargo/… commands, with
counts parsed from the output, falling back to exit status), **blockers** (permission denials, rate limits,
failed tool calls, open questions, failing tests, failed turns; they clear when the agent gets past them),
**completion** (turn end + process liveness).

Status deliberately combines three weak signals, because each lies sometimes: the agent's own
`busy/idle`, whether the process is alive, and how recently the transcript moved.

## Read-only guarantee

* Files are opened with `'r'` only; the source contains no filesystem write call (a test enforces this).
* It never runs `claude` or `codex`, never signals a process, never touches Claude's message pipes, and
  never opens Codex's live SQLite/WAL databases.
* Git state is read from files, so it cannot take an index lock in a worktree an agent is using.
* The HTTP API accepts `GET` only. Nothing in the UI can send input to or stop a session.
* A test runs the monitor over fixture trees and asserts every byte and mtime is unchanged afterwards.
* When reporting to a team hub is configured, it sends the summary fields listed under "Reporting to a team hub" for
  the sessions of shared projects to the configured hubs, and nothing else leaves the machine.

## Reporting to a team hub

A team can run one hub (`hub/` in this repository) that shows every developer's and device's sessions together. The
monitor sends to it only when its config file has a `report` block, and only sessions of projects that are shared:

```json
{
  "report": {
    "hubs": [
      { "url": "https://hub.example.com", "tokenEnv": "AMD_HUB_TOKEN", "projects": ["github.com/org/app"] }
    ]
  }
}
```

* **Both sides must agree.** A session is sent only if its repository's `origin` (as `host/owner/repo`) is in that
  hub's `projects`, and `delivery.yml` names the same hub (`team_hub: https://hub.example.com`) in the session's own
  checkout and in the main checkout. A subagent is sent only if the session that started it is, under that session's
  project. Folders that are not git repositories, or have no `origin`, are never sent.
* **What is sent:** agent, name, first task, status and reason, blocked, project, worktree, branch, model, kind,
  subagent type, start and last activity times, current activity text, plan (up to 30 items), the last 6 milestones,
  the last test result, up to 6 open blockers, token counts and background command counts. Session keys are hashed.
* **What never is:** local paths, the PID, later prompts, final messages, the timeline, changed files, the output of
  background commands, the detail view. Every text sent goes through the redactor below, and paths in it are rewritten
  (`<repo>`, `~`, `…/last/two`); the OS user name becomes `<user>`. Redaction is pattern matching: a secret in a form
  it does not know can still be sent inside a command or an error line.
* **Be aware:** a blocker's text, and the status reason while a blocker is open, is the first line of a failed tool's
  error (up to 240 characters). The test result's summary and command are sent too. Paths under your home folder keep
  their folder names after `~`, so text can name other folders there.
* `token` (or `tokenEnv`, the name of an environment variable holding it) comes from the hub's `add-device`. The hub
  must use `https://` (plain `http://` only for a hub on this machine).
* Cards being sent are marked **shared**; a hub that cannot be reached or refuses the token shows in the banner.
  Sending never slows the dashboard: one request per hub at a time, full snapshot every 60 s, backing off up to
  5 minutes when the hub fails.

## Security

Transcripts contain whatever the agent saw, including `.env` files and tokens.

* Binds to `127.0.0.1` only; a non-loopback `--host` is refused unless you pass `--allow-remote`.
* Requests whose `Host` is not a loopback name get `403` (DNS-rebinding guard); no CORS headers.
* Strict CSP (`default-src 'none'`, scripts/styles from self); the UI renders with `textContent`, never `innerHTML`.
* Everything extracted from logs is truncated and run through a redactor (API keys and tokens in the common formats
  of Anthropic, OpenAI, GitHub, GitLab, npm, Hugging Face, Google, AWS, Slack and Stripe; private keys; JWTs;
  `Authorization` headers; `password=`/`token=` pairs and `--password`/`--api-key`-style flags; `curl -u`, `mysql -p`
  and credentials in URLs) before it is stored or served. Redaction is
  best-effort pattern matching, not a guarantee: treat the dashboard as sensitive.

## Configuration

Flags, environment variables, or `agent-monitor.config.json` (in that order of precedence).

| Flag | Env | Default |
|---|---|---|
| `--port` | `AMD_PORT` | `4317` |
| `--host` | `AMD_HOST` | `127.0.0.1` |
| `--claude-home` | `AMD_CLAUDE_HOME` | `~/.claude` |
| `--codex-home` | `AMD_CODEX_HOME` | `~/.codex` |
| `--history-hours` | `AMD_HISTORY_HOURS` | `24` (older sessions are not tracked) |
| `--stall-minutes` | `AMD_STALL_MINUTES` | `10` |
| `--usage-limit` | `AMD_USAGE_LIMIT` | `90` (whole percentages from 50 through 100) |
| `--no-claude`, `--no-codex` | `AMD_DISABLE_CLAUDE/CODEX` | both on |
| `--no-subagents` | `AMD_NO_SUBAGENTS` | subagents on |

Config-file only: `pollMs`, `idlePollMs`, `discoverMs`, `processMs`, `approvalHintSeconds`, `initialWindowMB`.

Very large transcripts are not read whole: the first 256 KB (for the original task) and the last
`initialWindowMB` (default 8) are parsed, and appended bytes are read incrementally after that.

## Layout

```
src/index.js          CLI
src/store.js          tracked sessions; discover / tail / process-scan clocks; emits upsert/remove
src/server.js         HTTP, SSE, static files, security headers
src/adapters/         claude.js, codex.js — log records → common session state
src/session.js        session state, tool lifecycle, blockers/tests/milestones, status derivation
src/limits.js         local usage windows and rate-limit hit parsing
src/{tail,git,procs,plan,testparse,util,config}.js
public/               index.html, app.js, ui.js, panel.js, style.css, shared/ (view logic, robot, tokens); no build step
demo/                 made-up sessions for `npm run demo`
test/                 node:test suites over synthetic fixtures
```

API: `GET /api/sessions`, `GET /api/sessions/<key>`, `GET /api/events` (SSE: `snapshot`, `session`, `remove`, `meta`, `limits`), `GET /api/health`.

## Known limits

* Codex PIDs are heuristic; Codex desktop sessions have no per-session process, so "running" there is inferred from log activity.
* "Waiting for approval" is a hint (a quick tool pending too long), not a fact: the logs do not record approval prompts.
* The log formats are those of the installed Claude Code 2.1.x and Codex 0.15x–0.17x. They are undocumented, so
  unknown record types are ignored rather than fatal; a format change degrades fields, not the whole dashboard.
* A subagent started more than `--history-hours` ago that is still running but has written nothing since is not shown.
* A background command started before the part of a very large transcript that was read is not shown: its notification has no start to attach to.
* The card's "N commands failed" counts the last hour; the detail lists every failure in the history window.
* Tested against Windows. The `ps` path for macOS/Linux is implemented but has only been unit-tested (etime parsing).
* Headless Claude runs (`claude -p`) were not available to observe. They are discovered through their transcript like any other, but get no PID unless the command line names the session id, and their liveness is inferred from log activity.
* Codex PID matching was verified against real process start times and unit tests, not against a live `codex exec` run during development.

## Next (not built)

Controls (stop/message a session) are intentionally out of scope for this read-only phase, locally and on the team hub.
