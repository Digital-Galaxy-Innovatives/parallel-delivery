# Agent Monitor "Agents as Characters" Redesign Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace the monitor's grid of identical boxes with a Floor view (project rooms, a desk and robot per session, a shelf for idle and finished sessions) and a Cards view. Both have a summary row, a pinned "needs you" banner and a better detail panel.

**Architecture:**
- The view logic is pure functions in `monitor/public/shared/view.js`. They take session summaries from `/api/events` and decide the state, bubble text, grouping and counts. They load in the browser as `window.AMView` and in Node through `module.exports`, so they are unit-tested.
- `shared/robot.js` builds the robot as an inline SVG through the DOM.
- The page itself (`ui.js`, `panel.js`, `app.js`) only renders. It keeps today's per-node cache, so live updates don't steal focus.
- A demo script runs the monitor against made-up transcripts. Every UI task is checked in the browser against it.

**Tech Stack:** plain HTML/CSS/JS (no libraries, no build), Node 22 `node:test`, the existing monitor server.

**Spec:** `docs/superpowers/specs/2026-12-13-monitor-ui-redesign-design.md` (read it with this plan; the mockup it names is the visual target).

## Global Constraints

- No framework, no third-party file, no build step. Installing stays "copy `src`, `public`, `test`".
- CSP unchanged: `script-src 'self'; style-src 'self'`. No inline `<script>`, no `style="…"` attributes in HTML, no external fonts or images. Setting `el.style.width` from JS is allowed; it's already used.
- Session data is rendered with `textContent` or text nodes, never `innerHTML`.
- `href` is set only for `https:` URLs, always with `rel="noopener noreferrer"` and `target="_blank"`.
- Every state is written in words. Colour is never the only signal.
- All animation stops under `@media (prefers-reduced-motion: reduce)`.
- Dark and light themes follow `prefers-color-scheme`. Both come from `public/shared/tokens.css`.
- Body text 15 px; titles 15–16 px bold; metadata 12.5–13 px; system fonts only.
- `localStorage` keys keep the `amd.` prefix.
- The monitor stays read-only. "Open session" opens the detail panel and nothing more.
- No change to `monitor/src/` except what a test proves is needed.
- Tests: `cd monitor && npm test` must pass on Linux, macOS and Windows.

## Review Focus

1. **A session with missing fields** shows no "undefined", "null" or empty bubble. Missing fields here means no name, task, model, project, plan or activity. Pinned in Task 1 (`bubble_never_empty`).
2. **Hostile markdown in messages.** `[x](javascript:alert(1))`, `[x](http://…)` and raw `<img onerror=…>` stay plain text, with no `href`. Pinned in Task 1 (`md_only_https_links`).
3. **A subagent whose parent is filtered out or not tracked** becomes its own entry, marked as a helper. It is still counted, so a count never points at nothing. Pinned in Task 1 (`orphan_helper_stands_alone`, `counts_match_entries`).
4. **Many finished sessions** (100+ in a project) stay on the shelf. They don't become 100 desks unless "show" is clicked. Pinned in Task 1 (`room_puts_idle_and_done_on_shelf`); checked in the browser in Task 5.
5. **A live update arrives while the user is interacting** (a desk focused, the panel open, the shelf expanded). Focus, the open panel and the expanded shelf all survive. Checked in the browser in Tasks 5 and 7 by waiting for an update with focus on a desk.

---

### Task 1: Shared view logic

**Files:**
- Create: `monitor/public/shared/view.js`
- Test: `monitor/test/view.test.js`

