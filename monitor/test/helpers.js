'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

/** Synthetic, secret-free fixtures. Nothing here is copied from a real session. */
function tmpdir(prefix = 'amd-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

const iso = (ms) => new Date(ms).toISOString();
const jl = (objs) => objs.map((o) => JSON.stringify(o)).join('\n') + '\n';

function claudeRecords({ sessionId, cwd, branch = 'feature/demo', t0 = Date.now() - 60000 } = {}) {
  const base = (i) => ({ sessionId, cwd, gitBranch: branch, version: '2.1.0', entrypoint: 'cli', timestamp: iso(t0 + i * 1000), isSidechain: false });
  let n = 0;
  const next = () => base(n++);
  const out = [];
  out.push({ type: 'custom-title', customTitle: 'Demo story', sessionId });
  out.push({ ...next(), type: 'user', permissionMode: 'default', message: { role: 'user', content: '<system-reminder>ignore me</system-reminder>Build the widget and run the tests' } });
  out.push({ ...next(), type: 'assistant', message: { id: 'm1', model: 'claude-test-1', role: 'assistant', stop_reason: 'tool_use', usage: { input_tokens: 10, cache_read_input_tokens: 90, output_tokens: 5 }, content: [{ type: 'tool_use', id: 't1', name: 'TodoWrite', input: { todos: [{ content: 'Write widget', status: 'in_progress' }, { content: 'Run tests', status: 'pending' }] } }] } });
  out.push({ ...next(), type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] } });
  out.push({ ...next(), type: 'assistant', message: { id: 'm2', model: 'claude-test-1', role: 'assistant', stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 't2', name: 'Edit', input: { file_path: path.join(cwd, 'src', 'widget.js') } }] } });
  out.push({ ...next(), type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't2', content: 'edited' }] } });
  out.push({ ...next(), type: 'assistant', message: { id: 'm3', model: 'claude-test-1', role: 'assistant', stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 't3', name: 'TodoWrite', input: { todos: [{ content: 'Write widget', status: 'completed' }, { content: 'Run tests', status: 'in_progress' }] } }, { type: 'tool_use', id: 't4', name: 'Bash', input: { command: 'npm test' } }] } });
  out.push({ ...next(), type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't4', is_error: true, content: 'Exit code 1\n# tests 4\n# pass 3\n# fail 1\n' }] } });
  out.push({ ...next(), type: 'assistant', message: { id: 'm4', model: 'claude-test-1', role: 'assistant', stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 't5', name: 'Bash', input: { command: 'npm test' } }] } });
  out.push({ ...next(), type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't5', content: '# tests 4\n# pass 4\n# fail 0\n' }] } });
  out.push({ ...next(), type: 'assistant', message: { id: 'm5', model: 'claude-test-1', role: 'assistant', stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 't6', name: 'Bash', input: { command: 'git commit -m "Add widget"' } }] } });
  out.push({ ...next(), type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't6', content: '[feature/demo abc1234] Add widget\n 1 file changed' }] } });
  return { records: out, base: next, count: () => n };
}

function claudeEnd(f) {
  return { ...f.base(), type: 'assistant', message: { id: 'm9', model: 'claude-test-1', role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'All done. Widget built and tests pass.' }] } };
}

