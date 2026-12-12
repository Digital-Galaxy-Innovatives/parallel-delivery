# Agent monitor: "agents as characters" redesign

Date: 2026-12-13 · Status: approved design, monitor first (hub in a later change)

## Why

The repository is now public and the monitor is the first thing a new user
sees. Today it is a grid of identical boxes: every session has the same
weight, the one waiting for an answer does not stand out, titles are lost
among code-font chips (pid, model, worktree), links in messages show as raw
markdown, and there is no overview. The owner wants it to stand next to the
best commercial dashboards (Linear, Vercel) and to be readable and friendly,
and chose to show each session as a small animated robot character.

Success: someone opening the monitor for the first time can tell within a few
seconds what needs them, what is working, and what failed, without reading
code-font metadata, and the page looks like a finished product.

## Goals

- Each session is a robot character whose pose shows its state.
- Two views with a switch: **Floor** (default) and **Cards**.
- A summary row of counts that doubles as filters.
- The session that needs the user is pinned at the top with its question.
- Plain-language text: every state written in words, and what the agent is
  doing, asking or what went wrong in a sentence.
- Keyboard use, accessibility, and reduced-motion support.
- A better detail panel (same content as today, easier to read, working links).

## Non-goals

- The team hub. It gets the same look in a second change, reusing the shared
  pieces built here. This change only has to leave those pieces reusable.
- Any change to what the monitor reads or how (adapters, store, redaction,
  `/api/*` payloads), except a field the UI cannot do without; if one is
  needed it is added with a test.
- Controlling sessions. The monitor stays read-only: "Open session" opens the
  detail panel, it does not switch to or message the session.

## Anti-goals (it fails even if it works)

- A page that is cute but slower to read than today. The robots support the
  text; they never replace it.
- Colour as the only signal for a state.
- Motion that will not stop: everything respects `prefers-reduced-motion`.
- A build step, a framework, or a third-party file. Installing stays "copy the
  folder".
- Loosening the Content-Security-Policy (`script-src 'self'; style-src 'self'`,
  no inline scripts or styles, no external fonts or images).

## Constraints

- Plain HTML, CSS and JavaScript in `monitor/public/`; the existing `h()`
  element helper and live updates over `EventSource('/api/events')` stay.
- Served files must have a whitelisted extension (`.html .js .css .svg`);
  subfolders of `public/` are already served.
- `install-monitor.sh`/`.ps1` copy `src`, `public` and `test`; a new
  subfolder of `public/` is copied with no installer change.
- Node 22 test runner; tests must keep passing on Linux, macOS and Windows CI.
- Light and dark themes both stay (follow the system setting, as today).

## Approaches considered

1. **Rewrite in plain HTML/CSS/JS, no libraries (chosen).** The pages already
   have their own element helper; shared pieces live in a `shared/` folder.
   Keeps copy-to-install and the strict CSP.
2. Vendor Preact + htm (about 5 KB, no build). Slightly tidier components, but
   a third-party file to keep updated and security-check for little gain.
3. React with a build step. Common in commercial dashboards, but every user or
   every release needs a build, and installing gets heavier; works against
   public adoption.

The owner picked 1, and the order monitor first, hub second.

## The design

The approved mockup is
`.superpowers/brainstorm/263620-1797099298/content/readable-v3.html`
(not committed; screenshots go in the README at the end).

### States and the robot

| Session data | Shown as | Robot |
|---|---|---|
| `status: waiting`, or a live (not failed, interrupted or finished) session with an open *blocking* blocker | ✋ Needs you (amber) | waving arm |
| `running` | ● Working (blue) | typing arms, blinking |
| `stalled` | ⏸ Stuck (orange) | still, eyes half-closed |
| `failed`, `interrupted` | ✕ Failed / ✕ Stopped (red) | red body, crossed eyes |
| `idle` | Idle (grey) | faded, still |
| `completed`, `ended` | ✓ Done (green) | smiling eyes, still |

Failed and interrupted win over an open blocker (the summary's `blocked`
flag is true for them too, so it is not used on its own). "Needs you" covers
questions, approval waits, permission denials and rate limits: all things the
user can act on. The bubble heading says which: "Asking you" for a question,
"Waiting for approval" for the approval hint, "Blocked" for the rest.
*(Builder-check call.)*

Robot body colour is the agent: orange for Claude Code, teal for Codex (red
overrides for failed). A subagent is a small robot. The robot is drawn by one
shared JS function that builds an inline SVG with the DOM (no `<use>` of an
external file: page CSS cannot reach inside a `<use>` copy, and a `<style>`
inside the SVG would break the CSP). States are CSS classes on the inline
SVG. *(Builder-check call.)* Animations are CSS only, paused under
`prefers-reduced-motion: reduce`. The robot is decorative (`aria-hidden`);
the state word carries the meaning.

### Page layout (top to bottom)

1. **Top bar:** title, read-only badge, search (focus with `/`), Floor/Cards
   switch, live/connection indicator. Project, agent and subagent filters move
   into a compact "Filters" menu next to search.
2. **Summary row:** five counts: Needs you, Working, Failed (failed, stalled
   and interrupted), Idle, Finished (within the history window). Each is a
   button that filters the view; clicking it again clears the filter. "Needs
   you" is highlighted when not zero.
3. **Needs-you banner:** one row per session needing the user (up to three,
   then "and N more"): robot, title, project, the open question in quotes, and
   an "Open session" button that opens the detail panel. Hidden when none.
