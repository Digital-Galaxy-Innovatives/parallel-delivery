'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const claude = require('../src/adapters/claude');
const { Store } = require('../src/store');
const { ProcessTable } = require('../src/procs');
const { loadConfig } = require('../src/config');
const { SessionState, deriveStatus } = require('../src/session');
const { fakeHomes, snapshotTree, jl, iso } = require('./helpers');

const CFG = { stallMs: 10 * 60000, approvalHintSeconds: 45 };

/** A subagent transcript as Claude Code writes it: every record is a sidechain record. */
function subRecords(agentId, cwd, { end = null, t0 = Date.now() - 30000 } = {}) {
  let i = 0;
  const base = () => ({ isSidechain: true, agentId, cwd, gitBranch: 'feature/sub', version: '2.1.0', timestamp: iso(t0 + i++ * 1000) });
  const out = [
    { ...base(), type: 'user', message: { role: 'user', content: `You are building issue #${agentId}. Run the tests.` } },
    { ...base(), type: 'assistant', message: { id: `m-${agentId}-1`, model: 'claude-test-1', role: 'assistant', content: [{ type: 'tool_use', id: `t-${agentId}-1`, name: 'Bash', input: { command: 'npm test' } }] } },
    { ...base(), type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `t-${agentId}-1`, content: '# tests 3\n# pass 3\n# fail 0\n' }] } },
  ];
  if (end === 'handback') {
    out.push({ ...base(), type: 'assistant', message: { id: `m-${agentId}-2`, model: 'claude-test-1', role: 'assistant', content: [{ type: 'tool_use', id: `t-${agentId}-2`, name: 'SubagentHandback', input: { message: 'PR #9 is open. Tests pass.' } }] } });
  } else if (end === 'aborted') {
    out.push({ ...base(), type: 'user', message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user]' }] } });
  } else {
    out.push({ ...base(), type: 'assistant', message: { id: `m-${agentId}-2`, model: 'claude-test-1', role: 'assistant', content: [{ type: 'tool_use', id: `t-${agentId}-2`, name: 'Bash', input: { command: 'npm run build' } }] } });
  }
  return out;
}

function writeSub(dir, agentId, records, meta) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `agent-${agentId}.jsonl`), jl(records));
  fs.writeFileSync(path.join(dir, `agent-${agentId}.meta.json`), JSON.stringify({ agentType: 'general-purpose', requestShape: 'background', spawnDepth: 1, ...meta }));
}

async function boot(homes, extra = []) {
  const cfg = loadConfig({ argv: ['--claude-home', homes.claudeHome, '--codex-home', homes.codexHome, '--port', '0', ...extra], env: homes.env });
  const procs = new ProcessTable({ runner: async () => [{ pid: process.pid, ppid: 0, name: 'node', start: Date.now() - 120000, cmd: 'claude' }] });
  const store = new Store(cfg, { procs });
  await store.prime();
  return store;
}

function fixture() {
  const homes = fakeHomes();
  const subDir = path.join(homes.claudeHome, 'projects', 'slug', homes.sessionId, 'subagents');
  writeSub(subDir, 'arun', subRecords('arun', homes.repo), { description: 'Build #1 running' });
  writeSub(subDir, 'adone', subRecords('adone', homes.repo, { end: 'handback' }), { description: 'Build #2 finished', finished: true });
  writeSub(subDir, 'astop', subRecords('astop', homes.repo, { end: 'aborted' }), { description: 'Build #3 stopped', finished: true });
  writeSub(path.join(subDir, 'workflows', 'wf_demo'), 'awf', subRecords('awf', homes.repo), { description: 'Workflow step' });
  writeSub(subDir, 'agone', subRecords('agone', path.join(homes.root, 'removed-worktree'), { end: 'handback' }), { description: 'Worktree since removed', finished: true });
  writeSub(subDir, 'aold', subRecords('aold', homes.repo, { end: 'handback' }), { description: 'Old one', finished: true });
  const old = (Date.now() - 48 * 3600000) / 1000;
  fs.utimesSync(path.join(subDir, 'agent-aold.jsonl'), old, old);
  // A subagent folder whose parent transcript does not exist is not shown: there is no card to hang it on.
  writeSub(path.join(homes.claudeHome, 'projects', 'slug', '00000000-0000-0000-0000-000000000000', 'subagents'), 'aorphan', subRecords('aorphan', homes.repo), { description: 'Orphan' });
  return homes;
}