**Interfaces:**
- Produces: the global `AMView` in the browser, `require('../public/shared/view.js')` in Node. Its exports:
  - `stateOf(s) -> 'need'|'run'|'stuck'|'fail'|'idle'|'done'`. Checks in this order:
    1. `failed`/`interrupted` → `fail`;
    2. `completed`/`ended` → `done`;
    3. `waiting` → `need`;
    4. any `s.blockers` item with `open && severity === 'blocking'` → `need`;
    5. `running` → `run`;
    6. `stalled` → `stuck`;
    7. otherwise → `idle`.
  - `stateLabel(s) -> string`: "Needs you", "Working", "Stuck", "Failed", "Stopped" (`interrupted`), "Idle" or "Done".
  - `bubbleFor(s) -> { heading, text, tone }`. `tone` is one of `'ask'|'err'|'now'|'quiet'`.
  - `mdSegments(str) -> Array<{ text, href? }>` and `mdToText(str) -> string`.
  - `shortModel(model, agent) -> string|null`.
  - `ago(ts, now = Date.now()) -> string`.
  - `title(s) -> string`: today's rule, moved here from `app.js:79`.
  - `URGENCY` (`need 0, fail 1, stuck 2, run 3, idle 4, done 5`) and `byUrgency(a, b)`: by urgency, then by `lastActivityAt`, newest first.
  - `foldFamilies(list) -> Array<{ s, state, helpers: Array<{ s, state }>, orphan: boolean }>`, sorted with `byUrgency` on the root.
  - `helperNote(helpers) -> string|null`.
  - `counts(entries) -> { need, run, fail, idle, done }`. `fail` includes `stuck`.
  - `FILTER_STATES = { need: ['need'], run: ['run'], fail: ['fail','stuck'], idle: ['idle'], done: ['done'] }`.
  - `groupRooms(entries) -> Array<{ project, active, shelf, counts }>`. `active` holds the `need`/`run`/`stuck`/`fail` entries, `shelf` the `idle`/`done` ones, both keeping the order they came in. Rooms are sorted by their most urgent entry, then their most recent activity. A missing project is `'(no git repository)'`.
  - `roomLine(counts) -> string`.

Write the file as an IIFE that assigns `module.exports` when `module` exists and `globalThis.AMView` otherwise.

- [ ] **Step 1: Write the failing tests** in `monitor/test/view.test.js`. Build summaries with a local `sess(over)` helper that returns a full default summary, shaped like `toSummary` in `monitor/src/session.js`: `status: 'running'`, `blockers: []`, `plan: { total: 0, done: 0, active: null, items: [] }`, `activity: { text: '' }`, `background: { running: 0, items: [] }`, `lastTest: null`, `counts: {}`.

