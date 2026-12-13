# Background Command Progress Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Show each running background command's live elapsed time, real progress (when its output gives one), latest output and "no output for N min" on the monitor's desks, cards and detail panel.

**Architecture:** The server already tails each running command's output file (`refreshBackground` in `monitor/src/adapters/claude.js`). A new pure parser, `monitor/src/progress.js`, turns the tail into `progress`, and the file's mtime becomes `lastOutputAt`; both ride on the existing background items. On the page, a pure helper in `monitor/public/shared/view.js` turns an item into what one line shows. `app.js` and `panel.js` render that line, and the existing one-second ticker keeps the times moving.

**Tech Stack:** Node 22 (`node:test`), plain browser JS, CSS. No libraries, no build.

**Spec:** `docs/superpowers/specs/2026-12-13-background-progress-design.md`, which follows `docs/superpowers/specs/2026-12-13-monitor-ui-redesign-design.md`.

## Global Constraints

- **Install and build:** no framework, no third-party file, no build step. Installing stays "copy `src`, `public`, `test`, `demo`".
- **CSP unchanged:** `script-src 'self'; style-src 'self'`. No inline script and no `style="…"` in HTML. `el.style.x` from JS is allowed.
- **Session text** (commands, descriptions, output lines) goes in only through text nodes or `textContent`, never `innerHTML`.
- **Progress shown is real:**
  - it comes only from a clear count or percentage in the output, never estimated;
  - it is always shown as text as well as a bar.
- **Quiet is information only:**
  - it never changes a session's status, border or colour;
  - Monitor watches never show it.
- **Quiet threshold** is the monitor's `stallMinutes`. The page already receives it in the `meta` event (`store.meta()`), default 10.
- **Unchanged:** what's shared with the team hub. `monitor/src/wire.js` `toWire` keeps sending background counts only.
- **Type scale:** body 15 px, metadata 12.5–13 px. Colours come from `monitor/public/shared/tokens.css`. All animation stays inside `prefers-reduced-motion: no-preference`.
- **Tests:** `cd monitor && npm test` passes on Linux, macOS and Windows.

## Review Focus

1. **Output that looks like progress but isn't:** dates (`12/13`, `2026/12/13`), paths and URLs (`src/1/2`, `https://x/1/2`), versions (`v1.2/3`), `100/0`, `5/3`, and percentages above 100. These must give no progress.
2. **Progress-bar output:** output written with `\r` or with ANSI colour codes must parse to the newest value, not the first.
3. **Bad times:** a missing `startedAt`, or an output mtime ahead of the clock. These must never show a negative or NaN time; show nothing instead.
4. **Many tasks:** more than two running tasks on one desk show two lines and "+N more". A session with 100 tasks stays fast.
5. **Live updates:** while you tab through desks and the panel is open, timers tick without moving focus or rebuilding desks.

---

### Task 1: Progress parser

**Files:**
- Create: `monitor/src/progress.js`
- Test: `monitor/test/units.test.js` (append)

**Interfaces:**
- Produces: `parseProgress(lines: string[]) -> { done: number, total: number } | { pct: number } | null`. It scans `lines` from last to first, at most 10, and returns the newest clear match. It is exported via `module.exports = { parseProgress }`.

- [ ] **Step 1: Write the failing tests** (in `units.test.js`):

```js
const { parseProgress } = require('../src/progress');
test('progress_counts_and_percents', () => {
  assert.deepEqual(parseProgress(['Running tests 45/120']), { done: 45, total: 120 });
  assert.deepEqual(parseProgress(['[12/40] compiling']), { done: 12, total: 40 });
  assert.deepEqual(parseProgress(['step (3 of 9)']), { done: 3, total: 9 });
  assert.deepEqual(parseProgress(['Downloading 37%']), { pct: 37 });
  assert.deepEqual(parseProgress(['37.5% done']), { pct: 37.5 });
});
test('progress_newest_wins', () => {
  assert.deepEqual(parseProgress(['10/100', '20/100', 'some later line']), { done: 20, total: 100 });
  assert.deepEqual(parseProgress(['\u001b[32m 50%\u001b[0m']), { pct: 50 });
  assert.deepEqual(parseProgress(['10%\r20%\r30%']), { pct: 30 });
});
test('progress_rejects_lookalikes', () => {
  for (const l of ['on 12/13 at noon', 'released 2026/12/13', 'see src/1/2/file.js', 'https://x.y/1/2', 'v1.2/3',
                   '100/0 items', '5/3', '120%', 'ratio a1/2b', '1/1']) {
    assert.equal(parseProgress([l]), null, l);
  }
  assert.equal(parseProgress([]), null);
  assert.equal(parseProgress(null), null);
});
```

