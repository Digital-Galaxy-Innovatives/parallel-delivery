'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { makeScrubber } = require('../src/scrub');
const { toWire, fitSnapshot, WIRE_KEYS } = require('../src/wire');

const scrub = makeScrubber({ roots: ['C:\\Users\\Asha\\Git\\app'], home: 'C:\\Users\\Asha', user: 'Asha' });
const hashKey = (k) => crypto.createHash('sha256').update(`dev1:${k}`).digest('hex').slice(0, 24);

test('scrubs windows path forms', () => {
  assert.equal(scrub('node C:\\Users\\Asha\\Git\\app\\src\\x.js'), 'node <repo>/src/x.js');
  assert.equal(scrub('open c:/users/asha/notes/todo.md'), 'open ~/notes/todo.md');
  assert.equal(scrub('copy \\\\server\\share\\deep\\file.txt'), 'copy …/deep/file.txt');
  assert.equal(scrub('/var/lib/data/x.db failed'), '…/data/x.db failed');
  assert.equal(scrub('ASHA ran it; description stays'), '<user> ran it; description stays');
  assert.equal(scrub('see https://github.com/org/repo/pull/3'), 'see https://github.com/org/repo/pull/3');
  assert.equal(scrub('in C:\\Users\\Asha\\Git\\app'), 'in <repo>');
});

test('a short user name is not scrubbed as a word', () => {
  const s = makeScrubber({ roots: [], home: '/home/al', user: 'al' });
  assert.equal(s('al said all is well; /home/al/x'), 'al said all is well; ~/x');
});

const P = 'C:\\Users\\Asha\\Git\\app';
function fullSummary() {
  return {
    key: 'claude:3f57-sub', agent: 'claude', id: '3f57-sub', name: 'Fix login', task: `Run ${P}\\run.ps1 for Asha`,
    lastPrompt: 'later prompt', status: 'running', statusReason: null, blocked: false, pid: 4242, pidConfidence: 'exact', alive: true,
    kind: 'interactive', headless: false, parentKey: 'claude:3f57', entrypoint: 'cli',
    subagent: { parentId: '3f57', agentId: 'agent-zz9', workflow: null, type: 'Explore', background: true, finished: false },
    permissionMode: 'default', model: 'claude-test', version: '2.1.0', cwd: P, project: 'app', repoRoot: P, worktree: 'app',
    isWorktree: false, cwdExists: true, branch: 'feature/login', detached: false, startedAt: 1, lastActivityAt: 2,
    activity: { ts: 2, kind: 'tool', text: `$ npm test --prefix ${P}`, inFlight: 1 },
    plan: { total: 40, done: 1, active: 'Write test', items: Array.from({ length: 40 }, (_, i) => ({ content: `step ${i} in ${P}`, status: 'pending' })) },
    milestones: Array.from({ length: 12 }, (_, i) => ({ ts: i, kind: 'commit', text: `commit ${i}` })),
    tests: [], lastTest: { ts: 2, kind: 'test', command: `node --test ${P}\\test`, status: 'passed', passed: 3, failed: 0, total: 3, skipped: 0, summary: '3 passed', durationMs: 9 },
    blockers: Array.from({ length: 8 }, (_, i) => ({ ts: i, kind: 'tool-error', severity: 'warning', text: `ENOENT C:\\Users\\Asha\\x${i}`, tool: 'Bash', open: true })),
    unresolvedAtEnd: 0, counts: { tools: 3, files: 2 }, tokens: { input: 10, output: 5, context: 100 },
    finalMessage: 'secret final', background: { running: 1, failed: 0, recentFailed: 0, total: 1, items: [{ id: 'b1', lastLine: 'C:\\Users\\Asha' }] },
    historyTruncated: false,
  };
}

test('toWire sends exactly the allow-listed keys and no path or user', () => {
  const w = toWire(fullSummary(), { scrub, hashKey, project: 'github.com/org/app' });
  assert.deepEqual(Object.keys(w).sort(), WIRE_KEYS.slice().sort());
  const json = JSON.stringify(w);
  for (const bad of ['C:\\\\Users', 'c:/users', 'asha', '3f57', 'later prompt', 'secret final', 'lastLine', 'agent-zz9']) assert.ok(!json.toLowerCase().includes(bad.toLowerCase()), bad);
  assert.equal(w.project, 'github.com/org/app');
  assert.equal(w.key, hashKey('claude:3f57-sub'));
  assert.equal(w.parentKey, hashKey('claude:3f57'));
  assert.deepEqual(w.subagent, { type: 'Explore', background: true, finished: false });
  assert.deepEqual(w.background, { running: 1, failed: 0, recentFailed: 0, total: 1 });
  assert.ok(w.plan.items.length <= 30 && w.milestones.length <= 6 && w.blockers.length <= 6);
  assert.equal(w.task, 'Run <repo>/run.ps1 for <user>');
});

test('toWire clips every string to 240 characters', () => {
  const s = fullSummary();
  s.task = 'x'.repeat(1000);
  assert.ok(toWire(s, { scrub, hashKey, project: 'p' }).task.length <= 240);
});

const MB = 1024 * 1024;
const big = (o) => ({ ...o, task: 'x'.repeat(1.5 * MB) });
const run = (key) => ({ key, status: 'running', lastActivityAt: 0 });
const done = (key, at) => ({ key, status: 'completed', lastActivityAt: at });

test('fitSnapshot drops oldest finished sessions first', () => {
  const r = fitSnapshot([big(run('a')), big(done('b', 1)), big(done('c', 2))], 4 * MB);
  assert.equal(r.truncated, true);
  assert.deepEqual(r.sessions.map((x) => x.key).sort(), ['a', 'c']);
  assert.equal(fitSnapshot([run('a')], 4 * MB).truncated, false);
});

test('scrubs Git Bash, WSL and Cygwin forms of roots and home', () => {
  const s = makeScrubber({ roots: ['C:\\Users\\Asha\\Git\\private-app'], home: 'C:\\Users\\Asha', user: 'Asha' });
  assert.equal(s('cd /c/Users/Asha/Git/private-app && npm test'), 'cd <repo> && npm test');
  assert.equal(s('ls /mnt/c/users/asha/Git/private-app/src'), 'ls <repo>/src');
  assert.equal(s('cat /cygdrive/c/Users/Asha/notes.md'), 'cat ~/notes.md');
  assert.equal(s('npm test 2>/c/Users/Asha/log.txt'), 'npm test 2>~/log.txt');
  const short = makeScrubber({ roots: [], home: 'C:\\Users\\jo', user: 'jo' });
  assert.equal(short('cd /c/Users/jo/x'), 'cd ~/x');
});

test('wire_background_stays_counts', () => {
  const sum = fullSummary();
  sum.background.items = [{ id: 'b1', lastLine: 'x', progress: { done: 1, total: 2 }, lastOutputAt: 5 }];
  const w = toWire(sum, { scrub, hashKey, project: 'p' });
  assert.deepEqual(Object.keys(w.background).sort(), ['failed', 'recentFailed', 'running', 'total']);
});