```js
test('state_mapping', () => {
  assert.equal(stateOf(sess({ status: 'failed', blockers: [{ open: true, severity: 'blocking', kind: 'question' }] })), 'fail');
  assert.equal(stateOf(sess({ status: 'waiting' })), 'need');
  assert.equal(stateOf(sess({ status: 'running', blockers: [{ open: true, severity: 'blocking', kind: 'rate-limit' }] })), 'need');
  assert.equal(stateOf(sess({ status: 'running', blockers: [{ open: true, severity: 'warning', kind: 'error' }] })), 'run');
  assert.equal(stateOf(sess({ status: 'stalled' })), 'stuck');
  assert.equal(stateOf(sess({ status: 'ended' })), 'done');
  assert.equal(stateLabel(sess({ status: 'interrupted' })), 'Stopped');
});
test('bubble_need_kinds', () => {
  assert.deepEqual(bubbleFor(sess({ status: 'running', blockers: [{ open: true, severity: 'blocking', kind: 'question', text: 'Waiting for your answer: Asking: Who can sign in?' }] })), { heading: 'Asking you', text: 'Who can sign in?', tone: 'ask' });
  assert.equal(bubbleFor(sess({ status: 'waiting', statusReason: 'Edit has been pending 40s — probably waiting for approval' })).heading, 'Waiting for approval');
  assert.equal(bubbleFor(sess({ status: 'running', blockers: [{ open: true, severity: 'blocking', kind: 'permission', text: 'Bash: Access is denied' }] })).heading, 'Blocked');
});
test('bubble_failure_prefers_specific', () => {
  const base = { status: 'failed', statusReason: 'Last turn ended with an error' };
  assert.equal(bubbleFor(sess({ ...base, lastTest: { status: 'failed', kind: 'test', summary: '2 of 6 failed' } })).text, 'test: 2 of 6 failed');
  assert.equal(bubbleFor(sess({ ...base, background: { running: 0, items: [{ status: 'failed', description: 'npm run check', exitCode: 1 }] } })).text, 'npm run check failed (exit 1)');
  assert.equal(bubbleFor(sess(base)).text, 'Last turn ended with an error');
  assert.equal(bubbleFor(sess(base)).heading, 'What went wrong');
});
test('bubble_doing_now_order', () => {
  assert.equal(bubbleFor(sess({ plan: { total: 3, done: 1, active: 'Write tests', items: [] }, activity: { text: 'Bash: npm test' } })).text, 'Write tests');
  assert.equal(bubbleFor(sess({ background: { running: 1, items: [{ status: 'running', description: 'Full check' }] }, activity: { text: 'Bash: npm test' } })).text, 'Full check');
  assert.equal(bubbleFor(sess({ activity: { text: 'Bash: npm test' }, task: 'Build it' })).text, 'Bash: npm test');
  assert.equal(bubbleFor(sess({ task: 'Build it\nmore' })).text, 'Build it');
});
test('bubble_never_empty', () => {
  for (const status of ['running', 'waiting', 'stalled', 'idle', 'failed', 'interrupted', 'completed', 'ended']) {
    const b = bubbleFor(sess({ status, task: null, name: null, model: null, project: null, activity: {}, plan: { total: 0, done: 0, items: [] } }));
    assert.ok(b.heading && b.text && !/undefined|null/.test(b.text), status);
  }
});
test('md_only_https_links', () => {
  assert.deepEqual(mdSegments('see [repo#5](https://github.com/o/r/pull/5) now'), [{ text: 'see ' }, { text: 'repo#5', href: 'https://github.com/o/r/pull/5' }, { text: ' now' }]);
  assert.deepEqual(mdSegments('[x](javascript:alert(1))'), [{ text: 'x' }]);
  assert.deepEqual(mdSegments('[x](http://a.b)'), [{ text: 'x' }]);
  assert.equal(mdToText('**bold** `code` <img onerror=x>'), 'bold code <img onerror=x>');
});
test('short_model_and_ago', () => {
  assert.equal(shortModel('claude-opus-5-5', 'claude'), 'Opus');
  assert.equal(shortModel('claude-sonnet-5-5', 'claude'), 'Sonnet');
  assert.equal(shortModel('gpt-5-codex', 'codex'), 'Codex');
  assert.equal(shortModel(null, 'claude'), null);
  assert.equal(ago(1000, 3000), 'just now');
  assert.equal(ago(0 + 1, 3 * 60000 + 1), '3 min ago');
  assert.equal(ago(1, 2 * 3600000 + 1), '2 h ago');
});
test('orphan_helper_stands_alone', () => {
  const p = sess({ key: 'p', status: 'idle' });
  const k1 = sess({ key: 'k1', parentKey: 'p', subagent: {}, status: 'failed' });
  const k2 = sess({ key: 'k2', parentKey: 'gone', subagent: {}, status: 'running' });
  const fam = foldFamilies([p, k1, k2]);
  assert.equal(fam.length, 2);
  assert.equal(fam.find((e) => e.s.key === 'p').helpers.length, 1);
  assert.equal(fam.find((e) => e.s.key === 'p').state, 'idle'); // a helper does not raise its parent
  assert.equal(fam.find((e) => e.s.key === 'k2').orphan, true);
  assert.equal(helperNote(fam.find((e) => e.s.key === 'p').helpers), '1 helper failed');
});
test('counts_match_entries', () => {
  const fam = foldFamilies([sess({ key: 'a', status: 'stalled' }), sess({ key: 'b', status: 'failed' }), sess({ key: 'c', parentKey: 'b', subagent: {}, status: 'running' })]);
  assert.deepEqual(counts(fam), { need: 0, run: 0, fail: 2, idle: 0, done: 0 });
});
test('room_puts_idle_and_done_on_shelf', () => {
  const list = [sess({ key: 'r', project: 'A' }), ...Array.from({ length: 120 }, (_, i) => sess({ key: 'd' + i, project: 'A', status: 'completed' })), sess({ key: 'w', project: 'B', status: 'waiting' })];
  const rooms = groupRooms(foldFamilies(list));
  assert.deepEqual(rooms.map((r) => r.project), ['B', 'A']);
  assert.equal(rooms[1].active.length, 1);
  assert.equal(rooms[1].shelf.length, 120);
  assert.equal(roomLine(rooms[1].counts), '1 working · 120 finished');
});
```