- [ ] **Step 2: Run them and see them fail.** Run: `cd monitor && node --test test/units.test.js`. Expected: FAIL, because `../src/progress` can't be found.
- [ ] **Step 3: Implement `parseProgress`.**
  - Strip ANSI codes.
  - Split each line on `\r` and keep the last segment.
  - A count is a whole-word `done/total` or `done of total`, optionally in `[]` or `()`. It must not touch `/`, `.`, `:`, a letter or a digit on either side, and must satisfy total ≥ 2 and 0 ≤ done ≤ total.
  - Reject `a/b/c` chains (dates, paths) and anything followed by `/`.
  - A percent is a whole-word number from 0 to 100, with optional decimals, followed by `%`.
- [ ] **Step 4: Run the tests and see them pass.** Run: `cd monitor && node --test test/units.test.js`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(monitor): parse progress from background command output`.

### Task 2: Progress and last-output time on background items

**Files:**
- Modify: `monitor/src/adapters/claude.js` (`refreshBackground`, Monitor-event handling), `monitor/src/session.js` (`bgStart` defaults)
- Test: `monitor/test/background.test.js` (append), `monitor/test/wire.test.js` (append)

**Interfaces:**
- Consumes: `parseProgress` (Task 1).
- Produces: every background item in `toSummary(...).background.items` and `toDetail(...).background.items` carries:
  - `progress`: `{done,total} | {pct} | null`;
  - `lastOutputAt`: `number | null` (epoch ms).

  For a command these are set from the output tail and the file's `mtimeMs` on every `refreshBackground`. For a Monitor watch, `lastOutputAt` is the time of its newest event and `progress` is parsed from that event's text. Finished items keep their last values.

- [ ] **Step 1: Write the failing tests** (in `background.test.js`, reusing that file's helpers that write a transcript and output file):
  - `background: progress and last output time come from the output file`
    1. The output file holds `"Running 3/10\nRunning 7/10\n"`.
    2. After a store refresh, the summary item has `progress` deep-equal to `{ done: 7, total: 10 }`.
    3. Its `lastOutputAt` equals the file's `mtimeMs`, within 1 ms.
  - `background: no progress when the output has none`: `progress === null`, and `lastLine` is unchanged from today.
  - `background: a Monitor watch's newest event sets lastOutputAt`: its `lastOutputAt` equals the event's timestamp.

  In `wire.test.js`, `wire_background_stays_counts`: `toWire` of a summary whose items have `progress` and `lastOutputAt` sends a `background` with exactly the keys `running`, `failed`, `recentFailed` and `total`.
- [ ] **Step 2: Run them and see them fail.** Run: `cd monitor && node --test test/background.test.js test/wire.test.js`. Expected: the new tests fail on `progress` being `undefined`.
- [ ] **Step 3: Implement.**
  - In `refreshBackground`, pass the tail lines that are already split to `parseProgress`, and set `t.progress` and `t.lastOutputAt = stat.mtimeMs || null`.
  - In the `Monitor event` branch, set `t.lastOutputAt` to the event's `ts` and `t.progress = parseProgress([ev])`.
  - `bgStart` defaults both fields to `null`.
  - `backgroundSummary` already copies every item field except `outputFile`: confirm that.
- [ ] **Step 4: Run the tests and see them pass.** Run: `cd monitor && npm test`. Expected: all pass.
- [ ] **Step 5: Commit** `feat(monitor): background items carry progress and last output time`.

### Task 3: The background line on desks, cards and the panel

**Files:**
- Modify: `monitor/public/shared/view.js`, `monitor/public/app.js` (`bgTags` and its use on tiles; the one-second ticker), `monitor/public/panel.js` (Background commands section), `monitor/public/style.css`
- Test: `monitor/test/view.test.js` (append)

**Interfaces:**
- Consumes: the items' `progress` and `lastOutputAt` (Task 2), and `state.meta.stallMinutes`.
- Produces: `AMView.bgLine(item, now: number, stallMs: number)`. It returns:
  - `name: string`: the description, else the command's first line, else `'Background command'`, clipped to 60 characters;
  - `elapsed: string | null`: `'45 s'`, `'3m 12s'` or `'1h 05m'`, or `null` when `startedAt` is missing or later than `now`;
  - `progress: { ratio: number, text: string } | null`: `text` is `'45/120'` or `'37%'`, and `ratio` is clamped to 0–1;
  - `quiet: string | null`: `'no output for 12 min'` when the item is a running command (`kind !== 'monitor'`) and `now - lastOutputAt >= stallMs`; else `null`;
  - `line: string | null`: the `lastLine` (plain text), used only when `progress` and `quiet` are both null.

  It is pure, null-safe, exported in Node and set on `globalThis.AMView` in the browser like the other helpers.

