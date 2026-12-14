'use strict';

// All times passed between the store and page are epoch milliseconds.
const FIVE_HOURS = 5 * 3600000;
const WEEK = 7 * 24 * 3600000;
const DEFAULT_USAGE_LIMIT = 90;
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

function usageThreshold(value) {
  return /^(?:[5-9]\d|100)$/.test(String(value)) ? Number(value) : DEFAULT_USAGE_LIMIT;
}

function epochMs(value) {
  if (typeof value === 'number' || (typeof value === 'string' && /^\d{1,12}$/.test(value))) {
    const seconds = Number(value);
    return Number.isInteger(seconds) && seconds >= 0 && seconds <= 253402300799 ? seconds * 1000 : null;
  }
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(value)) return null;
  const ms = Date.parse(value);
  const day = new Date(value.slice(0, 10));
  return Number.isFinite(ms) && Number.isFinite(+day) && day.toISOString().startsWith(value.slice(0, 10)) ? ms : null;
}

function windowFrom(entry, field) {
  const used = entry?.[field];
  return Number.isFinite(used) && used >= 0 ? { used, resetsAt: epochMs(entry.resets_at) } : null;
}

function codexReading(record) {
  const limits = record.payload?.rate_limits ?? record.rate_limits;
  const at = epochMs(record.timestamp);
  if (!limits || typeof limits !== 'object' || Array.isArray(limits) || at == null) return null;
  const windows = new Map();
  for (const entry of [limits.primary, limits.secondary]) {
    if (entry?.window_minutes === 300 || entry?.window_minutes === 10080) windows.set(entry.window_minutes, entry);
  }
  return { at, short: windowFrom(windows.get(300), 'used_percent'), long: windowFrom(windows.get(10080), 'used_percent') };
}

function claudeReading(snapshot) {
  const at = epochMs(snapshot?.updated_at);
  return at == null ? null : { at, short: windowFrom(snapshot.five_hour, 'used_percentage'), long: windowFrom(snapshot.seven_day, 'used_percentage') };
}

function currentWindow(window, at, length, now) {
  if (!window) return null;
  const { resetsAt } = window;
  if (resetsAt == null) return now - at >= length ? null : window;
  if (at < resetsAt - length) return null;
  return resetsAt <= now ? { used: 0, resetsAt: null } : window;
}

// Apply the computer's current offset to the date and time in the transcript.
function textReset(text, at, offset) {
  const match = /\b(?:resets(?: at)?|try again at)\s+(?:([a-z]{3})\s+(\d{1,2}),?\s+)?(\d{1,2})(?::(\d\d))?\s*([ap])m(?:\s*\([^)]+\))?\s*[.!]?\s*$/i.exec(text);
  if (!match) return null;
  const [, monthText, dayText, hourText, minuteText, meridiem] = match;
  const hour = Number(hourText);
  const minute = Number(minuteText ?? 0);
  if (hour < 1 || hour > 12 || minute > 59) return null;
  const shift = offset * 60000;
  const local = new Date(at - shift);
  const month = monthText ? MONTHS.indexOf(monthText.toLowerCase()) : local.getUTCMonth();
  const day = dayText ? Number(dayText) : local.getUTCDate();
  const year = local.getUTCFullYear() + Number(local.getUTCMonth() === 11 && month === 0);
  const target = new Date(0);
  target.setUTCFullYear(year, month, day);
  target.setUTCHours(hour % 12 + (meridiem.toLowerCase() === 'p' ? 12 : 0), minute);
  if (month < 0 || target.getUTCDate() !== day || target.getUTCMonth() !== month) return null;
  const reset = +target + shift;
  return !monthText && reset <= at ? reset + 24 * 3600000 : reset;
}

function claudeHit(text, at, offset) {
  if (typeof text !== 'string' || !Number.isFinite(at)) return null;
  const match = /^\s*you(?:['’]ve| have) hit your (?:5-hour|session) limit(?:\s*·\s*|\s*$)/i.exec(text);
  if (!match) return null;
  const resetsAt = textReset(text.slice(match[0].length).split('·', 1)[0], at, offset);
  return { at, resetsAt, until: Math.min(resetsAt ?? Infinity, at + FIVE_HOURS) };
}

function codexHit(record, offset) {
  const p = record.payload || {};
  if (record.type !== 'error' && p.type !== 'error' && !(p.type === 'task_complete' && p.error)) return null;
  const at = epochMs(record.timestamp);
  if (at == null) return null;
  const error = p.error ?? record.error;
  const message = p.message ?? error?.message ?? record.message ?? (typeof error === 'string' ? error : '');
  const codes = [p.code, error?.code, p.codex_error_info, record.code];
  const hit = codes.some((code) => /^(?:usage|rate)_limit_(?:reached|exceeded)$/i.test(code))
    || /you(?:['’]ve| have) hit your .*limit|(?:usage|rate)[ _-]limit|too many requests|\b429\b/i.test(message);
  if (!hit) return null;
  const resetsAt = epochMs(p.resets_at ?? error?.resets_at ?? record.resets_at) ?? textReset(message, at, offset);
  return { at, resetsAt, until: resetsAt ?? at + FIVE_HOURS };
}

/** `now` is injected by the caller. No clock fields change between polls unless a window or hit expires. */
function toolLimits(reading, hits, now) {
  let hit = null;
  for (const h of hits) {
    if (h.at > now || h.until <= now) continue;
    const reset = h.resetsAt ?? h.until;
    const best = hit?.resetsAt ?? hit?.until;
    if (!hit || reset > best || (reset === best && h.at > hit.at)) hit = h;
  }
  const readingAt = reading && reading.at <= now ? reading.at : null;
  if (readingAt == null && !hit) return null;
  return {
    readingAt,
    short: readingAt == null ? null : currentWindow(reading.short, readingAt, FIVE_HOURS, now),
    long: readingAt == null ? null : currentWindow(reading.long, readingAt, WEEK, now),
    hit,
  };
}

module.exports = { FIVE_HOURS, DEFAULT_USAGE_LIMIT, usageThreshold, codexReading, claudeReading, codexHit, claudeHit, toolLimits };