- [ ] **Step 2: Run and see it fail**
  Run: `cd monitor && node --test test/view.test.js`. Expected: FAIL, `Cannot find module '../public/shared/view.js'`.

- [ ] **Step 3: Implement `monitor/public/shared/view.js`.** The rules the tests leave open:
  - **Prefixes:** strip `Waiting for your answer: ` and then `Asking: ` from question text.
  - **Bubble headings:** "Asking you" (`ask`), "Waiting for approval" (`ask`), "Blocked" (`ask`), "What went wrong" (`err`), "Stuck" (`err`, with `statusReason`), "Doing now" (`now`), and for idle or done "Last message" (`quiet`, first sentence of `finalMessage`) or "Task" (`quiet`).
  - **Fallback text:** when nothing else exists, use `'No details yet'`.
  - **Bubble text:** passed through `mdToText`, whitespace collapsed, cut to 160 characters with `…`.
  - **`roomLine`:** lists non-zero counts in the order needs you, working, failed, idle, finished. The words are `needs you`, `working`, `failed`, `idle` and `finished`, joined with ` · `.
  - **`ago` buckets:** under 10 s → `just now`; under 60 s → `N s ago`; under 60 min → `N min ago`; under 48 h → `N h ago`; else `N d ago`.

- [ ] **Step 4: Run and see it pass**
  Run: `cd monitor && node --test test/view.test.js`. Expected: all pass.

- [ ] **Step 5: Commit** `monitor/public/shared/view.js` and `monitor/test/view.test.js` with the message `feat(monitor): shared view logic for the redesign`.

### Task 2: Robot, design tokens, and serving `shared/`

**Files:**
- Create: `monitor/public/shared/robot.js`, `monitor/public/shared/tokens.css`
- Test: `monitor/test/view.test.js` (add), `monitor/test/integration.test.js` (add)

**Interfaces:**
- Produces: `AMRobot.make(doc, { agent, state, size }) -> SVGSVGElement` (also `module.exports.make`).
  - `size` is one of `'xs'|'sm'|'md'|'lg'`.
  - The root gets `class="bot bot-<size> a-<agent> st-<state>"`, `aria-hidden="true"`, `focusable="false"` and `viewBox="0 0 40 44"`.
  - Its children are the mockup's shapes (antenna, head, visor, `g.eye`, `g.x`, `g.happy`, body, `rect.arm-l`, `rect.arm-r`), built with `doc.createElementNS('http://www.w3.org/2000/svg', …)`. The geometry is the `<symbol id="bot">` in the mockup.
- Produces: CSS custom properties in `tokens.css` for both themes:
  - `--bg --surface --surface-2 --line --text --muted`
  - `--need --run --stuck --fail --idle --done --claude --codex`
  - `--radius-s --radius-m --space-1…6 --fs-body: 15px --fs-title: 16px --fs-meta: 13px`.
  The robot poses (typing, blinking, waving, crossed eyes, smile, faded) are CSS on `.bot.st-*` in `tokens.css`, wrapped in `@media (prefers-reduced-motion: no-preference)` for the animations.

- [ ] **Step 1: Write the failing tests.** In `view.test.js`, `robot_builds_svg` passes a stub `doc` whose `createElementNS` returns `{ tag, attrs: {}, kids: [], setAttribute(k, v) { this.attrs[k] = v }, append(...k) { this.kids.push(...k) } }`. It asserts:
  - the root `tag === 'svg'` and `attrs.class === 'bot bot-md a-codex st-fail'`;
  - `attrs['aria-hidden'] === 'true'`;
  - one descendant has `attrs.class === 'arm-r'`.

  In `integration.test.js`, `serves_shared_files` uses the existing `boot` and `get` helpers. It asserts:
  - `GET /shared/view.js` → 200 with `content-type` starting `text/javascript`;
  - `GET /shared/tokens.css` → 200;
  - `GET /shared/../../src/index.js` → 404.
