'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const claude = require('../src/adapters/claude');
const codex = require('../src/adapters/codex');
const { SessionState, deriveStatus, toSummary } = require('../src/session');
const { claudeRecords, claudeEnd, codexRecords, tmpdir } = require('./helpers');

const CFG = { stallMs: 10 * 60000, approvalHintSeconds: 45 };

function feed(adapter, state, records) {
  for (const r of records) {
    const o = adapter.parseLine(typeof r === 'string' ? r : JSON.stringify(r));
    if (o) adapter.applyRecord(state, o);
  }
  return state;
}

test('claude: task, plan, tests, blockers, milestones and activity are derived from a transcript', () => {
  const cwd = tmpdir();
  const f = claudeRecords({ sessionId: 's1', cwd });
  const s = feed(claude, new SessionState('claude', 's1'), f.records);

  assert.equal(s.name, 'Demo story');
  assert.equal(s.task, 'Build the widget and run the tests', 'system-reminder blocks are stripped from the prompt');
  assert.equal(s.model, 'claude-test-1');
  assert.equal(s.permissionMode, 'default');
  assert.equal(s.logBranch, 'feature/demo');

  const plan = s.plan.summary();
  assert.equal(plan.total, 2);
  assert.equal(plan.done, 1);
  assert.equal(plan.active, 'Run tests');

  assert.equal(s.tests.length, 2);
  assert.deepEqual(s.tests.map((t) => t.status), ['failed', 'passed']);
  assert.equal(s.tests[0].failed, 1);
  assert.equal(s.tests[1].passed, 4);
  assert.equal(s.blockers.some((b) => b.open && b.kind === 'test-failure'), false, 'passing re-run resolves the test-failure blocker');
  assert.equal(s.blockers.some((b) => b.open && b.kind === 'error'), false, 'a later success resolves the error blocker');

  const kinds = s.milestones.map((m) => m.kind);
  assert.ok(kinds.includes('start'));
  assert.ok(kinds.includes('step'));
  assert.ok(kinds.includes('tests-failed'));
  assert.ok(kinds.includes('tests-passed'));
  assert.ok(kinds.includes('commit'));
  assert.match(s.milestones.find((m) => m.kind === 'commit').text, /Add widget \(abc1234\)/);
  assert.equal(s.files.size, 1);
  assert.equal(s.turnOpen, true, 'turn is still open until the assistant stops');
  assert.deepEqual(s.tokens.contextUsed, 100);
});

test('claude: a text-only assistant message ends the turn and becomes the final message', () => {
  const cwd = tmpdir();
  const f = claudeRecords({ sessionId: 's2', cwd });
  const s = feed(claude, new SessionState('claude', 's2'), [...f.records, claudeEnd(f)]);
  assert.equal(s.turnOpen, false);
  assert.equal(s.turnEnd, 'completed');
  assert.match(s.finalMessage, /All done/);
});

test('claude: update_plan (desktop) and AskUserQuestion produce plan progress and a waiting state', () => {
  const s = new SessionState('claude', 's3');
  const rec = (content) => ({ type: 'assistant', timestamp: new Date().toISOString(), cwd: '/x', message: { id: String(Math.random()), role: 'assistant', stop_reason: 'tool_use', content } });
  feed(claude, s, [
    rec([{ type: 'tool_use', id: 'a', name: 'mcp__ccd_turn__update_plan', input: { items: [{ content: 'One', status: 'in_progress' }, { content: 'Two', status: 'pending' }] } }]),
    rec([{ type: 'tool_use', id: 'b', name: 'mcp__ccd_turn__update_plan', input: { advance: true } }]),
    rec([{ type: 'tool_use', id: 'q', name: 'AskUserQuestion', input: { questions: [{ question: 'Which database?' }] } }]),
  ]);
  assert.equal(s.plan.summary().done, 1);
  assert.equal(s.plan.summary().active, 'Two');
  s.alive = true;
  const st = deriveStatus(s, Date.now(), CFG);
  assert.equal(st.status, 'waiting');
  assert.match(st.reason, /Which database/);
});

test('claude: sidechain (subagent) records do not overwrite the main session', () => {
  const s = new SessionState('claude', 's4');
  feed(claude, s, [
    { type: 'user', isSidechain: true, cwd: '/sub', timestamp: new Date().toISOString(), message: { role: 'user', content: 'subagent prompt' } },
  ]);
  assert.equal(s.task, null);
  assert.equal(s.cwd, null);
});

test('claude: bulky bookkeeping records are skipped before parsing; junk lines are ignored', () => {
  assert.equal(claude.parseLine('{"type":"api-request","params":{}}'), null);
  assert.equal(claude.parseLine('{"type":"data-flow-records","records":[]}'), null);
  assert.equal(claude.parseLine('not json at all'), null);
  assert.ok(claude.parseLine('{"type":"user","message":{}}'));
});