4. **The view** (Floor or Cards, below).
5. **Legend:** agent colours, what small robots mean, keyboard shortcuts.

### Floor view (default)

- One "room" per project (project name, then a line of counts such as
  "1 needs you · 3 working · 1 failed"). Rooms are ordered by urgency, then
  most recent activity.
- A "desk" per active session (needs you, working, stuck, failed), sorted by
  urgency then recency. A desk shows: robot, bold title, state word, a speech
  bubble with a small heading ("Asking you" / "Doing now" / "What went wrong")
  and one sentence, a plan progress bar with "Step 3 of 5" when there is a
  plan, helper robots with "N helpers" when it has running subagents, and a
  footer with branch, short model name ("Opus", "Sonnet", "Codex") and "3 min
  ago".
- Idle and finished sessions sit on a **shelf** at the bottom of each room:
  small robots and "3 idle · 41 finished · show". "Show" expands them as
  desks.
- Subagents do not get their own desks; they appear as helper robots on their
  parent (each in its own pose) and are listed in the detail panel. A helper
  that failed or needs the user adds a line to the parent's footer ("1 helper
  failed") but does not change the parent's state. A subagent whose parent is
  not tracked gets its own desk, labelled as a helper.
- The summary counts, room count lines and filters count exactly what is
  shown as desks and cards, so clicking a count never shows nothing. The old
  subagent filter goes; folded helpers replace it.
- Needs-you desks have an amber border; failed desks a red one.

### Cards view

Subagents fold into their parent here too, as in Floor. The summary filter
decides what shows; with none selected, Cards shows active sessions plus an
"N idle · N finished · show" row at the end, like the shelf. The same information in a uniform card grid (three columns on wide screens),
each card led by a larger robot, sorted by urgency then recency, optionally
grouped by project (the existing "group by" setting). This is the view for
many sessions at once.

### Bubble text (in order of preference)

- Asking you: the latest open blocker's text.
- What went wrong: the most specific thing first: the latest open blocker's
  text, else the latest failed test, else the latest failed background
  command, else `statusReason` (which is only general text such as "Last turn
  ended with an error").
- Doing now: the plan's active step, else the latest running background
  command's description, else the latest tool activity (`activity.text`,
  e.g. "Running: npm test"), else the task.
- Prefixes such as "Waiting for your answer: Asking:" are stripped.
  *(Builder-check calls.)*
- Idle or finished: the task or final message's first sentence.

Text is plain: markdown links like `[repo#523](https://…)` render as the
label text (as a link in the detail panel), long text is clamped to two lines.

### Detail panel

Same content and order as today (task, final message, plan, subagents,
blockers, tests and checks, milestones, timeline), with:
- the robot and state word in the header;
- markdown links rendered as real links (`https` only, `rel="noopener
  noreferrer"`, opened in a new tab), everything else as text;
- sections that can be collapsed, remembered per section;
- technical details moved here from the card: pid, worktree, tool counts,
  context use.

### Today's features: where they go

- **Tabs** (Active / Needs attention / Finished / All) are replaced by the
  summary row's filters; "All" becomes clicking "show" on the shelf or the
  Cards end row. *(Builder-check call.)*
- **"Shared with team" tag** stays visible on the desk and card: it is a
  privacy signal. *(Builder-check call.)*
- **Background commands**: the desk footer says "2 commands running" or
  "1 command failed"; the list is in the panel. **Headless** and **last test**
  move to the panel. The process-scan and hub-error banner stays.

### Keyboard

`/` search · `j`/`k` or arrows move between desks or cards · Enter opens ·
Esc closes the panel or clears search · `f`/`c` switch Floor/Cards. Focus is
always visible; the panel traps focus while open and returns it on close.

### Remembered settings

View (Floor/Cards), filters and collapsed sections are kept in
`localStorage` under the existing `amd.` prefix.

### Responsiveness

Floor rooms stack in one column below about 1000 px; desks go to two then one
column; the summary row wraps. Usable at 375 px wide.

### Look

Dark and light themes from one set of design tokens (colours, spacing, radius,
type sizes) in `public/shared/tokens.css`. Body text 15 px, titles 15–16 px
bold, metadata 12.5–13 px. System fonts only.

## Files

- `monitor/public/index.html`, `app.js`, `style.css`: rewritten.
- `monitor/public/shared/tokens.css`, `robot.svg`, and the view helpers
  that the hub will reuse (state mapping, bubble text, markdown-to-text,
  relative time). These are what the hub change copies.
- `monitor/test/`: tests for the pure helpers (state mapping, bubble text
  choice, markdown link handling, urgency sort), run with the existing Node
  test runner. Shared helpers are written so Node can load them without a
  browser.
- `README.md` and `monitor/README.md`: new screenshots and the shortcuts.
  Screenshots come from made-up transcripts in `monitor/demo/` run with the
  existing `--claude-home` / `--codex-home` options, never from real sessions
  (the repo is public). No server change. *(Builder-check call.)*
- `CHANGELOG.md`: a line under Unreleased.

## Left to the builder

- Exact sizes, spacing and colours within the mockup's direction, and both
  themes' values.
- How the shared helpers are packaged so both the browser and Node tests load
  them (a plain script that sets a global and also `module.exports` when
  present is fine).
- The "Filters" menu's exact form.
- Whether "Finished" counts `ended` sessions too (they are finished but may
  not have succeeded; label accordingly).