- [ ] **Step 2: Run and see it fail**
  Run: `cd monitor && node --test test/view.test.js test/integration.test.js`. Expected: `robot_builds_svg` fails (module missing) and `serves_shared_files` fails on `tokens.css`.
- [ ] **Step 3: Implement `robot.js` and `tokens.css`**, using the same export pattern as `view.js`.
- [ ] **Step 4: Run and see it pass**
  Run the same command. Expected: all pass.
- [ ] **Step 5: Commit** with the message `feat(monitor): robot drawing and design tokens`.

### Task 3: Demo data to look at

**Files:**
- Create: `monitor/demo/run-demo.js`, `monitor/demo/README.md`
- Modify: `monitor/package.json` (script `"demo": "node demo/run-demo.js"`)
- Test: `monitor/test/demo.test.js`

**Interfaces:**
- Produces: `node demo/run-demo.js [--port 4318] [--out <dir>]`. It writes made-up Claude and Codex homes into a temp dir (or `--out`), then starts the monitor in-process against them with `historyHours: 24` and `stallMinutes: 3`. It prints `Demo monitor on http://127.0.0.1:<port>` and keeps running.
- Produces: `buildDemo(root, now = Date.now()) -> { claudeHome, codexHome }`, exported for the test.

All names are invented: projects `acme-shop` and `atlas-api`, made-up branches and tasks, no real paths beyond the temp dir. The records follow the shapes in `monitor/test/helpers.js` (`claudeRecords`, `codexRecords`, `fakeHomes`).

Liveness comes from `sessions/<pid>.json` registry files that use the demo's own `process.pid`, as `fakeHomes` does with `withClaudeLive`. Live demo sessions therefore stay live while the script runs.

- [ ] **Step 1: Write the failing test.** `demo_covers_every_state` calls `buildDemo(tmpdir())` and loads it with `Store` and `loadConfig`, as `integration.test.js` `boot` does. It maps `stateOf` over `store.list()` and asserts the set of states includes all of `need`, `run`, `stuck`, `fail`, `idle` and `done`. It also asserts:
  - at least one `need` is a question and one is the approval hint (`status === 'waiting'` with no blocker);
  - at least one `run` session has a running subagent and a plan;
  - one finished Codex session has a `finalMessage` containing a markdown `https` link;
  - there are at least 30 `done` sessions in `acme-shop`.
- [ ] **Step 2: Run and see it fail**
  Run: `cd monitor && node --test test/demo.test.js`. Expected: FAIL (module missing).
- [ ] **Step 3: Implement `buildDemo` and the CLI wrapper.**
  - The approval hint needs a quick tool (e.g. `Edit`) left pending longer than `approvalHintSeconds`; see `deriveStatus` in `monitor/src/session.js`.
  - A question is a pending `AskUserQuestion` tool use (`session.js:174`).
  - **Liveness.** A registry file is one per pid (`sessions/<pid>.json`), so only one session can be tied to the demo's own `process.pid`. Use it for the stuck session: registry `status: 'busy'`, last record about 4 minutes old, `stallMinutes: 3`. Every other live session has unknown liveness. It counts as dead once its last record is more than 5 minutes old, so the CLI wrapper (not `buildDemo`) appends a harmless record to each of those transcripts every 60 s. That keeps them in the same state for as long as the demo runs.
  - The README gives the command and says the data is invented.
- [ ] **Step 4: Run and see it pass**
  Run the same command. Expected: PASS.
  Then run `cd monitor && npm run demo` and open the printed URL in the browser pane. The current (old) UI should show all six kinds of state.
- [ ] **Step 5: Commit** with the message `feat(monitor): demo data for screenshots and UI checks`.

### Task 4: Page shell, summary row, needs-you banner, filters

