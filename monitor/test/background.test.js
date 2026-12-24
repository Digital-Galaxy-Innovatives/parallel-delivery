'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const claude = require('../src/adapters/claude');
const { Store } = require('../src/store');
const { ProcessTable } = require('../src/procs');
const { loadConfig } = require('../src/config');
const { SessionState, toSummary } = require('../src/session');
const { fakeHomes, snapshotTree, jl, iso, tmpdir } = require('./helpers');

const CFG = { stallMs: 10 * 60000, approvalHintSeconds: 45 };
const T0 = Date.now() - 60000;
let n = 0;
const at = () => iso(T0 + n++ * 1000);

function feed(s, records) {
  for (const r of records) {
    const o = claude.parseLine(JSON.stringify(r));
    if (o) claude.applyRecord(s, o);
  }
  return s;
}

/** The records Claude Code writes for one backgrounded command: the call and its "running in background" result. */
function startBg(toolId, taskId, { command = 'npm run dev', description = 'Start the dev server', outputFile = `C:\\tmp\\tasks\\${taskId}.output`, name = 'Bash' } = {}) {
  const input = name === 'Monitor' ? { command, description } : { command, description, run_in_background: true };
  const result = name === 'Monitor'
    ? `Monitor started (task ${taskId}, expires in 30m unless the source ends first). You will be notified on each event.`
    : `Command running in background with ID: ${taskId}. Output is being written to: ${outputFile}. You will be notified when it completes.`;
  return [
    { type: 'assistant', timestamp: at(), message: { id: `m-${toolId}`, role: 'assistant', content: [{ type: 'tool_use', id: toolId, name, input }] } },
    { type: 'user', timestamp: at(), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolId, content: result }] } },
  ];
}

function notification(taskId, status, summary, outputFile = `C:\\tmp\\tasks\\${taskId}.output`) {
  return `<task-notification>\n<task-id>${taskId}</task-id>\n<tool-use-id>toolu_x</tool-use-id>\n<output-file>${outputFile}</output-file>\n<status>${status}</status>\n<summary>${summary}</summary>\n</task-notification>`;
}
const userNote = (text) => ({ type: 'user', timestamp: at(), origin: { kind: 'task-notification' }, message: { role: 'user', content: text } });
const queued = (text) => ({ type: 'queue-operation', operation: 'enqueue', timestamp: at(), content: text });

function session() {
  return feed(new SessionState('claude', 's'), [{ type: 'user', timestamp: at(), message: { role: 'user', content: 'Ship the feature' } }]);
}

test('background: a command is tracked from its start to its notification, which is not a prompt', () => {
  const s = session();
  feed(s, startBg('t1', 'b1', { command: 'npm run dev', description: 'Start the dev server &amp; watch' }));
  assert.equal(s.background.get('b1').status, 'running');
  assert.equal(s.tests.length, 0, '"Command running in background" is not a test result');

  const text = notification('b1', 'completed', 'Background command "Start the dev server &amp; watch" completed (exit code 0)');
  feed(s, [queued(text), userNote(text)]); // the same notification, queued and then delivered
  const t = s.background.get('b1');
  assert.equal(s.background.size, 1);
  assert.equal(t.status, 'completed');
  assert.equal(t.exitCode, 0);
  assert.equal(t.description, 'Start the dev server &amp; watch', 'the description from the tool call is kept as given');
  assert.equal(s.timeline.filter((e) => /Background command completed/.test(e.text)).length, 1, 'not counted twice');

  assert.equal(s.counts.turns, 1, 'a notification is not counted as a prompt');
  assert.equal(s.lastPrompt, 'Ship the feature');
  assert.equal(s.task, 'Ship the feature');
  assert.equal(s.turnOpen, true, 'the agent answers the notification');
});

