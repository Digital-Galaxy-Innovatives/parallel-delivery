'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { ProcessTable } = require('../src/procs');
const { stateOf, limitsRows } = require('../public/shared/view.js');
const { tmpdir } = require('./helpers');
const { buildDemo, createDemoStore } = require('../demo/run-demo.js');

async function boot(root) {
  const demo = buildDemo(root);
  const procs = new ProcessTable({ runner: async () => [{ pid: process.pid, ppid: 0, name: 'node', start: Date.now() - 120000, cmd: 'node demo' }] });
  const store = createDemoStore(root, demo, 0, { procs });
  await store.prime();
  return store;
}

test('demo_covers_every_state', async () => {
  const root = tmpdir('amd-demo-test-');
  const store = await boot(root);
  try {
    const list = store.list();
    const states = new Set(list.map(stateOf));
    for (const st of ['need', 'run', 'stuck', 'fail', 'idle', 'done']) assert.ok(states.has(st), `demo has a "${st}" session (got ${[...states].join(', ')})`);

    const need = list.filter((s) => stateOf(s) === 'need');
    assert.ok(need.some((s) => s.blockers.some((b) => b.open && b.kind === 'question')), 'one needs an answer');
    assert.ok(need.some((s) => s.status === 'waiting' && s.blockers.length === 0), 'one waits for approval (the hint)');

    const run = list.filter((s) => stateOf(s) === 'run' && !s.subagent);
    assert.ok(run.some((s) => s.plan.total > 1 && list.filter((c) => c.parentKey === s.key && stateOf(c) === 'run').length >= 2), 'a running session with a plan and two running subagents');
    assert.ok(run.some((s) => s.background.running > 0), 'a running session with a background command');

    const failed = list.find((s) => stateOf(s) === 'fail');
    assert.equal(failed.lastTest.status, 'failed');

    const link = list.find((s) => s.agent === 'codex' && stateOf(s) === 'done' && /\[[^\]]+\]\(https:\/\/[^)\s]+\)/.test(s.finalMessage || ''));
    assert.ok(link, 'a finished Codex session whose message links to a pull request');
    assert.ok(/\]\(javascript:/.test(link.finalMessage), 'and a javascript: link the panel must leave as text');

    const shop = list.filter((s) => s.project === 'acme-shop' && stateOf(s) === 'done');
    assert.ok(shop.length >= 30, `at least 30 finished in acme-shop (got ${shop.length})`);
    assert.ok(list.some((s) => s.project === 'atlas-api'));
  } finally {
    store.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('demo_background_progress', async () => {
  const root = tmpdir('amd-demo-test-');
  const store = await boot(root);
  try {
    const s = store.list().find((x) => stateOf(x) === 'run' && !x.subagent && x.background.items.filter((t) => t.status === 'running').length === 3);
    assert.ok(s, 'a running session with three running background items');
    const run = s.background.items.filter((t) => t.status === 'running');
    assert.ok(run.some((t) => t.progress), 'one has progress');
    assert.ok(run.some((t) => !t.progress && t.lastLine && Date.now() - t.lastOutputAt < 3 * 60000), 'one has only a last line');
    assert.ok(run.some((t) => Date.now() - t.lastOutputAt > 3 * 60000), 'one has been quiet longer than the demo stall time');
  } finally {
    store.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('demo uses synthetic limits and fixture-relative details without reading a config or snapshot', async (t) => {
  const root = tmpdir('amd-demo-test-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const snapshot = path.join(root, 'claude-usage.json');
  fs.writeFileSync(snapshot, JSON.stringify({ updated_at: new Date().toISOString(), five_hour: { used_percentage: 99 } }));
  const config = 'agent-monitor.config.json';
  const existsSync = fs.existsSync;
  t.mock.method(fs, 'existsSync', (file) => file === config || existsSync(file));
  const readFileSync = fs.readFileSync;
  const reads = [];
  t.mock.method(fs, 'readFileSync', (file, ...args) => {
    if (file === config || file === snapshot) reads.push(file);
    if (file === config) return JSON.stringify({ limitsOtherTools: ['Private Tool'] });
    return readFileSync(file, ...args);
  });
  const store = await boot(root);
  try {
    const limits = store.limits();
    const { codex, claude, threshold } = limits;
    assert.deepEqual(reads, []);
    assert.deepEqual(limits.otherTools, ['Example IDE']);
    assert.equal(limitsRows(limits, Date.now()).find((row) => row.label === 'Example IDE').message, 'not tracked');
    assert.ok(codex.short.used >= 75 && codex.short.used < threshold);
    assert.ok(codex.long.resetsAt > Date.now());
    assert.ok(claude.hit.resetsAt > Date.now());
    assert.equal(claude.readingAt, null);
    const blocked = store.list().find((s) => s.agent === 'claude' && s.blockers.some((b) => b.resetsAt === claude.hit.resetsAt));
    assert.ok(blocked, 'the corresponding session shows the same reset');
    assert.ok(store.detail(blocked.key).blockers.some((b) => b.resetsAt === claude.hit.resetsAt));
    const details = store.list().map((s) => store.detail(s.key));
    assert.ok(details.some((s) => s.files.length));
    for (const detail of details) {
      for (const file of [detail.cwd, detail.repoRoot, detail.source, ...detail.files].filter(Boolean)) {
        assert.ok(!path.isAbsolute(file));
        assert.ok(fs.existsSync(path.join(root, file)) || detail.files.includes(file));
      }
      assert.ok(!JSON.stringify(detail).includes(path.basename(root)));
    }
  } finally {
    store.stop();
  }
});