**Files:**
- Modify (rewrite): `monitor/public/index.html`, `monitor/public/style.css`, `monitor/public/app.js`
- Create: `monitor/public/ui.js`

**Interfaces:**
- Consumes: `AMView.*` (Task 1), `AMRobot.make` (Task 2), `tokens.css`.
- Produces: `globalThis.AMUI`, defined in `ui.js`:
  - `h(tag, props, ...kids)`: today's helper, moved unchanged;
  - `robot(entry, size)`;
  - `stateWord(s)`: the glyph and label in one element, class `state st-<state>`;
  - `bubble(s)`: the heading and text, class `say t-<tone>`;
  - `progress(s)`;
  - `richText(str)`: `mdSegments` → text nodes and `<a>`, following the link rule.
- `index.html` loads, in order: `/shared/tokens.css`, `/style.css`, `/shared/view.js`, `/shared/robot.js`, `/ui.js`, `/panel.js` (created in Task 7; until then a stub that defines `globalThis.AMPanel = { open() {}, close() {}, refresh() {} }`), then `/app.js`.
- `app.js` state adds:
  - `view: 'floor'|'cards'`;
  - `filter: ''|'need'|'run'|'fail'|'idle'|'done'`;
  - `expanded: Set<project>`;
  - prefs `amd.view`, `amd.filter`, `amd.project`, `amd.agent`.
- Data flow on each render:
  1. the sessions pass search, project and agent;
  2. `foldFamilies`;
  3. `counts` feeds the summary row;
  4. `FILTER_STATES[filter]` narrows the entries;
  5. the result goes to the current view.

  Until Tasks 5–6, the view area shows a plain list of titles.

- [ ] **Step 1: Build the top bar.**
  - The title.
  - The read-only badge, keeping today's `title` text.
  - Search, with placeholder "Search sessions, branches, tasks…" and a visible `/` hint.
  - A "Filters" `<details>` menu holding the project and agent selects. The subagent select is gone, as the spec says.
  - The Floor/Cards segmented switch: two `button`s with `aria-pressed`.
  - The live indicator, keeping today's `#conn` behaviour.
- [ ] **Step 2: Build the summary row.**
  - Five `button`s: Needs you, Working, Failed, Idle, Finished. Each shows a small robot in that state, its count and its label, with `aria-pressed` when active.
  - Clicking a button sets `filter`; clicking it again clears it.
  - "Needs you" gets class `hot` when its count is above zero.
- [ ] **Step 3: Build the needs-you banner.**
  - Up to three `need` entries, in the urgency order of `foldFamilies`. Each shows the robot, `title · project`, the bubble text in quotes and an "Open session" button that calls `AMPanel.open(key)`.
  - Beyond three, add "and N more", which sets `filter = 'need'`.
  - The banner is hidden when there are none.
  - Today's process-scan and hub-error banner (`renderBanner`) stays as a separate notice above it.
- [ ] **Step 4: Check in the browser.**
  - Run `npm run demo` and open the page in the browser pane at 1440×900.
  - The counts must match the demo states.
  - Clicking each count narrows the list and clicking it again clears it.
  - The banner shows the question and the approval text.
  - The page must work in both themes (`resize_window` `colorScheme` light and dark).
  - `read_console_messages` must show no errors and no CSP violations.
- [ ] **Step 5: Run the existing tests**
  Run: `cd monitor && npm test`. Expected: all pass.
- [ ] **Step 6: Commit** with the message `feat(monitor): new page shell, summary row and needs-you banner`.

### Task 5: Floor view

**Files:**
- Modify: `monitor/public/app.js`, `monitor/public/style.css`

**Interfaces:**
- Consumes: `AMView.groupRooms`, `roomLine`, `helperNote`, `shortModel`, `ago`; `AMUI.*`.
- Produces: `renderFloor(entries)` in `app.js`. It keeps today's caching approach (`cardCache` keyed by session key with a signature; `syncChildren` touches a container only when its order changed). The signature adds the entry's helpers' raw JSON and whether it is selected.

