'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { tmpdir, jl } = require('./helpers');
const { Store } = require('../src/store');
const { SessionState } = require('../src/session');
const codex = require('../src/adapters/codex');
const claude = require('../src/adapters/claude');
const { codexReading, claudeReading, codexHit, claudeHit, toolLimits } = require('../src/limits');
const { limitsRows, countdownText } = require('../public/shared/view');

const HOUR = 3600000;
const WEEK = 168 * HOUR;
const NOW = Date.UTC(2026, 0, 2, 18);
const iso = (ms) => new Date(ms).toISOString();
const window = (used, resetsAt) => ({ used, resetsAt });
const readingRecord = (at, used) => ({ type: 'event_msg', timestamp: iso(at), payload: {
  type: 'token_count', rate_limits: { primary: { window_minutes: 300, used_percent: used } },
} });

function transcript(store, adapter, file, mtimeMs, records) {
  const state = new SessionState(adapter.name, file);
  state.file = file;
  let lines = records.map(JSON.stringify);
  state.tailer = { poll() {
    const result = { head: [], lines, mtimeMs };
    lines = [];
    return result;
  } };
  store.sessions.set(state.key, { state, adapter, desc: { file, mtimeMs }, nextPollAt: 0 });
  return state.key;
}

test('a record appended during a scan becomes visible when the poll clock catches up', () => {
  let now = NOW;
  const at = now + 1;
  const store = new Store({}, { now: () => now });
  const codexKey = transcript(store, codex, 'rollout-codex.jsonl', at, [
    readingRecord(at, 93),
    { type: 'event_msg', timestamp: iso(at), payload: { type: 'error', code: 'rate_limit_reached', resets_at: (now + HOUR) / 1000 } },
  ]);
  const claudeKey = transcript(store, claude, 'claude.jsonl', at, [
    { type: 'assistant', timestamp: iso(at), message: { content: [{ type: 'text', text: "You've hit your session limit · resets 7:23 pm" }] } },
  ]);
  store.tick({ force: true });
  assert.equal(store.limits().codex, null);
  assert.equal(store.limits().claude, null);
  assert.equal(store.detail(codexKey).tokens.rateUsedPct, null);
  for (const key of [codexKey, claudeKey]) {
    const detail = store.detail(key);
    assert.ok(detail.blockers.every((b) => !b.open));
    assert.doesNotMatch(JSON.stringify(detail), /limit hit|7:23 pm/i);
  }

  now = at;
  store.tick({ force: true });
  assert.equal(store.limits().codex.short.used, 93);
  assert.equal(store.detail(codexKey).tokens.rateUsedPct, 93);
  assert.equal(store.limits().codex.hit.at, at);
  assert.equal(store.limits().claude.hit.at, at);
  for (const key of [codexKey, claudeKey]) assert.ok(store.detail(key).blockers.some((b) => b.open));
});

test('Codex uses file mtime first and the last reading in file order, within the 20 newest files', () => {
  const store = new Store({}, { now: () => NOW });
  const empty = Array.from({ length: 19 }, (_, i) => transcript(store, codex, `empty-${i}.jsonl`, NOW - i, []));
  const older = transcript(store, codex, 'older.jsonl', NOW - 21, [readingRecord(NOW - 100, 94)]);
  const newer = transcript(store, codex, 'newer.jsonl', NOW - 20, [readingRecord(NOW - 200, 91), readingRecord(NOW - 300, 82)]);
  store.tick({ force: true });
  assert.equal(store.limits().codex.short.used, 82);
  assert.equal(store.limits().codex.readingAt, NOW - 300);

  store.sessions.delete(newer);
  transcript(store, codex, 'empty-20.jsonl', NOW - 19, []);
  store.tick({ force: true });
  assert.equal(store.limits().codex, null);
  store.sessions.delete(empty[0]);
  store.tick({ force: true });
  assert.ok(store.sessions.has(older));
  assert.equal(store.limits().codex.short.used, 94);
});

test('a future-dated hit replaces the previous blocker when it becomes publishable', () => {
  let now = NOW;
  const store = new Store({}, { now: () => now });
  const key = transcript(store, codex, 'rollout-codex.jsonl', now, [
    { type: 'event_msg', timestamp: iso(now), payload: { type: 'error', code: 'rate_limit_reached', resets_at: (now + HOUR) / 1000 } },
    { type: 'event_msg', timestamp: iso(now + 1), payload: { type: 'error', code: 'rate_limit_reached', resets_at: (now + 2 * HOUR) / 1000 } },
  ]);
  store.tick({ force: true });
  assert.deepEqual(store.detail(key).blockers.filter((b) => b.open).map((b) => b.resetsAt), [NOW + HOUR]);
  now++;
  store.tick({ force: true });
  assert.deepEqual(store.detail(key).blockers.filter((b) => b.open).map((b) => b.resetsAt), [NOW + 2 * HOUR]);
});

