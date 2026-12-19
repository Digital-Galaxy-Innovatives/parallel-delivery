# Monitor Limits row: design

Status: approved, 2026-12-14. This is a short design.

## Why

The monitor shows what each session is doing, but not how much of each tool's allowance is left. The user wants to
see at a glance which agent has room before starting work, and when a blocked one comes back, without asking a
session.

## Scope

- **In:**
  - a "Limits" row in the monitor page;
  - reset times on rate-limited sessions;
  - the server reading it needs;
  - demo data and docs.
- **Out:**
  - sending limits to the team hub (they stay on this computer);
  - the Claude desktop app's own usage report, which the monitor cannot call;
  - changing the user's claude-hud settings, which is a separate step and needs the user's OK;
  - per-model weekly limits.

## Approaches

1. **Server reads limits, page shows them (chosen).** The server works out one limits record per tool from the files
   it already watches, and sends it to the page with the other live updates. This uses the same rules as the skill's
   usage scripts (#15).
2. **The page works it out from each session's data.** Rejected: the page would need every Codex session's raw readings
   and the Claude usage file, and the rules would live in browser code.
3. **The monitor runs the skill's `usage.sh` or `usage.ps1`.** Rejected: the monitor would start shells, wait about a
   minute per run on Windows, and depend on the skill being installed.

## Design

### What the server reads

The rules are the ones in `skill/parallel-delivery/references/preflight.md` ("Local agent usage").

- **Codex:** the newest `rate_limits` reading from the Codex session files the monitor already reads. Windows are mapped
  by `window_minutes`: 300 is the 5-hour window, 10080 is the weekly window. Each has `used_percent` and `resets_at`
  (epoch seconds).
- **Claude:** `~/.agent-usage/claude.json` when it exists, in claude-hud's snapshot format (`updated_at`, `five_hour`
  and `seven_day`, each with `used_percentage` and `resets_at`).
  - **Limit hits:** a "You've hit your 5-hour limit" or "session limit" message from the last five hours.
    - The reset time comes from the message text, read as local time. Any text after the time, such as
      "· out of usage credits", is ignored. If the time cannot be read, the hit lasts five hours.
  - **Weekly limit messages are not counted,** because they do not say which model they are for.
- **Codex limit hits:** a Codex rate-limit error with a reset still in the future.
- **Old readings:**
  - Once a window's reset time has passed, it counts as 0%.
  - A reading without a valid reset becomes unknown once the window's full length has passed since the reading.
  - Null windows are unknown.
- **Threshold:** `--usage-limit N` (default 90, accepting 50–100), the same meaning as `usage_limit` in `delivery.yml`.

The server sends a `limits` event, in the same way as `meta`, whenever the record changes. It is not part of what the
hub receives.

### The Limits row

The row sits under the summary row, with one entry per tool that has any reading or hit:

```
Limits   Codex   5h ▓▓▓▓░░░░ 41% · resets 9:30 pm   week ▓░░░░░░░ 7% · resets Sat     as of 4 min ago
         Claude  5-hour limit hit · resets 7:20 pm · in 2h 14m
```

- **Each window** has a thin bar plus the percentage, and its reset time in local time. The bar is amber at 75% and
  above, and red at the threshold. Bar colour is never the only signal: the entry also says "near limit" or "over
  limit" in words.
- **Claude without the usage file** shows "No limit hit" or the active hit with a countdown. A small "Set up Claude
  usage" link opens the docs section about claude-hud's `externalUsageWritePath`.
- **Countdowns** tick with the page's one-second ticker, changing text only.
- **Hidden** when neither tool has a reading or a hit and no other tools are listed.
- **Other tools** (added 2026-12-14): tools that keep no local usage record, such as Antigravity, OpenCode or Cursor.
  They are listed by name from the config option `limitsOtherTools` (a list of display names, default empty), each as
  "Antigravity · not tracked". A tooltip and screen-reader text explain: "keeps no local usage record; it is switched
  away from only when it reports a limit error". Nothing is detected or read for them.
- **Screen readers:** the row is a labelled region, and its text reads naturally, for example "Codex 5-hour window,
  41% used, resets 9:30 pm".
- **Layout:** it works at 375 px wide and in both themes.

### Sessions

A session that is rate-limited shows "resets 7:20 pm" in its bubble and in the detail panel's blocker line, when the
reset is known.

### Demo and docs

- **Demo:** `npm run demo` gets a synthetic Codex reading (one window near its limit) and a Claude 5-hour hit with a
  future reset, so the row can be checked without real data.
- **Docs:** the monitor's README and a CHANGELOG line.

## Left to the builder

- The exact layout and wording of the row, within the sketch above.
- How the server shares code with the session adapters.
- How often the Claude usage file is re-read. It is watched like the transcripts.