test('claude: permission denials open a blocking blocker that clears on the next success', () => {
  const s = new SessionState('claude', 's5');
  const t = new Date().toISOString();
  feed(claude, s, [
    { type: 'assistant', timestamp: t, message: { id: 'x', role: 'assistant', stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'w', name: 'Write', input: { file_path: '/a' } }] } },
    { type: 'user', timestamp: t, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'w', is_error: true, content: "The user doesn't want to proceed with this tool use." }] } },
  ]);
  assert.equal(s.blockers.filter((b) => b.open && b.kind === 'permission' && b.severity === 'blocking').length, 1);
  assert.equal(toSummary(s, { now: Date.now(), cfg: CFG, git: null }).blocked, true);
  feed(claude, s, [
    { type: 'assistant', timestamp: t, message: { id: 'y', role: 'assistant', stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'r', name: 'Read', input: { file_path: '/a' } }] } },
    { type: 'user', timestamp: t, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'r', content: 'ok' }] } },
  ]);
  assert.equal(s.blockers.filter((b) => b.open).length, 0);
});

test('codex: items become tasks, plan, tests, files, tokens and completion', () => {
  const cwd = tmpdir();
  const s = feed(codex, new SessionState('codex', 'c1'), codexRecords({ id: 'c1', cwd }));
  assert.equal(s.task, 'Implement the parser and test it');
  assert.equal(s.headless, true);
  assert.equal(s.model, 'gpt-test');
  assert.equal(s.logBranch, 'feature/x');
  assert.equal(s.plan.summary().total, 2);
  assert.equal(s.tests.length, 1);
  assert.equal(s.tests[0].status, 'passed');
  assert.equal(s.tests[0].durationMs, 2500);
  assert.equal(s.files.size, 1);
  assert.equal(s.tokens.contextWindow, 10000);
  assert.equal(s.tokens.rateUsedPct, 12);
  assert.equal(s.turnEnd, 'completed');
  assert.equal(s.finalMessage, 'Parser done, tests pass.');
  // the sandbox denial was an open permission blocker at the time, and nothing succeeded after it
  assert.ok(s.blockers.some((b) => b.kind === 'permission'));
});

test('codex: a failed turn is surfaced with the nested error message', () => {
  const s = feed(codex, new SessionState('codex', 'c2'), codexRecords({ id: 'c2', cwd: tmpdir(), fail: true }));
  assert.equal(s.turnEnd, 'failed');
  assert.ok(s.blockers.some((b) => b.kind === 'turn-error' && /model not supported/.test(b.text)));
  s.alive = false;
  assert.equal(deriveStatus(s, Date.now(), CFG).status, 'failed');
});

test('codex: a successful task completion clears an open limit blocker and keeps the final message', () => {
  const state = new SessionState('codex', 'fixture');
  const at = Date.UTC(2026, 0, 2, 18);
  const timestamp = new Date(at).toISOString();
  codex.applyRecord(state, { type: 'event_msg', timestamp, payload: {
    type: 'error', code: 'rate_limit_reached', resets_at: at / 1000 + 3600,
  } }, at);
  assert.ok(state.blockers.some((b) => b.kind === 'rate-limit' && b.open));

  codex.applyRecord(state, { type: 'event_msg', timestamp: new Date(at + 1000).toISOString(), payload: {
    type: 'task_complete', error: { message: 'Connection interrupted' },
  } }, at + 1000);
  assert.ok(state.blockers.some((b) => b.kind === 'turn-error' && b.open));

  codex.applyRecord(state, { type: 'event_msg', timestamp: new Date(at + 2000).toISOString(), payload: {
    type: 'task_complete', last_agent_message: 'Succeeded after retry',
  } }, at + 2000);
  assert.equal(state.turnEnd, 'completed');
  assert.equal(state.finalMessage, 'Succeeded after retry');
  assert.ok(state.blockers.every((b) => !b.open));
});

test('codex: a bare completion after a limit error keeps the blocker open', () => {
  const at = Date.UTC(2026, 0, 2, 18);
  for (const code of ['usage_limit_reached', 'rate_limit_reached']) {
    const state = new SessionState('codex', code);
    const event = (ms, payload) => codex.applyRecord(state, {
      type: 'event_msg', timestamp: new Date(ms).toISOString(), payload,
    }, ms);
    event(at, { type: 'task_started' });
    event(at + 1000, { type: 'error', code });
    event(at + 2000, { type: 'task_complete' });

    assert.ok(state.blockers.some((b) => b.kind === 'rate-limit' && b.open));
    assert.equal(state.turnOpen, false);
    assert.equal(state.turnEnd, 'failed');
    assert.equal(state.finalMessage, null);
    assert.ok([...state.timeline, ...state.milestones].every((entry) => entry.kind !== 'complete'));

    event(at + 3000, { type: 'task_complete', last_agent_message: 'Succeeded after retry' });
    assert.ok(state.blockers.every((b) => !b.open));
    assert.equal(state.turnEnd, 'completed');
    assert.equal(state.finalMessage, 'Succeeded after retry');
  }
});