test('Codex can find a reading in the skipped part of a large transcript', (t) => {
  const root = tmpdir('amd-limits-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'rollout-large.jsonl');
  const filler = Array.from({ length: 6 }, () => ({ type: 'reasoning', text: 'x'.repeat(100_000) }));
  fs.writeFileSync(file, jl([readingRecord(NOW - 100, 97), ...filler.slice(0, 3), readingRecord(NOW - 200, 56), ...filler.slice(3)]));
  fs.utimesSync(file, new Date(NOW), new Date(NOW));
  const store = new Store({ initialWindowMB: 0.1 }, { now: () => NOW });
  const desc = { id: 'large', agent: 'codex', file, mtimeMs: NOW };
  const state = codex.create(desc, store.cfg);
  store.sessions.set(state.key, { state, adapter: codex, desc });
  store.tick({ force: true });
  assert.ok(store.list()[0].historyTruncated);
  assert.equal(store.limits().codex.short.used, 56);
});

test('Codex maps windows by length, including swapped and null windows', () => {
  const at = NOW - HOUR;
  const reading = codexReading({ timestamp: iso(at), payload: { rate_limits: {
    primary: { window_minutes: 10080, used_percent: 9, resets_at: (NOW + 36 * HOUR) / 1000 },
    secondary: { window_minutes: 300, used_percent: 78, resets_at: (NOW + HOUR) / 1000 },
  } } });
  assert.deepEqual(toolLimits(reading, [], NOW), {
    readingAt: at, short: window(78, NOW + HOUR), long: window(9, NOW + 36 * HOUR), hit: null,
  });
  const missing = codexReading({ timestamp: iso(at), rate_limits: { primary: null, secondary: { window_minutes: 60, used_percent: 4 } } });
  assert.equal(toolLimits(missing, [], NOW).short, null);
  assert.equal(toolLimits(missing, [], NOW).long, null);
  assert.equal(codexReading({ timestamp: iso(at), rate_limits: [] }), null);
});

test('expired windows are zero and a stale short reading can keep a usable week', () => {
  const at = NOW - 6 * HOUR;
  const reading = claudeReading({ updated_at: iso(at), five_hour: { used_percentage: 99, resets_at: 'invalid' }, seven_day: { used_percentage: 84.5, resets_at: iso(NOW) } });
  assert.deepEqual(toolLimits(reading, [], NOW), { readingAt: at, short: null, long: window(0, null), hit: null });
  const withoutReset = claudeReading({ updated_at: iso(at), five_hour: null, seven_day: { used_percentage: 84.5 } });
  assert.deepEqual(toolLimits(withoutReset, [], NOW).long, window(84.5, null));
  assert.equal(toolLimits(withoutReset, [], at + WEEK).long, null);
});

test('rejects invalid percentages, future readings and readings older than the window start', () => {
  const reading = claudeReading({ updated_at: iso(NOW - HOUR), five_hour: { used_percentage: 12, resets_at: iso(NOW + 5 * HOUR) }, seven_day: { used_percentage: '12' } });
  assert.deepEqual(toolLimits(reading, [], NOW), { readingAt: NOW - HOUR, short: null, long: null, hit: null });
  assert.equal(toolLimits(reading, [], NOW - 2 * HOUR), null);
  assert.equal(claudeReading({ updated_at: 'yesterday' }), null);
});

test('Claude hits use local time, roll over midnight and ignore trailing credit text', () => {
  const at = NOW + 5 * HOUR;
  const hit = claudeHit("You've hit your 5-hour limit · resets 1:20 am (local) · out of usage credits", at, 0);
  const reset = Date.UTC(2026, 0, 3, 1, 20);
  assert.deepEqual(hit, { at, resetsAt: reset, until: reset });
  assert.equal(claudeHit("You've hit your session limit · resets 1:20 am", at, -60).resetsAt, reset - HOUR);
  assert.equal(toolLimits(null, [hit], reset - 1).hit, hit);
  assert.equal(toolLimits(null, [hit], reset), null);
  assert.equal(claudeHit("You've hit your weekly limit · resets 1 am", at, 0), null);
  const fallback = claudeHit('You’ve hit your session limit · resets eventually', at, 0);
  assert.deepEqual(fallback, { at, resetsAt: null, until: at + 5 * HOUR });
  const late = claudeHit("You've hit your 5-hour limit · resets Jan 1, 2 am", Date.UTC(2026, 11, 31, 23), 0);
  assert.equal(late.resetsAt, Date.UTC(2027, 0, 1, 2));
  const later = claudeHit("You've hit your session limit · resets 11 am", at, 0);
  const afterFiveHours = at + 5 * HOUR;
  assert.equal(later.until, later.resetsAt);
  const claude = toolLimits(null, [later], afterFiveHours);
  assert.equal(claude.hit, later);
  const [{ countdownAt }] = limitsRows({ claude }, afterFiveHours);
  assert.equal(countdownText(countdownAt, afterFiveHours), 'in 7h 00m');
  assert.equal(toolLimits(null, [later], later.resetsAt), null);
  assert.equal(claudeHit("You've hit your session limit · resets 7 pm. Additional credits are exhausted", at, 0).until, afterFiveHours);
});

test('Codex recognizes structured errors and picks the latest active reset', () => {
  const rec = (payload) => ({ timestamp: iso(NOW), payload: { type: 'error', ...payload } });
  const first = codexHit(rec({ error: { code: 'usage_limit_reached', resets_at: (NOW + HOUR) / 1000 } }), 0);
  const second = codexHit(rec({ message: 'Too many requests. Try again at 8 pm' }), 0);
  assert.deepEqual(first, { at: NOW, resetsAt: NOW + HOUR, until: NOW + HOUR });
  assert.equal(second.resetsAt, NOW + 2 * HOUR);
  assert.equal(toolLimits(null, [second, first], NOW).hit, second);
  assert.equal(toolLimits(null, [first], NOW + HOUR), null);
  assert.equal(codexHit(rec({ message: 'Connection interrupted' }), 0), null);
  assert.equal(codexHit({ ...rec({}), payload: { type: 'token_count', message: 'Rate limit' } }, 0), null);
  const completion = { ...rec({}), payload: { type: 'task_complete', error: { code: 'usage_limit_reached', resets_at: (NOW + HOUR) / 1000 } } };
  assert.deepEqual(codexHit(completion, 0), first);
});