test('background: failed and stopped commands, and one whose start was before the part read', () => {
  const s = session();
  feed(s, startBg('t1', 'b1'));
  feed(s, startBg('t2', 'b2'));
  feed(s, [userNote(notification('b1', 'failed', 'Background command "Start the dev server" failed with exit code 2'))]);
  feed(s, [userNote(notification('b2', 'stopped', "Background shell command didn't finish before the previous session ended"))]);
  feed(s, [userNote(notification('b9', 'completed', 'Background command &quot;Old &amp; long&quot; completed (exit code 0)'))]);
  assert.equal(s.background.get('b1').status, 'failed');
  assert.equal(s.background.get('b1').exitCode, 2);
  assert.equal(s.background.get('b2').status, 'stopped');
  assert.equal(s.background.has('b9'), false, 'a notification whose start was never read is not shown as this session’s');

  // An agent's notification is not a background command.
  feed(s, [userNote(notification('a1', 'completed', 'Agent "Build #1" finished'))]);
  assert.equal(s.background.has('a1'), false);

  const sum = toSummary(s, { now: Date.now(), cfg: CFG, git: null }).background;
  assert.equal(sum.total, 2);
  assert.equal(sum.failed, 1);
  assert.equal(sum.running, 0);
});

test('background: a subagent’s notification, delivered to its parent’s transcript, ends the subagent’s command', () => {
  // Notification read after the start (subagent transcript first) ...
  const parent = session();
  const sub = new SessionState('claude', 'p/a1');
  sub.subagent = { parentId: 'p', agentId: 'a1' };
  feed(sub, startBg('t1', 'sb1', { description: 'Run the &quot;full&quot; check' }));
  feed(parent, [userNote(notification('sb1', 'completed', 'Background command &quot;Run the full check&quot; completed (exit code 0)'))]);
  assert.equal(parent.background.size, 0, 'not listed under the parent');
  assert.equal(sub.background.get('sb1').status, 'completed');
  assert.equal(parent.counts.turns, 1, 'still not a prompt for the parent');

  // ... and before it (the parent transcript is often read first).
  feed(parent, [userNote(notification('sb2', 'failed', 'Background command "Lint" failed with exit code 1'))]);
  assert.equal(parent.background.size, 0);
  feed(sub, startBg('t2', 'sb2', { description: 'Lint' }));
  assert.equal(sub.background.get('sb2').status, 'failed');
  assert.equal(sub.background.get('sb2').exitCode, 1);
  assert.ok(sub.background.get('sb2').startedAt, 'keeps the start time from its own transcript');
});

test('background: a Monitor watch, its events and its end', () => {
  const s = session();
  feed(s, startBg('t1', 'm1', { name: 'Monitor', command: 'tail -f build.log', description: 'build finishing' }));
  const t = s.background.get('m1');
  assert.equal(t.kind, 'monitor');
  assert.equal(t.status, 'running');
  feed(s, [userNote(notification('m1', 'completed', 'Monitor event: "build finishing"'))]);
  assert.equal(t.status, 'running', 'an event does not end the watch');
  assert.equal(t.lastLine, null, 'an event that only repeats the watch name is not shown as output');
  feed(s, [userNote(notification('m1', 'completed', 'Monitor event: "✓ built in 3s"'))]);
  assert.equal(t.lastLine, '✓ built in 3s');
  feed(s, [userNote(notification('m1', 'completed', 'Monitor "build finishing" stream ended'))]);
  assert.equal(t.status, 'completed');
});

test('background: a background test run gets its result from its output file', () => {
  const dir = tmpdir();
  const out = path.join(dir, 'b1.output');
  fs.writeFileSync(out, 'building…\n# tests 4\n# pass 3\n# fail 1\n');
  const s = session();
  feed(s, startBg('t1', 'b1', { command: 'npm test', description: 'Run the tests', outputFile: out }));
  feed(s, [userNote(notification('b1', 'failed', 'Background command "Run the tests" failed with exit code 1', out))]);
  assert.equal(s.tests.length, 1);
  assert.equal(s.tests[0].status, 'failed');
  assert.equal(s.tests[0].failed, 1);
  assert.equal(s.tests[0].total, 4);
});

test('background: a running command in a session that is gone reads as ended', () => {
  const s = session();
  feed(s, startBg('t1', 'b1'));
  s.alive = true;
  assert.equal(toSummary(s, { now: Date.now(), cfg: CFG, git: null }).background.items[0].status, 'running');
  s.alive = false;
  const sum = toSummary(s, { now: Date.now(), cfg: CFG, git: null }).background;
  assert.equal(sum.items[0].status, 'ended');
  assert.equal(sum.running, 0);
  assert.equal('outputFile' in sum.items[0], false, 'output file paths are not served');
});

