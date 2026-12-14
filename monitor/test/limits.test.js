'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { codexReading, claudeReading, codexHit, claudeHit, toolLimits } = require('../src/limits');

const HOUR = 3600000;
const WEEK = 168 * HOUR;
const NOW = Date.UTC(2026, 0, 2, 18);
const iso = (ms) => new Date(ms).toISOString();
const window = (used, resetsAt) => ({ used, resetsAt });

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
  assert.equal(toolLimits(null, [later], at + 5 * HOUR), null);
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