test('codex: PID is matched to a headless rollout by start time, best effort, one-to-one', () => {
  const t0 = Date.now() - 120000;
  const mk = (id, off) => {
    const s = feed(codex, new SessionState('codex', id), codexRecords({ id, cwd: tmpdir(), t0: t0 + off, fail: false }).slice(0, 3));
    return s;
  };
  const a = mk('a', 0);
  const b = mk('b', 30000);
  const old = mk('old', -3600000);
  const procs = {
    ok: true,
    byPid: new Map([[100, 1], [200, 2]]),
    list: [
      { pid: 100, name: 'codex.exe', start: t0 - 3000, cmd: '"C:\\x\\codex.exe" exec -m gpt "prompt"' },
      { pid: 200, name: 'codex.exe', start: t0 + 30000 - 3000, cmd: '"C:\\x\\codex.exe" -c "a=b" exec -m gpt "prompt"' },
      { pid: 300, name: 'codex.exe', start: t0 - 3000, cmd: '"C:\\x\\codex.exe" -c "a=b" app-server --analytics' },
      { pid: 400, name: 'codex.exe', start: t0 - 3000, cmd: '"C:\\x\\codex.exe" sandbox -c "x" exec' },
    ],
  };
  codex.bindProcesses([a, b, old], procs, Date.now());
  assert.equal(a.pid, 100);
  assert.equal(b.pid, 200);
  assert.equal(a.pidConfidence, 'best-effort');
  assert.equal(a.alive, true);
  assert.equal(old.pid, null);
  assert.equal(old.alive, false, 'headless run with no process has exited');
  // process table unavailable: liveness is unknown, never guessed
  codex.bindProcesses([a], { ok: false, byPid: new Map(), list: [] }, Date.now());
  assert.equal(a.alive, null);
});

test('status: derives running / stalled / idle / completed / interrupted from three weak signals', () => {
  const now = Date.now();
  const s = new SessionState('claude', 'x');
  s.lastActivityAt = now - 5000;
  s.fileMtime = now - 5000;

  s.alive = true; s.registryStatus = 'busy';
  assert.equal(deriveStatus(s, now, CFG).status, 'running');

  s.lastActivityAt = s.fileMtime = now - 30 * 60000; // registry says busy but the transcript is cold
  assert.equal(deriveStatus(s, now, CFG).status, 'stalled');

  s.registryStatus = 'idle'; s.turnOpen = false;
  assert.equal(deriveStatus(s, now, CFG).status, 'idle');

  s.alive = false; s.turnEnd = 'completed';
  assert.equal(deriveStatus(s, now, CFG).status, 'completed');

  s.turnEnd = null; s.turnOpen = true;
  assert.equal(deriveStatus(s, now, CFG).status, 'interrupted');

  s.turnOpen = false;
  assert.equal(deriveStatus(s, now, CFG).status, 'ended');

  // unknown liveness + recent activity + open turn → running; quiet for 5+ min → treated as not running
  s.alive = null; s.turnOpen = true; s.lastActivityAt = s.fileMtime = now - 1000;
  assert.equal(deriveStatus(s, now, CFG).status, 'running');
  s.lastActivityAt = s.fileMtime = now - 6 * 60000; s.turnEnd = 'completed'; s.turnOpen = false;
  assert.equal(deriveStatus(s, now, CFG).status, 'completed');
});

test('status: a quick tool pending for a long time is reported as probably waiting for approval', () => {
  const now = Date.now();
  const s = new SessionState('claude', 'y');
  s.alive = true; s.turnOpen = true; s.lastActivityAt = s.fileMtime = now - 60000;
  s.pendingSet('e1', { name: 'Edit', ts: now - 60000, summary: 'Edit src/a.js', track: true });
  const st = deriveStatus(s, now, CFG);
  assert.equal(st.status, 'waiting');
  assert.match(st.reason, /probably waiting for approval/);
  s.pending.clear();
  s.pendingSet('b1', { name: 'Bash', ts: now - 60000, summary: '$ npm test', track: true });
  assert.equal(deriveStatus(s, now, CFG).status, 'running', 'long Bash commands are normal, not an approval wait');
});

test('summaries redact secrets that appear in commands, prompts and output', () => {
  const s = new SessionState('claude', 'z');
  feed(claude, s, [
    { type: 'user', timestamp: new Date().toISOString(), message: { role: 'user', content: 'use token ghp_abcdefghijklmnopqrstuvwxyz0123456789 please' } },
    { type: 'assistant', timestamp: new Date().toISOString(), message: { id: 'q', role: 'assistant', stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'c', name: 'Bash', input: { command: 'curl -H "Authorization: Bearer abcdefghijklmnopqrstuvwxyz123456" x' } }] } },
  ]);
  const json = JSON.stringify(toSummary(s, { now: Date.now(), cfg: CFG, git: null }));
  assert.ok(!json.includes('ghp_abcdefghij'));
  assert.ok(!json.includes('abcdefghijklmnopqrstuvwxyz123456'));
});