test('subagents: each one is tracked under its parent, with status read from its transcript and meta file', async () => {
  const homes = fixture();
  const before = snapshotTree(homes.root);
  const store = await boot(homes);
  try {
    const list = store.list();
    const parentKey = `claude:${homes.sessionId}`;
    const subs = new Map(list.filter((s) => s.subagent).map((s) => [s.subagent.agentId, s]));
    assert.deepEqual([...subs.keys()].sort(), ['adone', 'agone', 'arun', 'astop', 'awf'], 'old and orphaned subagents are left out');

    const run = subs.get('arun');
    assert.equal(run.key, `${parentKey}/arun`);
    assert.equal(run.parentKey, parentKey);
    assert.equal(run.name, 'Build #1 running', 'named after the description it was started with');
    assert.equal(run.task, 'You are building issue #arun. Run the tests.');
    assert.equal(run.status, 'running');
    assert.equal(run.pid, process.pid, 'shows the PID of the parent process it runs inside');
    assert.equal(run.pidConfidence, 'parent');
    assert.equal(run.alive, true);
    assert.equal(run.subagent.background, true);
    assert.equal(run.subagent.type, 'general-purpose');
    assert.equal(run.lastTest.status, 'passed');
    assert.equal(run.branch, 'feature/demo', 'branch read from the subagent’s own working directory');

    const done = subs.get('adone');
    assert.equal(done.status, 'completed');
    assert.equal(done.finalMessage, 'PR #9 is open. Tests pass.', 'the handback is its final message');

    const stopped = subs.get('astop');
    assert.equal(stopped.status, 'ended', 'a stopped subagent is not a failure that needs attention');
    assert.equal(stopped.blocked, false);

    assert.equal(subs.get('awf').subagent.workflow, 'wf_demo');

    const gone = subs.get('agone');
    assert.equal(gone.project, 'proj', 'a removed worktree does not pose as a project: it borrows its parent’s');
    assert.equal(gone.branch, 'feature/sub', 'branch from its own log');

    // The parent's own state is untouched by its subagents.
    const parent = list.find((s) => s.key === parentKey);
    assert.equal(parent.subagent, null);
    assert.equal(parent.task, 'Build the widget and run the tests');

    const detail = store.detail(run.key);
    assert.match(detail.source, /subagents[\\/]agent-arun\.jsonl$/);

    assert.deepEqual(snapshotTree(homes.root), before, 'reading subagents changes nothing on disk');
  } finally {
    store.stop();
  }
});

test('subagents: a running one finishes when its meta file says so, and --no-subagents turns them off', async () => {
  const homes = fixture();
  const store = await boot(homes);
  try {
    const subDir = path.join(homes.claudeHome, 'projects', 'slug', homes.sessionId, 'subagents');
    fs.appendFileSync(path.join(subDir, 'agent-arun.jsonl'), jl([{ isSidechain: true, agentId: 'arun', timestamp: iso(Date.now()), type: 'assistant', message: { id: 'm-end', role: 'assistant', content: [{ type: 'tool_use', id: 't-end', name: 'SubagentHandback', input: { message: 'Done.' } }] } }]));
    fs.writeFileSync(path.join(subDir, 'agent-arun.meta.json'), JSON.stringify({ description: 'Build #1 running', requestShape: 'background', finished: true }));
    store.discover();
    store.tick({ force: true });
    const run = store.list().find((s) => s.subagent && s.subagent.agentId === 'arun');
    assert.equal(run.status, 'completed');
    assert.equal(run.alive, false);
    assert.equal(run.subagent.finished, true);
  } finally {
    store.stop();
  }

  const off = await boot(homes, ['--no-subagents']);
  try {
    assert.equal(off.list().filter((s) => s.subagent).length, 0);
    assert.ok(off.list().some((s) => s.key === `claude:${homes.sessionId}`));
  } finally {
    off.stop();
  }
});

test('subagents: unfinished work in a parent that exited reads as interrupted', () => {
  const s = claude.create({ id: 'p/a1', file: 'x', subagent: { parentId: 'p', agentId: 'a1', workflow: null, meta: {} } }, { initialWindowMB: 1 });
  for (const r of subRecords('a1', 'C:\\work')) claude.applyRecord(s, claude.parseLine(JSON.stringify(r)));
  claude.refreshIdentity(s, { subagent: { parentId: 'p', agentId: 'a1', meta: { description: 'x' }, parentRegistry: { pid: 424242 } } }, { isAlive: () => false });
  assert.equal(s.alive, false);
  const st = deriveStatus(s, Date.now(), CFG);
  assert.equal(st.status, 'interrupted');
  assert.match(st.reason, /parent session exited/);
});

test('subagents: one resumed after it finished counts as working again, not as interrupted', () => {
  const s = claude.create({ id: 'p/a3', file: 'x', subagent: { parentId: 'p', agentId: 'a3', workflow: null, meta: {} } }, { initialWindowMB: 1 });
  for (const r of subRecords('a3', 'C:\work')) claude.applyRecord(s, claude.parseLine(JSON.stringify(r)));
  const now = Date.now();
  const desc = (mtimeMs) => ({ subagent: { parentId: 'p', agentId: 'a3', meta: { finished: true }, metaMtimeMs: now - 120000, mtimeMs, parentRegistry: { pid: 4242 } } });
  claude.refreshIdentity(s, desc(now - 110000), { isAlive: () => true });
  assert.equal(s.subagent.finished, true, 'records a few seconds after the meta file are its last ones');
  claude.refreshIdentity(s, desc(now), { isAlive: () => true });
  assert.equal(s.subagent.finished, false);
  assert.equal(s.alive, true);
  assert.equal(deriveStatus(s, now, CFG).status, 'running');
});

test('subagents: sidechain records in a parent transcript still do not change the parent', () => {
  const s = new SessionState('claude', 'p');
  for (const r of subRecords('a2', 'C:\\elsewhere')) claude.applyRecord(s, claude.parseLine(JSON.stringify(r)));
  assert.equal(s.task, null);
  assert.equal(s.cwd, null);
  assert.equal(s.counts.tools, 0);
});