- [ ] **Step 1: Write the failing tests** (in `view.test.js`):
  - `bgline_progress_and_elapsed`: `{kind:'command', description:'npm test', startedAt: now-192000, progress:{done:45,total:120}, lastOutputAt: now-1000}` gives `name` `'npm test'`, `elapsed` `'3m 12s'`, `progress` `{ratio:0.375, text:'45/120'}`, `quiet` null and `line` null.
  - `bgline_percent_and_line`: `{pct:37}` gives text `'37%'` and ratio `0.37`. With no progress and `lastLine:'built 12 files'`, `line` is `'built 12 files'`.
  - `bgline_quiet_only_for_commands`: `lastOutputAt: now - 12*60000` with stallMs `600000` gives `quiet` `'no output for 12 min'` for a command. The same for `kind:'monitor'` gives `quiet` null.
  - `bgline_bad_times_and_missing_fields`: `startedAt` in the future gives `elapsed` null. `bgLine({}, now, 600000)` returns `name:'Background command'` and every other field null, with no throw. `progress {done:5,total:0}` gives `progress` null.
- [ ] **Step 2: Run them and see them fail.** Run: `cd monitor && node --test test/view.test.js`. Expected: FAIL, because `bgLine` is not a function.
- [ ] **Step 3: Implement `bgLine`** in `view.js`, reusing the file's `clip`/`plain` helpers.
- [ ] **Step 4: Render it.**
  - **Desks and cards:** replace the running tag with up to two `.bgl` lines for running items, newest first, from `s.background.items`, then a `+N more` tag when `running > 2`. Keep the failed tag.
  - **Each line:**
    - `name`;
    - an elapsed `<time class="el" data-ts=startedAt>`;
    - one of:
      - a bar, a `div.bar` with `role="progressbar"`, `aria-valuemin=0`, `aria-valuemax=100`, `aria-valuenow`, `aria-label="<name>: <text>"`, a fill width set through `el.style.width`, and the `text` next to it;
      - else the quiet text in `<span class="q" data-lo=lastOutputAt>`;
      - else `line`, muted and clipped to one line with CSS.
  - **Desk skip signature:** add the running items' ids, progress text and quiet state. Leave out the elapsed text, so desks don't rebuild every second.
  - **Panel:** running items use the same line. Finished items stay as they are.
  - **Ticker:** the one-second ticker also updates `time.el` (elapsed, through a shared formatter in `view.js`) and `.q` text, and changes only `textContent`.
  - **CSS:** add CSS in `style.css` using the tokens: a bar 4 px high and a 12.5 px meta font. Nothing animates.
- [ ] **Step 5: Run the tests.** Run: `cd monitor && npm test`. Expected: all pass.
- [ ] **Step 6: Commit** `feat(monitor): show background progress, elapsed time and quiet commands`.

### Task 4: Demo, browser check and docs

**Files:**
- Modify: `monitor/demo/run-demo.js`, `monitor/test/demo.test.js`, `monitor/README.md`, `CHANGELOG.md`

- [ ] **Step 1: Write the failing demo test.** Add the test `demo_background_progress`. It requires that some live demo session has three running background items:
  - one with `progress` set;
  - one with only a `lastLine`;
  - one whose `lastOutputAt` is older than the demo's stall time (3 min).
- [ ] **Step 2: Run it and see it fail.** Run: `cd monitor && node --test test/demo.test.js`. Expected: FAIL.
- [ ] **Step 3: Add a demo session to `run-demo.js`.**
  - It is a working Claude session in `atlas-api` with three backgrounded commands:
    - `npm test` with output ending `Running 45/120`;
    - `npm run build` with output ending `bundling src/routes`;
    - `npm run dev` whose output file mtime is set 8 min in the past with `fs.utimesSync`.
  - Keep that file's mtime stale across the demo's 60 s heartbeat: the heartbeat must not touch these output files.
- [ ] **Step 4: Run all the tests.** Run: `cd monitor && npm test`. Expected: all pass.
- [ ] **Step 5: Check in the browser.**
  1. Start `node demo/run-demo.js --port 0`. Never use ports 4317, 4318 or 4399: they may hold the user's real monitor and hub.
  2. Using the built-in browser, confirm the desk shows two lines and "+1 more", the bar has its text, the quiet note shows on the dev server, timers tick, the panel lists all three, and there are no console or CSP errors.
  3. Check at 375 px and in the light theme.
  4. Stop the demo by its pid, and delete its `amd-demo-*` folder.
- [ ] **Step 6: Update the docs.**
  - In `monitor/README.md`, rewrite the background-commands paragraph: the lines, the bar shown only when the output gives a count or percent, and the quiet note after `stallMinutes`.
  - In `CHANGELOG.md`, add one line under `## Unreleased`: "Monitor: background commands show live elapsed time, real progress when their output gives a count or percentage, and a note when they go quiet."
- [ ] **Step 7: Commit** `feat(monitor): demo and docs for background progress`.
