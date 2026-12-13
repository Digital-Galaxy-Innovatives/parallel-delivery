'use strict';
const { stripAnsi } = require('./util');

const MAX_LINES = 10;

// A count: "45/120", "[12/40]", "(3 of 9)". Group 1/4 = optional opening bracket, 2 = done, 3 = total.
// Rejections built into the pattern:
//  - lookbehind: no word character, "/", "." or ":" directly before (dates 2026/12/13, paths src/1/2,
//    URLs https://x/1/2, versions v1.2/3, "a1/2b")
//  - lookahead: the same set directly after (a/b/c chains, "1/2/file.js", "1/2b", "3/9.5")
const COUNT = /(?<![\w/.:])([[(])?(\d+)(?:\/|\s+of\s+)(\d+)[\])]?(?![\w/.:])/gi;

// A percentage: "37%", "37.5%". Lookbehind keeps it a whole number ("a50%", "1.5.5%" don't count).
const PERCENT = /(?<![\w.])(\d+(?:\.\d+)?)%/g;

const MONTH_OR_DAY = /\b(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?|mon(?:day)?|tue(?:s(?:day)?)?|wed(?:nesday)?|thu(?:r(?:s(?:day)?)?)?|fri(?:day)?|sat(?:urday)?|sun(?:day)?)\b/i;

/** Does the line carry a date or time cue around the count at [start, end)? */
function hasDateCue(text, start, end) {
  return /\b(?:19|20)\d{2}\b/.test(text) // 4-digit year
    || /\b\d{1,2}:\d{2}\b/.test(text) // clock time
    || MONTH_OR_DAY.test(text) // month or weekday name
    || /\b(?:on|at)\s+$/i.test(text.slice(0, start)) // "on 12/13"
    || /^\s+at\b/i.test(text.slice(end)); // "12/13 at"
}

/** Newest clear count or percentage in one line, as { at, value }, or null. */
function matchLine(text) {
  let best = null;
  for (const m of text.matchAll(COUNT)) {
    const done = Number(m[2]), total = Number(m[3]);
    if (total < 2 || done > total) continue; // "1/1", "100/0", "5/3" are not progress
    // a bare "12/13" could be month/day: reject it only when the line also has a date or time cue
    const bracketed = !!m[1] || /of/i.test(m[0]);
    if (!bracketed && done >= 1 && done <= 12 && total <= 31 && hasDateCue(text, m.index, m.index + m[0].length)) continue;
    best = { at: m.index, value: { done, total } };
  }
  for (const m of text.matchAll(PERCENT)) {
    const pct = Number(m[1]);
    if (pct > 100) continue; // "120%" is not progress
    if (!best || m.index > best.at) best = { at: m.index, value: { pct } };
  }
  return best;
}

/**
 * Real progress from the tail of a command's output, never estimated.
 * Scans from the last line back (at most 10) and returns the newest clear match.
 * @param {string[]} lines
 * @returns {{done:number,total:number}|{pct:number}|null}
 */
function parseProgress(lines) {
  if (!Array.isArray(lines) || !lines.length) return null;
  for (let i = lines.length - 1, n = 0; i >= 0 && n < MAX_LINES; i--, n++) {
    // progress bars rewrite one line with \r: only the last non-empty segment is current
    const segs = stripAnsi(String(lines[i] ?? '')).split('\r').filter((s) => s.trim());
    if (!segs.length) continue;
    const hit = matchLine(segs[segs.length - 1]);
    if (hit) return hit.value;
  }
  return null;
}

module.exports = { parseProgress };