test('background: the store reads the last output line, ends a command from its exit line, and writes nothing', async () => {
  const homes = fakeHomes();
  const tasks = path.join(homes.root, 'tasks');
  fs.mkdirSync(tasks);
  const out = path.join(tasks, 'b7.output');
  fs.writeFileSync(out, '\u001b[32mcompiling\u001b[0m\nready on http://localhost:5173 token=abcdefghijklmnop\n');
  fs.appendFileSync(homes.claudeFile, jl(startBg('tb', 'b7', { command: 'npm run check', description: 'Run the full check', outputFile: out })));

  const cfg = loadConfig({ argv: ['--claude-home', homes.claudeHome, '--codex-home', homes.codexHome, '--port', '0'], env: homes.env });
  const procs = new ProcessTable({ runner: async () => [{ pid: process.pid, ppid: 0, name: 'node', start: Date.now() - 120000, cmd: 'claude' }] });
  const store = new Store(cfg, { procs });
  try {
    const before = snapshotTree(homes.root);
    await store.prime();
    const key = `claude:${homes.sessionId}`;
    let t = store.list().find((s) => s.key === key).background.items[0];
    assert.equal(t.status, 'running');
    assert.equal(t.lastLine, 'ready on http://localhost:5173 token=[redacted]', 'last line, without colour codes, redacted');
    assert.deepEqual(snapshotTree(homes.root), before, 'reading output files changes nothing on disk');

    // The notification never reaches this transcript, but the output file ends with the exit line.
    fs.appendFileSync(out, '# tests 5\n# pass 5\n# fail 0\n[exited with code 0]\n');
    store.tick({ force: true });
    const sum = store.list().find((s) => s.key === key);
    t = sum.background.items[0];
    assert.equal(t.status, 'completed');
    assert.equal(t.exitCode, 0);
    assert.equal(sum.lastTest.command, 'npm run check');
    assert.equal(sum.lastTest.passed, 5);
  } finally {
    store.stop();
  }
});

async function oneCommand(content) {
  const homes = fakeHomes();
  const tasks = path.join(homes.root, 'tasks');
  fs.mkdirSync(tasks);
  const out = path.join(tasks, 'p1.output');
  fs.writeFileSync(out, content);
  fs.appendFileSync(homes.claudeFile, jl(startBg('tp', 'p1', { outputFile: out })));
  const cfg = loadConfig({ argv: ['--claude-home', homes.claudeHome, '--codex-home', homes.codexHome, '--port', '0'], env: homes.env });
  const procs = new ProcessTable({ runner: async () => [{ pid: process.pid, ppid: 0, name: 'node', start: Date.now() - 120000, cmd: 'claude' }] });
  const store = new Store(cfg, { procs });
  await store.prime();
  const item = store.list().find((s) => s.key === `claude:${homes.sessionId}`).background.items[0];
  store.stop();
  return { item, mtimeMs: fs.statSync(out).mtimeMs };
}

test('background: progress and last output time come from the output file', async () => {
  const { item, mtimeMs } = await oneCommand('Running 3/10\nRunning 7/10\n');
  assert.deepEqual(item.progress, { done: 7, total: 10 });
  assert.ok(Math.abs(item.lastOutputAt - mtimeMs) <= 1);
});

test('background: no progress when the output has none', async () => {
  const { item } = await oneCommand('compiling\nready\n');
  assert.equal(item.progress, null);
  assert.equal(item.lastLine, 'ready');
});

test('background: a Monitor watch\'s newest event sets lastOutputAt', () => {
  const s = session();
  feed(s, startBg('t1', 'm9', { name: 'Monitor', command: 'tail -f x', description: 'watch x' }));
  const t = s.background.get('m9');
  assert.equal(t.lastOutputAt, null);
  assert.equal(t.progress, null);
  const rec = userNote(notification('m9', 'completed', 'Monitor event: "step 4/8"'));
  feed(s, [rec]);
  assert.equal(t.lastOutputAt, Date.parse(rec.timestamp));
  assert.deepEqual(t.progress, { done: 4, total: 8 });
  assert.deepEqual(toSummary(s, { now: Date.now(), cfg: CFG, git: null }).background.items[0].progress, { done: 4, total: 8 });
});

test('background: a command ended by its exit line still gets progress and last output time', async () => {
  const { item, mtimeMs } = await oneCommand('Running 9/10\n[exited with code 0]\n');
  assert.equal(item.status, 'completed');
  assert.deepEqual(item.progress, { done: 9, total: 10 });
  assert.ok(Math.abs(item.lastOutputAt - mtimeMs) <= 1);
});
