# Usage-aware agent routing in parallel-delivery: design

Status: approved, 2026-12-13. This is a short design.

## Why

Today a delivery run notices a usage limit only after an agent hits it: the step stops, and `references/choosing-models.md`
says to hand the job to another tool. Work already sent to a nearly-exhausted agent stalls halfway, and the user waits
for a reset.

The goal is to keep a run moving at full speed when one subscription runs low. An agent close to its limit gets no new
jobs. If the coordinating session itself is the one running low, it only coordinates until its window resets. Nothing
waits for a reset while another agent has room.

## Scope

- **In:**
  - the skill's coordinator rules;
  - a new usage script;
  - a `delivery.yml` setting;
  - the docs.

  It covers Claude Code and Codex, the two tools whose usage can be read locally.
- **Out:**
  - Gemini CLI and OpenCode: their usage is "unknown", so they are judged only by the existing limit-hit rule;
  - any account login or network call;
  - the monitor's limits row, a separate change;
  - handing the coordinator role itself to another tool.

## Approaches

1. **Read local usage records, and check before every job (chosen).**
   - **Codex:** it writes `rate_limits` (5-hour and weekly `used_percent` and `resets_at`) into its session files on
     every turn.
   - **Claude Code:** it sends `rate_limits` only to the status-line command. The user's claude-hud status line can save
     them to a file (`display.externalUsageWritePath`).

   A small script reads both, and the coordinator checks it before assigning each job.
2. **React only when a limit is hit.** This needs no setup, but it gives no early warning, which is the point of the
   request. It stays as the fallback for agents whose usage is unknown.
3. **Ask each provider's account API.** Rejected: it needs the user's credentials and network calls, and it breaks the
   skill's local, read-only design.

## Design

### Where Claude's usage comes from

Amended 2026-12-13, after approval, with three findings (marked "Amended").

- **Amended: the harness, first.** When the coordinator runs where its harness reports plan usage, it uses that
  report for Claude. The Claude desktop app's session tool `get_usage` is one such report: it gives the 5-hour window,
  the all-models weekly window and each model's weekly window, with percent used and reset time. The script cannot
  read this; the coordinator rules say to use it.
- **The file,** for terminal sessions: Claude's usage is read from `~/.agent-usage/claude.json`. claude-hud writes it
  only while a terminal session draws its status line, so in the desktop app the file is usually stale or missing.
  The format is claude-hud's snapshot format:
  `{ "updated_at": ISO, "five_hour": { "used_percentage": n, "resets_at": ISO }, "seven_day": { … } }`. Claude's usage is read from `~/.agent-usage/claude.json`. The format is claude-hud's snapshot format:
  `{ "updated_at": ISO, "five_hour": { "used_percentage": n, "resets_at": ISO }, "seven_day": { … } }`.
- **Writing it.** Any status line may write that file. For the user, the one-time setup is to point claude-hud's
  `display.externalUsageWritePath` at it; the user approves that change.
- **No writer.** Without a writer the file is absent, and Claude falls back to "unknown" (limit-hit rule only).
  `references/preflight.md` says how to set it up.

### The usage script

`scripts/usage.sh` and `scripts/usage.ps1` (PowerShell 7) print one line per agent listed in `delivery.yml`:

```
claude over  5h 62% (resets 2030-12-13T15:42:00Z)  week 91% (resets 2030-12-16T08:30:00Z)  as of 2m ago
codex ok  5h 18% (resets 2030-12-13T18:10:00Z)  week 38% (resets 2030-12-19T00:00:00Z)  as of 40m ago
gemini unknown
```

- **Codex:** check the 20 newest session files modified in the last seven days. Use the last `rate_limits`
  object in the first file that contains one.
- **Claude:** read from `~/.agent-usage/claude.json`.
- **Status:** `over` when either window reaches `usage_limit` or a limit hit is active. `ok` requires both windows to
  be known and below the threshold. The other cases are `unknown`.
- **Reset and staleness.**
  - Once a window's reset time has passed, it counts as 0%.
  - A reading taken before its window began is discarded.
  - Without a valid reset time, a window becomes `unknown` once its full length has elapsed since the reading.
  - The line shows the age of the reading or a newer limit hit.
- **Limit hits.** An active Claude 5-hour or session limit message or a Codex rate-limit error marks the tool
  `over` until the reset, regardless of the reading.
  - **Amended: weekly limits can be per model.** The scripts ignore weekly limit messages. The message names no
    model, and the model before it may not be the one that hit the limit. Weekly usage comes from the harness
    report or the usage file.
    Claude transcripts are scanned only if they were modified in the last five hours and mention a limit hit.
  - **Amended: reset times are local time.** Claude prints "resets 8:30am (Example/Zone)" or
    "resets Dec 16, 8:30am (Example/Zone)". The scripts use the computer's current UTC offset. A time without
    a date means its next occurrence after the message. A dated reset uses the message's local year, with a
    January reset after a December message using the next year. An elapsed reset ends the hit. If the text
    cannot be read, the hit lasts five hours from the message.
- **Read-only.** The script reads files only: no network, and no writes.
- **Tests** go in `tests/scripts` against fixture homes.

### Settings

`delivery.yml` gets `usage_limit: 90`, a percentage from 50 to 100. `100` turns early switching off.

### Coordinator rules

These go in `choosing-models.md` and `parallel-sessions.md`, with a line in `SKILL.md`.

- **Before each job** (build, review, check), the coordinator runs the usage script.
  - It gives the job only to an agent that is `ok`, or `unknown` with no recent limit hit.
  - It prefers the agent with the most room in its tighter window, within the existing job-to-model matching.
- **If the coordinating session's own tool is `over`,** it keeps coordinating (planning, briefing, reading results,
  merging), but it does no build or review itself. Every job goes to another agent.
- **Jobs already running finish.** Nothing is stopped part-way because a threshold was crossed.
- **If every agent is `over`,** the coordinator starts no new jobs. It tells the user the earliest reset time and which
  stories wait, then resumes when that time passes.
- **The switch is recorded.** The brief and the pull request say why, for example: "Agent: codex, because claude is at 91%
  of its weekly window until Dec 16 8:30 am."
- **Pre-flight** reports each agent's usage line and warns when Claude's usage file is missing or stale. These are
  warnings only; they never cause a FAIL.

## Left to the builder

- The exact output layout of the script.
- How each script finds the newest Codex session file quickly.
- The wording in the docs.
