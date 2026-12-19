'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { Store } = require('../src/store');
const { ProcessTable } = require('../src/procs');
const { Tailer } = require('../src/tail');
const { loadConfig } = require('../src/config');
const codex = require('../src/adapters/codex');
const { SessionState } = require('../src/session');
const { fakeHomes, jl, iso, codexRecords, tmpdir } = require('./helpers');

function cfgFor(homes, extra = []) {
  return loadConfig({ argv: ['--claude-home', homes.claudeHome, '--codex-home', homes.codexHome, ...extra], env: homes.env });
}

/** A process table whose contents the test controls. */
function fakeProcs(rows, { alive } = {}) {
  const t = new ProcessTable({ runner: async () => rows(), probe: alive || (() => true) });
  return t;
}

test('claude: when the registry entry vanishes and the PID is gone, the session is dead, not "running"', async () => {
  const homes = fakeHomes();
  const registryFile = path.join(homes.claudeHome, 'sessions', `${process.pid}.json`);
  let running = true;
  const procs = fakeProcs(() => (running ? [{ pid: process.pid, ppid: 0, name: 'node', start: Date.now() - 1000, cmd: 'claude' }] : []), { alive: () => running });
  const store = new Store(cfgFor(homes), { procs });
  await store.prime();
  assert.equal(store.list().find((s) => s.agent === 'claude').status, 'running');

  // Claude exits: its registry file is removed and the process disappears (mid-turn, per the fixture).
  fs.rmSync(registryFile);
  running = false;
  await procs.refresh();
  store.discover();
  store.tick({ force: true });
  const c = store.list().find((s) => s.agent === 'claude');
  assert.equal(c.alive, false);
  assert.equal(c.status, 'interrupted');
  assert.equal(c.pid, process.pid, 'the last known PID is kept');
  store.stop();
});

test('claude: a registered, alive session stays tracked even when its transcript is older than the history window', async () => {
  const homes = fakeHomes();
  const old = new Date(Date.now() - 5 * 86400000);
  fs.utimesSync(homes.claudeFile, old, old);
  const procs = fakeProcs(() => [{ pid: process.pid, ppid: 0, name: 'node', start: Date.now() - 1000, cmd: 'claude' }]);
  const store = new Store(cfgFor(homes, ['--history-hours', '1']), { procs });
  await store.prime();
  assert.ok(store.list().some((s) => s.agent === 'claude'), 'live session kept');

  // …but once it is not alive, the same stale transcript ages out.
  fs.rmSync(path.join(homes.claudeHome, 'sessions', `${process.pid}.json`));
  const dead = fakeProcs(() => []);
  const store2 = new Store(cfgFor(homes, ['--history-hours', '1']), { procs: dead });
  await store2.prime();
  assert.ok(!store2.list().some((s) => s.agent === 'claude'));
  store.stop();
  store2.stop();
});

test('large transcripts: head window gives identity only; state from skipped records does not leak', async () => {
  const homes = fakeHomes({ withClaudeLive: false });
  const base = { sessionId: homes.sessionId, cwd: homes.repo, gitBranch: 'feature/demo', version: '2.1.0', entrypoint: 'cli' };
  const t0 = Date.now() - 120000;
  const rec = (i, o) => ({ ...base, timestamp: iso(t0 + i), isSidechain: false, ...o });
  const lines = [];
  lines.push(rec(0, { type: 'user', message: { role: 'user', content: 'First task: build everything' } }));
  // left unresolved in the head: a question and an edit that were answered somewhere in the skipped middle
  lines.push(rec(1, { type: 'assistant', message: { id: 'h1', role: 'assistant', stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'q1', name: 'AskUserQuestion', input: { questions: [{ question: 'Old question?' }] } }, { type: 'tool_use', id: 'e1', name: 'Edit', input: { file_path: '/x' } }] } }));
  for (let i = 0; i < 3000; i++) lines.push(rec(2 + i, { type: 'assistant', message: { id: 'f' + i, role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'filler '.repeat(20) }] } }));
  lines.push(rec(5000, { type: 'user', message: { role: 'user', content: 'Second prompt' } }));
  lines.push(rec(5001, { type: 'assistant', message: { id: 'z', role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'Finished the second prompt.' }] } }));
  fs.writeFileSync(homes.claudeFile, jl(lines));
  assert.ok(fs.statSync(homes.claudeFile).size > 600 * 1024, 'fixture must exceed head + tail windows');

  const store = new Store(cfgFor(homes, ['--no-codex']), { procs: fakeProcs(() => []) });
  store.cfg.initialWindowMB = 0.1; // ~100 KB tail window
  await store.prime();
  const s = store.list()[0];
  assert.equal(s.historyTruncated, true);
  assert.equal(s.task, 'First task: build everything', 'identity comes from the head');
  assert.equal(s.blockers.length, 0, 'no phantom question from the head');
  assert.notEqual(s.status, 'waiting');
  assert.equal(s.status, 'idle', 'turn closed, liveness unknown, file recent → idle (not waiting, not stalled)');
  assert.match(s.finalMessage, /second prompt/);
  store.stop();
});

