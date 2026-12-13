# Background command progress in the monitor: design

Status: approved, 2026-12-13. This is a short design; it follows the monitor redesign
(`2026-12-13-monitor-ui-redesign-design.md`).

## Why

When an agent runs work in the background, such as a test run, a build or a dev server, its desk or card shows only
"2 commands running". You can't tell whether the work is moving, how far it has got, or whether it went quiet,
unless you open the session. The goal: see that at a glance, and never be shown progress that isn't real.

## Scope

- **In:** Claude's background shell commands (`Bash` or `PowerShell` with `run_in_background`) and Monitor watches.
  The monitor already tracks these (`bgStart` and `bgEnd` in `monitor/src/session.js`, and `refreshBackground` in
  `monitor/src/adapters/claude.js`).
- **Out:**
  - helper agents (subagents), which already show as robots;
  - Codex background work, which isn't tracked;
  - anything sent to the team hub, which stays counts only (`monitor/src/wire.js` is unchanged);
  - changes to session state: a quiet command never makes a session "stuck".

## Approaches

1. **Server works out progress (chosen).** The server already reads the end of each running command's output file on
   every tick. It also works out progress and the time of the last output, and sends both with each background item.
   The parsing lives in one place, is tested in Node, and can see the output file's time.
2. **Page works out progress from `lastLine`.** This needs no server change for progress, but it can't tell when a
   command went quiet, because only the server can see the output files. It also splits the logic across two places.

## Design

### Server (`monitor/src`)

- **Progress parser:** a small pure module, `monitor/src/progress.js`. `parseProgress(lines)` looks at the last few
  output lines, newest first, and returns `{ done, total }` or `{ pct }` from the newest clear match, or `null`.
  - **Patterns:** `45/120`, `[12/40]`, `(3 of 9)` and `37%`.
  - **Count rules:** total ≥ 2, 0 ≤ done ≤ total.
  - **Percent rules:** 0 to 100, with optional decimals.
  - **Rejected:** dates (`12/13`, `2026/12/13`), paths and URLs (`src/1/2`, `http://a/1/2`), fractions inside words,
    and ratios with no word boundary.
- **Each background item gains two fields:**
  - `progress`: `{ done, total }` or `{ pct }` or `null`.
  - `lastOutputAt`: for a command, the output file's mtime; for a Monitor watch, the time of its last event.
  - Both are set in `refreshBackground` and the Monitor-event handling.
- **Shared fields:** the summary's `background.items` (already up to 6) and the detail's (up to 100) carry the new
  fields. `toWire` stays as it is.

### Page (`monitor/public`)

- **Desks and cards:**
  - The "N commands running" tag becomes one line per running task, up to two, then "+N more".
  - Each line shows the task's short name (its description, else its command), a live elapsed timer such as "3m 12s",
    and then one of:
    - a thin progress bar with its text ("45/120" or "37%"), when `progress` is set;
    - else the latest output line, muted and clipped to one line;
    - else nothing more.
  - The "N commands failed" tag stays.
- **Quiet:**
  - A running command (not a watch) whose `lastOutputAt` is older than the monitor's stall time (`stallMinutes`,
    default 10) shows "no output for 12 min" in place of the last line.
  - This is information only: it adds no state, border or colour of its own.
  - The page needs the stall time: the server includes it in the existing `meta` event.
- **Detail panel:** the "Background commands" section shows the same line for every running task. Finished tasks keep
  their status, exit code and duration as today.
- **Live timers:** elapsed and quiet times update every second without rebuilding desks. The existing per-second tick
  updates only the text nodes, and focus is never moved.
- **Words, not colour:** progress is always shown as text as well as a bar. The bar gets `role="progressbar"` with
  `aria-valuenow`, `aria-valuemax` and an `aria-label`. Under reduced motion nothing animates.

### Constraints carried over from the redesign

- Same CSP.
- Session text goes in only through text nodes.
- No new files without a test.
- Type scale unchanged.
- `npm test` passes on Linux, macOS and Windows.

## Left to the builder

- Exact parsing details beyond the rules above. Each rejected form gets a test.
- How many tail lines to scan, up to about 10.
- The exact visual size of the bar, within the existing tokens.

## Demo

`npm run demo` gains one session with:
- a running test command whose output shows a count;
- a running build with only a last line;
- a quiet command with old output.

This lets the new lines be checked and screenshotted.