- [ ] **Step 1: Render the rooms.** Rooms use the order from `groupRooms`. Each has a header with the project name and `roomLine(counts)`. They sit in a two-column grid that becomes one column below 1000 px.
- [ ] **Step 2: Render a desk per active entry.**
  - The robot (`md`), the bold title and the state word.
  - The bubble.
  - The progress bar with "Step N of M" when there is a plan.
  - The helper robots (`xs`, each in its own state) and "N helpers", plus the `helperNote` line.
  - A "Shared with team" tag when `sharedTo(key)` is non-empty (today's helper).
  - "N commands running" or "N commands failed" from `s.background` (today's `bgChips` wording).
  - A footer with the branch, `shortModel` and `ago` (in a `time.ago[data-ts]` element, so today's one-second ticker keeps it fresh).
  - An orphan helper gets a "helper" tag.
  - Need desks get a 2 px `--need` border and fail desks a `--fail` border.
  - A desk is a focusable `article` (`tabindex="0"`, `role="button"`). Its `aria-label` is `"<agent> session <title>, <state label>"`. Click or Enter opens `AMPanel.open(key)`.
- [ ] **Step 3: Render the shelf.**
  - Up to 12 `xs` robots, then the text "N idle · N finished · show". "Show" is a button that toggles the project in `expanded`, which renders the shelf entries as desks after the active ones; its text becomes "hide".
  - With a summary filter of `idle` or `done`, those entries render as desks directly and there is no shelf.
- [ ] **Step 4: Render the empty state.** Show "No sessions match" with a "Clear filters" button. With no sessions at all, show today's "Start a Claude Code or Codex session…" text.
- [ ] **Step 5: Check in the browser.**
  - Run the demo at 1440, 1024 and 375 px wide.
  - Desks, bubbles, helpers, the shelf and show/hide all work.
  - Focus a desk with Tab and wait 5 s for a live update. The desk must still have focus (`document.activeElement.dataset.key` is unchanged) and an expanded shelf must stay expanded.
  - No console errors.
- [ ] **Step 6: Run `npm test`** (expected: pass), then **commit** with the message `feat(monitor): Floor view with rooms, desks and shelf`.

### Task 6: Cards view and the switch

**Files:**
- Modify: `monitor/public/app.js`, `monitor/public/style.css`

**Interfaces:**
- Consumes: the same as Task 5.
- Produces: `renderCards(entries)`, a three-column grid (two below 1000 px, one below 640 px).
  - Each card shows the robot (`lg`), the state word, the title, `project · branch · shortModel`, the bubble, the progress bar, "N helpers · helperNote", the shared and command lines, `ago`, and an action button: "Open" for need, "See error" for fail.
  - Cards can be grouped by project, under today's `group` preference (`amd.group`, values `project`|`none`). The group control lives in the Filters menu.
  - With no summary filter, idle and done entries are left out, and an end row reads "N idle · N finished · show". It shares the `expanded` mechanism, using the key `'*'`.

- [ ] **Step 1: Implement `renderCards` and the end row.**
- [ ] **Step 2: Wire the switch.** The Floor/Cards switch sets `view`, saves `amd.view` and re-renders, keeping the panel and the filter.
- [ ] **Step 3: Check in the browser.** Check the demo at three widths. Switch views with an active filter: the counts and the entries must match in both views.
- [ ] **Step 4: Run `npm test`** (expected: pass), then **commit** with the message `feat(monitor): Cards view and Floor/Cards switch`.

### Task 7: Detail panel, keyboard, motion and focus

**Files:**
- Create: `monitor/public/panel.js` (replaces the Task 4 stub)
- Modify: `monitor/public/app.js`, `monitor/public/style.css`, `monitor/public/index.html`

**Interfaces:**
- Produces: `globalThis.AMPanel = { open(key), close(), refresh(), isOpen() }`. It moves today's drawer code (`openDrawer`, `closeDrawer`, `fetchDetail`, `renderDrawer` and their helpers) out of `app.js`, with these changes:
  - **Header:** the robot (`lg`), the state word, the title and the bubble.
  - **Links:** the task, the final message, blockers and milestones go through `AMUI.richText`.
  - **Collapsing:** each section's `h3` is a `button` with `aria-expanded`. The collapsed set is saved in `amd.collapsed` as a JSON array of section names.
  - **Where:** the "Where" section now also holds pid, worktree, process, headless and the last test. These are the details that left the card.
  - **Focus:** focus is trapped inside the panel while it is open (Tab and Shift+Tab cycle through its focusable elements) and returns to the opener on close.
- Produces: a keyboard handler in `app.js`. It ignores keys while an `input`, `select` or `textarea` has focus, except Esc.
  - `/` focuses search.
  - `j`/`ArrowDown` and `k`/`ArrowUp` move focus to the next or previous desk or card, in render order.
  - `Enter` opens the focused one.
  - `Esc` closes the panel, or else clears and blurs search.
  - `f` and `c` switch to Floor or Cards.
- Produces: a legend line under the views, listing the agent colours, "small robots = helpers" and the shortcuts.

- [ ] **Step 1: Add a test for the link rule.** In `view.test.js`, `md_link_markdown_with_parens_and_text_after` asserts:
  - `mdSegments('[a](https://x.y/p_(1)) b')` gives `[{text:'a',href:'https://x.y/p_(1)'},{text:' b'}]`;
  - `mdSegments('no links')` gives `[{text:'no links'}]`.

  Run `node --test test/view.test.js`. Fix `mdSegments` if it fails.
- [ ] **Step 2: Implement `panel.js`** and remove the drawer code from `app.js`.
- [ ] **Step 3: Implement the keyboard handler and the legend.**
- [ ] **Step 4: Check reduced motion.**
  - With `prefers-reduced-motion: reduce` emulated, no robot animates. Use the browser pane: run `javascript_tool` with `matchMedia('(prefers-reduced-motion: reduce)')`, or else check the computed `animation-name` of `.st-run .arm-r` under the rule.
  - With motion allowed, the working robots type and the needs-you robots wave.
- [ ] **Step 5: Check in the browser.**
  - Open a session from a desk, a card and the banner.
  - Links in the final message open in a new tab. A `javascript:` link from the demo isn't clickable (add one to the demo's final message in this step).
  - Collapse a section, reload, and it stays collapsed.
  - Tab stays inside the panel. Esc closes it and focus returns to the desk.
  - `j`/`k`/Enter/`/`/`f`/`c` all work.
  - Wait for a live update with the panel open: it stays open and shows fresh data.
- [ ] **Step 6: Run `npm test`** (expected: pass), then **commit** with the message `feat(monitor): detail panel, keyboard and reduced motion`.

### Task 8: Screenshots, docs and changelog

**Files:**
- Create: `docs/images/monitor-floor.png`, `docs/images/monitor-cards.png`, `docs/images/monitor-panel.png`
- Modify: `README.md`, `monitor/README.md`, `CHANGELOG.md`

- [ ] **Step 1: Take the screenshots.**
  - Run `npm run demo`, set the browser pane to 1440×900, and take three screenshots: Floor (dark), Cards (dark), and the panel open on the failed session.
  - Save them under `docs/images/`. Use the browser pane's screenshot, or else Windows' snipping, and say which in the commit.
  - Check every image shows only demo data (`acme-shop`, `atlas-api`).
- [ ] **Step 2: Update the docs.**
  - `monitor/README.md`: a "What you see" section with the floor screenshot, what each robot pose means, the shortcuts, and `npm run demo`. Remove text describing tabs and chips that no longer exist.
  - `README.md`: the floor screenshot in the monitor section.
  - `CHANGELOG.md`: under `## Unreleased`, one line: "Monitor redesign: Floor and Cards views with a robot per session, summary row, needs-you banner, readable detail panel, keyboard shortcuts, and a demo mode (`npm run demo`)."
- [ ] **Step 3: Run the monitor tests**
  Run: `cd monitor && npm test`. Expected: all pass.
- [ ] **Step 4: Commit** with the message `docs(monitor): screenshots and guide for the redesign`.