test('tailer: head and tail windows never overlap (no record is applied twice)', () => {
  const f = path.join(tmpdir(), 'overlap.jsonl');
  const lines = Array.from({ length: 400 }, (_, i) => JSON.stringify({ i, pad: 'y'.repeat(60) }));
  fs.writeFileSync(f, lines.join('\n') + '\n'); // ~32 KB
  // file is larger than the tail window but smaller than window + head: read once, whole
  const t = new Tailer(f, { initialWindow: 20000, headBytes: 20000 });
  const r = t.poll();
  assert.equal(r.head.length, 0);
  assert.equal(r.lines.length, 400);
  const seen = new Set(r.lines.map((l) => JSON.parse(l).i));
  assert.equal(seen.size, 400);
});

test('codex: finds a thread that was created on an old day but is still being written', async () => {
  const homes = fakeHomes();
  const d = new Date(Date.now() - 30 * 86400000); // created a month ago, still being appended to
  const dir = path.join(homes.codexHome, 'sessions', String(d.getFullYear()), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0'));
  fs.mkdirSync(dir, { recursive: true });
  const id = crypto.randomUUID();
  const file = path.join(dir, `rollout-old-${id}.jsonl`);
  fs.writeFileSync(file, jl(codexRecords({ id, cwd: homes.repo, t0: Date.now() - 86400000 * 3 }).slice(0, 4)));
  const store = new Store(cfgFor(homes), { procs: fakeProcs(() => []) });
  await store.prime();
  assert.ok(store.list().some((s) => s.id === id), 'resumed old-folder rollout is discovered via its mtime');
  store.stop();
});

test('codex: a resumed exec is matched by the thread id in its command line; unmatched-but-active is not "dead"', () => {
  const now = Date.now();
  const mk = (id, metaAgeMs, mtimeAgoMs) => {
    const s = new SessionState('codex', id);
    s.headless = true;
    s.metaTs = now - metaAgeMs;
    s.fileMtime = now - mtimeAgoMs;
    return s;
  };
  const resumed = mk('11111111-aaaa-bbbb-cccc-222222222222', 3 * 3600000, 2000);
  const writingUnmatched = mk('33333333-aaaa-bbbb-cccc-444444444444', 3 * 3600000, 5000);
  const quietUnmatched = mk('55555555-aaaa-bbbb-cccc-666666666666', 3 * 3600000, 10 * 60000);
  const procs = {
    ok: true,
    byPid: new Map([[77, 1]]),
    list: [{ pid: 77, name: 'codex.exe', start: now - 60000, cmd: `"C:\\x\\codex.exe" exec resume ${resumed.id} "continue"` }],
  };
  codex.bindProcesses([resumed, writingUnmatched, quietUnmatched], procs, now);
  assert.equal(resumed.pid, 77);
  assert.equal(resumed.pidConfidence, 'exact');
  assert.equal(resumed.alive, true);
  assert.equal(writingUnmatched.alive, null, 'still being written: unknown, never "exited"');
  assert.equal(quietUnmatched.alive, false);
});

test('process table: PID reuse is rejected; free probe catches a process that exited after the last scan', () => {
  let t = 1_000_000;
  let exists = true;
  const table = new ProcessTable({ runner: async () => [], probe: () => exists, now: () => t });
  table.ok = true;
  table.updatedAt = t;
  table.byPid = new Map([[10, { pid: 10, start: 5000 }]]);
  assert.equal(table.isAlive(10, 5000), true);
  assert.equal(table.isAlive(10, 900000), false, 'same PID, different start time → reused');
  t += 10000;
  exists = false;
  assert.equal(table.isAlive(10, 5000), false, 'gone since the last scan');
  assert.equal(table.isAlive(999, 5000), false, 'unknown PID that does not exist');
  exists = true;
  assert.equal(table.isAlive(999, t - 100), true, 'started after the last scan → alive');
  assert.equal(table.isAlive(999, 1000), false, 'predates the scan yet absent → a reused PID');
  table.ok = false;
  assert.equal(table.isAlive(10, 5000), null, 'untrusted table → unknown');
});
