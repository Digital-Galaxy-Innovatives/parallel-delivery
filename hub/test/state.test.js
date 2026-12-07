'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { HubState } = require('../src/state');

const A = { id: 'devA', developer: 'Asha', device: 'laptop' };
const B = { id: 'devB', developer: 'Bo', device: 'desktop' };
const s = (key, extra = {}) => ({ key, status: 'running', project: 'github.com/org/app', ...extra });
const body = (o) => ({ full: false, truncated: false, sessions: [], removed: [], sentAt: 0, ...o });

function clock(t = 1000000) {
  const c = () => t;
  c.add = (ms) => (t += ms);
  return c;
}

test("full snapshot replaces a device's sessions unless truncated", () => {
  const now = clock();
  const st = new HubState({ now, historyMs: 3600000 });
  st.ingest(A, body({ full: true, sessions: [s('x'), s('y')] }));
  assert.equal(st.list().length, 2);
  st.ingest(A, body({ full: true, truncated: true, sessions: [s('y')] }));
  assert.deepEqual(st.list().map((r) => r.key).sort(), ['devA:x', 'devA:y']);
  st.ingest(A, body({ full: true, sessions: [s('y')] }));
  assert.deepEqual(st.list().map((r) => r.key), ['devA:y']);
  st.ingest(A, body({ removed: ['y'] }));
  assert.equal(st.list().length, 0);
});

test('rows carry developer, device and online state from the token record', () => {
  const st = new HubState({ now: clock(), historyMs: 3600000 });
  st.ingest(A, body({ sessions: [s('x', { developer: 'Mallory', device: 'fake' })] }));
  const [r] = st.list();
  assert.equal(r.developer, 'Asha');
  assert.equal(r.device, 'laptop');
  assert.equal(r.deviceOnline, true);
  assert.equal(r.sessionKey, 'x');
});

test("a device cannot touch another device's sessions", () => {
  const st = new HubState({ now: clock(), historyMs: 3600000 });
  st.ingest(A, body({ sessions: [s('x')] }));
  st.ingest(B, body({ removed: ['x'] }));
  st.ingest(B, body({ full: true, sessions: [] }));
  assert.deepEqual(st.list().map((r) => r.key), ['devA:x']);
});

test('device clock skew does not affect offline', () => {
  const now = clock();
  const st = new HubState({ now, historyMs: 24 * 3600000 });
  st.ingest(A, body({ sentAt: now() - 10 * 3600000, sessions: [s('x')] }));
  st.sweep();
  assert.equal(st.list()[0].deviceOnline, true);
  now.add(181000);
  st.sweep();
  assert.equal(st.list()[0].deviceOnline, false);
  assert.equal(st.devices()[0].online, false);
});

test('silent devices are dropped after historyMs', () => {
  const now = clock();
  const st = new HubState({ now, historyMs: 3600000 });
  const removed = [];
  st.on('remove', (r) => removed.push(r.key));
  st.ingest(A, body({ sessions: [s('x')] }));
  now.add(3600001);
  st.sweep();
  assert.equal(st.list().length, 0);
  assert.deepEqual(removed, ['devA:x']);
});

test('emits session and device events', () => {
  const st = new HubState({ now: clock(), historyMs: 3600000 });
  const ev = [];
  st.on('session', (r) => ev.push(['session', r.key]));
  st.on('device', (d) => ev.push(['device', d.device]));
  st.ingest(A, body({ sessions: [s('x')] }));
  assert.deepEqual(ev, [['device', 'laptop'], ['session', 'devA:x']]);
});

test('a session without a usable project still gets a string project', () => {
  const st = new HubState({ now: clock(), historyMs: 3600000 });
  st.ingest(A, body({ sessions: [s('x', { project: null }), s('y', { project: 42 })] }));
  for (const r of st.list()) assert.equal(r.project, '(unknown project)');
});