function codexRecords({ id, cwd, branch = 'feature/x', t0 = Date.now() - 60000, headless = true, fail = false } = {}) {
  const ts = (i) => iso(t0 + i * 1000);
  let o = 0;
  const rec = (i, type, payload) => ({ timestamp: ts(i), ordinal: o++, type, payload });
  const out = [];
  out.push(rec(0, 'session_meta', { id, session_id: id, timestamp: ts(0), cwd, originator: headless ? 'codex_exec' : 'Codex Desktop', source: headless ? 'exec' : 'vscode', cli_version: '0.1.0', git: { branch, commit_hash: 'deadbeef' } }));
  out.push(rec(1, 'event_msg', { type: 'task_started', turn_id: 'turn1' }));
  out.push(rec(2, 'event_msg', { type: 'thread_settings_applied', thread_settings: { model: 'gpt-test', approval_policy: 'never' } }));
  out.push(rec(3, 'event_msg', { type: 'item_completed', item: { type: 'UserMessage', content: [{ type: 'text', text: 'Implement the parser and test it' }] } }));
  out.push(rec(4, 'response_item', { type: 'function_call', name: 'update_plan', call_id: 'p1', arguments: JSON.stringify({ plan: [{ step: 'Write parser', status: 'in_progress' }, { step: 'Test it', status: 'pending' }] }) }));
  out.push(rec(5, 'event_msg', { type: 'item_completed', item: { type: 'CommandExecution', id: 'c1', command: ['pwsh.exe', '-Command', 'node --test test/'], cwd: `file:///${cwd.replace(/\\/g, '/')}`, status: 'completed', exit_code: 0, aggregated_output: 'ℹ tests 6\nℹ pass 6\nℹ fail 0\n', duration: { secs: 2, nanos: 500000000 } } }));
  out.push(rec(6, 'event_msg', { type: 'item_completed', item: { type: 'FileChange', id: 'f1', changes: { [path.join(cwd, 'a.js')]: { type: 'add', content: 'x' } } } }));
  out.push(rec(7, 'event_msg', { type: 'item_completed', item: { type: 'CommandExecution', id: 'c2', command: ['bash', '-lc', 'rg foo'], status: 'failed', exit_code: -1, aggregated_output: 'CreateProcessAsUserW failed: 5 (Access is denied.)', duration: { secs: 0, nanos: 0 } } }));
  out.push(rec(8, 'event_msg', { type: 'token_count', info: { total_token_usage: { input_tokens: 1000, cached_input_tokens: 400, output_tokens: 50 }, last_token_usage: { input_tokens: 900 }, model_context_window: 10000 }, rate_limits: { primary: { used_percent: 12 } } }));
  if (fail) out.push(rec(9, 'event_msg', { type: 'task_complete', last_agent_message: null, error: { message: JSON.stringify({ error: { message: 'model not supported' } }) } }));
  else out.push(rec(9, 'event_msg', { type: 'task_complete', last_agent_message: 'Parser done, tests pass.' }));
  return out;
}

/** Create fake ~/.claude and ~/.codex trees. */
function fakeHomes({ withClaudeLive = true } = {}) {
  const root = tmpdir();
  const claudeHome = path.join(root, '.claude');
  const codexHome = path.join(root, '.codex');
  const usageFile = path.join(root, 'claude-usage.json');
  const env = { PARALLEL_DELIVERY_CLAUDE_USAGE_FILE: usageFile };
  const repo = path.join(root, 'proj');
  fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.git', 'HEAD'), 'ref: refs/heads/feature/demo\n');
  fs.mkdirSync(path.join(claudeHome, 'sessions'), { recursive: true });
  fs.mkdirSync(path.join(claudeHome, 'projects', 'slug'), { recursive: true });

  const sessionId = crypto.randomUUID();
  const f = claudeRecords({ sessionId, cwd: repo });
  const claudeFile = path.join(claudeHome, 'projects', 'slug', `${sessionId}.jsonl`);
  fs.writeFileSync(claudeFile, jl(f.records));
  if (withClaudeLive) {
    fs.writeFileSync(path.join(claudeHome, 'sessions', `${process.pid}.json`), JSON.stringify({ pid: process.pid, sessionId, cwd: repo, startedAt: Date.now() - 60000, kind: 'interactive', entrypoint: 'cli', name: 'Fixture session', status: 'busy', updatedAt: Date.now() }));
  }

  const d = new Date();
  const dir = path.join(codexHome, 'sessions', String(d.getFullYear()), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0'));
  fs.mkdirSync(dir, { recursive: true });
  const cid = crypto.randomUUID();
  const codexFile = path.join(dir, `rollout-2026-01-01T00-00-00-${cid}.jsonl`);
  fs.writeFileSync(codexFile, jl(codexRecords({ id: cid, cwd: repo })));
  return { root, claudeHome, codexHome, usageFile, env, repo, sessionId, claudeFile, codexFile, cid, fixture: f };
}

function snapshotTree(root) {
  const out = {};
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else {
        const st = fs.statSync(p);
        out[p] = `${st.size}:${st.mtimeMs}:${crypto.createHash('sha1').update(fs.readFileSync(p)).digest('hex')}`;
      }
    }
  };
  walk(root);
  return out;
}

module.exports = { tmpdir, jl, iso, claudeRecords, claudeEnd, codexRecords, fakeHomes, snapshotTree };
