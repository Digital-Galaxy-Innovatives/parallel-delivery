'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { Store } = require('../src/store');
const { ProcessTable } = require('../src/procs');
const { loadConfig } = require('../src/config');
const { stateOf } = require('../public/shared/view.js');
const { tmpdir } = require('./helpers');
const { buildDemo } = require('../demo/run-demo.js');

async function boot(demo) {
  const cfg = loadConfig({ argv: ['--claude-home', demo.claudeHome, '--codex-home', demo.codexHome, '--port', '0', '--history-hours', '24', '--stall-minutes', '3'], env: { PARALLEL_DELIVERY_CLAUDE_USAGE_FILE: demo.claudeUsageFile } });
  const procs = new ProcessTable({ runner: async () => [{ pid: process.pid, ppid: 0, name: 'node', start: Date.now() - 120000, cmd: 'node demo' }] });
  const store = new Store(cfg, { procs });
  await store.prime();
  return store;
}

test('demo_covers_every_state', async () => {
  const root = tmpdir('amd-demo-test-');
  const store = await boot(buildDemo(root));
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
  const store = await boot(buildDemo(root));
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

test('demo has a near-limit Codex window and a Claude hit with a known reset', async () => {
  const root = tmpdir('amd-demo-test-');
  const store = await boot(buildDemo(root));
  try {
    const { codex, claude, threshold } = store.limits();
    assert.ok(codex.short.used >= 75 && codex.short.used < threshold);
    assert.ok(codex.long.resetsAt > Date.now());
    assert.ok(claude.hit.resetsAt > Date.now());
    assert.equal(claude.readingAt, null);
    const blocked = store.list().find((s) => s.agent === 'claude' && s.blockers.some((b) => b.resetsAt === claude.hit.resetsAt));
    assert.ok(blocked, 'the corresponding session shows the same reset');
    assert.ok(store.detail(blocked.key).blockers.some((b) => b.resetsAt === claude.hit.resetsAt));
  } finally {
    store.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
