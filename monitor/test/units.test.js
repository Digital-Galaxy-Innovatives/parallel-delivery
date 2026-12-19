'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { Tailer } = require('../src/tail');
const { redact, clip, filetimeToMs, toPath, normPath } = require('../src/util');
const { classifyCommand, parseTestOutput } = require('../src/testparse');
const { PlanTracker } = require('../src/plan');
const { readGitInfo } = require('../src/git');
const { parseEtime } = require('../src/procs');
const { tmpdir } = require('./helpers');

test('tailer: reads appended lines and keeps a partial last line for the next pass', () => {
  const f = path.join(tmpdir(), 'a.jsonl');
  fs.writeFileSync(f, '{"a":1}\n{"a":2');
  const t = new Tailer(f);
  assert.deepEqual(t.poll().lines, ['{"a":1}']);
  assert.deepEqual(t.poll().lines, []);
  fs.appendFileSync(f, '}\n{"a":3}\n');
  assert.deepEqual(t.poll().lines, ['{"a":2}', '{"a":3}']);
});

test('tailer: multibyte characters split across reads survive', () => {
  const f = path.join(tmpdir(), 'u.jsonl');
  const line = Buffer.from('{"t":"héllo ✓ 日本"}\n');
  fs.writeFileSync(f, line.subarray(0, 11)); // cuts inside "é"/"✓"
  const t = new Tailer(f);
  assert.deepEqual(t.poll().lines, []);
  fs.appendFileSync(f, line.subarray(11));
  assert.deepEqual(t.poll().lines, ['{"t":"héllo ✓ 日本"}']);
});

test('tailer: truncation is detected and the file is re-read', () => {
  const f = path.join(tmpdir(), 't.jsonl');
  fs.writeFileSync(f, '{"n":1}\n{"n":2}\n{"n":3}\n');
  const t = new Tailer(f);
  t.poll();
  fs.writeFileSync(f, '{"n":9}\n');
  const r = t.poll();
  assert.equal(r.reset, true);
  assert.deepEqual(r.lines, ['{"n":9}']);
});

test('tailer: huge files are read as head + tail window, not whole', () => {
  const f = path.join(tmpdir(), 'big.jsonl');
  const lines = Array.from({ length: 2000 }, (_, i) => JSON.stringify({ i, pad: 'x'.repeat(100) }));
  fs.writeFileSync(f, lines.join('\n') + '\n');
  const t = new Tailer(f, { initialWindow: 20000, headBytes: 1000 });
  const r = t.poll();
  assert.ok(r.skippedBytes > 0);
  assert.equal(JSON.parse(r.head[0]).i, 0, 'head window starts at the first record');
  assert.equal(JSON.parse(r.lines[r.lines.length - 1]).i, 1999, 'tail window ends at the last record');
  assert.ok(r.lines.length < 2000);
  assert.doesNotThrow(() => r.lines.forEach((l) => JSON.parse(l)), 'no torn line at the window boundary');
});

test('tailer: missing file is reported, not thrown', () => {
  assert.equal(new Tailer(path.join(tmpdir(), 'nope.jsonl')).poll().missing, true);
});

test('tailer: findLast skips a valid JSON record until its newline arrives', (t) => {
  const dir = tmpdir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'history.jsonl');
  fs.writeFileSync(file, '{"n":1}\n{"n":2}');
  const tailer = new Tailer(file, { headBytes: 4 });

  assert.deepEqual(tailer.findLast(fs.statSync(file).size, JSON.parse), { n: 1 });
  fs.appendFileSync(file, '\n');
  assert.deepEqual(tailer.findLast(fs.statSync(file).size, JSON.parse), { n: 2 });
});

test('tailer: findLast scans at most 4 MiB for a match', (t) => {
  const dir = tmpdir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'history.jsonl');
  const limit = 4 * 1024 * 1024;
  const filler = '{"ignore":true}\n';
  fs.writeFileSync(file, '{"match":true}\n' + filler.repeat(Math.ceil(limit / filler.length)));
  const tailer = new Tailer(file, { headBytes: 300_000 });
  const read = t.mock.method(tailer, '_read');

  assert.equal(tailer.findLast(fs.statSync(file).size, (line) => JSON.parse(line).match), null);
  const bytesRead = read.mock.calls.reduce((total, { arguments: [start, end] }) => total + end - start, 0);
  assert.ok(bytesRead <= limit, `read ${bytesRead} bytes`);
});

test('redact: removes secrets but keeps branch names and ordinary text', () => {
  const s = [
    'key sk-ant-api03abcdefghijklmnopqrstuvwx',
    'ghp_abcdefghijklmnopqrstuvwxyz0123456789',
    'DATABASE_URL=postgres://user:hunter2pass@db:5432/x',
    'Authorization: Bearer abcdefghijklmnopqrstuvwxyz123456',
    'API_KEY=supersecretvalue123',
    'branch feature/sk-24-matching-library-interviews-to-farmers',
  ].join('\n');
  const r = redact(s);
  assert.ok(!r.includes('abcdefghijklmnopqrstuvwx'));
  assert.ok(!r.includes('hunter2pass'));
  assert.ok(!r.includes('supersecretvalue123'));
  assert.ok(r.includes('feature/sk-24-matching-library-interviews-to-farmers'));
  assert.ok(clip('x'.repeat(500), 50).length <= 50);
});

test('redact: real key formats and the usual ways a secret is passed on a command line', () => {
  const leaks = {
    'export K=sk-ant-api03-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789-abcdEFGH_ij': 'AbCdEfGhIjKlMnOp',
    'OPENAI=sk-proj-Ab_Cd-EfGhIjKlMnOpQrSt-UvWxYz012345': 'EfGhIjKlMnOp',
    'mysql -u root --password hunter22 db': 'hunter22',
    'mysql -u root -phunter22 db': 'hunter22',
    'tool --api-key abcd1234efgh': 'abcd1234efgh',
    'gh auth login --with-token tok_ABCDEFGH': 'tok_ABCDEFGH',
    'curl -u bob:s3cretpw https://x.example': 's3cretpw',
    'curl https://bob:s3cretpw@x.example/a': 's3cretpw',
    'DATABASE_URL=postgres://app:Ab/Cd+e=@db:5432/x': 'Ab/Cd',
    'Authorization: Basic Ym9iOnMzY3JldA==': 'Ym9iOnMzY3JldA',
    'git push https://glpat-AbCdEfGhIjKlMnOpQrSt@gitlab.com/x': 'AbCdEfGhIjKlMnOp',
    'NPM_TOKEN npm_AbCdEfGhIjKlMnOpQrStUvWxYz0123456789': 'AbCdEfGhIjKlMnOp',
    'HF hf_AbCdEfGhIjKlMnOpQrStUvWxYz012345': 'AbCdEfGhIjKlMnOp',
    'key AIzaSyAbCdEfGhIjKlMnOpQrStUvWxYz0123456': 'AbCdEfGhIjKlMnOp',
    'post https://hooks.slack.com/services/T000/B000/XXXXXXXXXXXXXXXX': 'XXXXXXXXXXXXXXXX',
    '-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAA\n-----END OPENSSH PRIVATE KEY-----': 'b3BlbnNzaC1rZXk',
  };
  for (const [text, secret] of Object.entries(leaks)) {
    const r = redact(text);
    assert.ok(!r.includes(secret), `${JSON.stringify(text)} → ${JSON.stringify(r)}`);
  }
  // running it again (wire.js redacts, then clip redacts) leaves one clean marker
  const twice = redact(redact('Authorization: Bearer abcdefghijklmnopqrstuvwxyz123456 API_KEY=supersecret'));
  assert.ok(!/\]\]/.test(twice), twice);
  assert.equal(redact('Authorization: Basic Ym9iOnMzY3JldA=='), 'Authorization: Basic [redacted]');
  // ordinary text survives
  for (const ok of ['git switch feature/sk-24-matching-library', 'git push origin fix/sk-test-harness-windows-timeouts', 'npm test -- --grep password-reset', 'ls -p src',
    'git commit --author "Jane Doe <j@example.com>" -m x']) {
    assert.equal(redact(ok), ok);
  }
});

test('util: FILETIME conversion matches a known instant; file URLs become paths', () => {
  // 2026-12-04T17:45:45Z
  assert.equal(filetimeToMs('134408799457991188') > 1796406300000, true);
  assert.equal(Math.floor(filetimeToMs("134408799457991188") / 1000), 1796406345);
  assert.equal(filetimeToMs('not a number'), null);
  // Drive letters and backslashes are paths only on Windows.
  if (process.platform === 'win32') {
    assert.equal(toPath('file:///C:/Users/x/y'), 'C:\\Users\\x\\y');
    assert.equal(normPath('C:\\A\\b\\'), normPath('c:/a/B'));
  }
  assert.match(normPath('/a/b/'), /\/a\/b$/, 'a trailing slash is dropped');
});

test('procs: etime parsing', () => {
  assert.equal(parseEtime('00:05'), 5);
  assert.equal(parseEtime('01:02:03'), 3723);
  assert.equal(parseEtime('2-00:00:10'), 172810);
});

test('testparse: classifies runners and ignores read-only commands and heredocs', () => {
  assert.equal(classifyCommand('npm test'), 'test');
  assert.equal(classifyCommand('cd server && npm run check'), 'test');
  assert.equal(classifyCommand('node --test test/'), 'test');
  assert.equal(classifyCommand('pytest -q tests/'), 'test');
  assert.equal(classifyCommand('npx eslint .'), 'lint');
  assert.equal(classifyCommand('npm run build'), 'build');
  assert.equal(classifyCommand('git diff --check'), null);
  assert.equal(classifyCommand('grep -r "npm test" docs'), null);
  assert.equal(classifyCommand("python - <<'EOF'\nprint('npm test')\nEOF"), null);
});

test('testparse: counts from node:test, jest, vitest, pytest, cargo and go', () => {
  assert.deepEqual(pick(parseTestOutput('# tests 10\n# pass 9\n# fail 1\n', true)), ['failed', 9, 1, 10]);
  assert.deepEqual(pick(parseTestOutput('ℹ tests 5\nℹ pass 5\nℹ fail 0\n', false)), ['passed', 5, 0, 5]);
  assert.deepEqual(pick(parseTestOutput('Tests:       1 failed, 2 skipped, 10 passed, 13 total', true)), ['failed', 10, 1, 13]);
  assert.deepEqual(pick(parseTestOutput(' \u001b[32mTests\u001b[39m  2 failed | 8 passed (10)', true)), ['failed', 8, 2, 10]);
  assert.deepEqual(pick(parseTestOutput('=== 1 failed, 4 passed, 1 skipped in 0.32s ===', true)), ['failed', 4, 1, 6]);
  assert.deepEqual(pick(parseTestOutput('test result: ok. 7 passed; 0 failed; 0 ignored', false)), ['passed', 7, 0, 7]);
  assert.deepEqual(pick(parseTestOutput('ok  \tpkg/a\t0.1s\nFAIL\tpkg/b\t0.2s\n', true)), ['failed', 1, 1, 2]);
});

test('testparse: exit code decides when there are no counts, and non-zero beats a clean count', () => {
  assert.equal(parseTestOutput('no tests here', false).status, 'passed');
  assert.equal(parseTestOutput('boom', true).status, 'failed');
  assert.equal(parseTestOutput('# tests 3\n# pass 3\n# fail 0\n', true).status, 'failed');
  assert.equal(parseTestOutput('Shell cwd was reset to /x', false).summary, 'no errors reported');
});
const pick = (r) => [r.status, r.passed, r.failed, r.total];

test('plan: update_plan semantics (items, advance, done, start) and completions', () => {
  const p = new PlanTracker();
  p.fromUpdatePlan({ items: [{ content: 'A', status: 'in_progress' }, { content: 'B', status: 'pending' }, { content: 'C', status: 'pending' }] });
  assert.deepEqual(p.fromUpdatePlan({ advance: true }), ['A']);
  assert.equal(p.items[1].status, 'in_progress');
  assert.deepEqual(p.fromUpdatePlan({ done: [3], start: 2 }), ['C']);
  assert.deepEqual(p.summary(), { total: 3, done: 2, active: 'B', items: p.items, updatedAt: null });
  assert.deepEqual(p.fromTodos([{ content: 'B', status: 'completed' }, { content: 'C', status: 'completed' }]), ['B']);
});

test('git: reads branch from HEAD, worktree .git file, detached HEAD — without running git', () => {
  const root = tmpdir();
  const main = path.join(root, 'main');
  fs.mkdirSync(path.join(main, '.git', 'worktrees', 'wt1'), { recursive: true });
  fs.writeFileSync(path.join(main, '.git', 'HEAD'), 'ref: refs/heads/dev\n');
  fs.writeFileSync(path.join(main, '.git', 'worktrees', 'wt1', 'HEAD'), 'ref: refs/heads/feature/sk-9-thing\n');
  fs.writeFileSync(path.join(main, '.git', 'worktrees', 'wt1', 'commondir'), '../..\n');
  const wt = path.join(root, 'wt1');
  fs.mkdirSync(path.join(wt, 'sub'), { recursive: true });
  fs.writeFileSync(path.join(wt, '.git'), `gitdir: ${path.join(main, '.git', 'worktrees', 'wt1')}\n`);

  const a = readGitInfo(main);
  assert.equal(a.branch, 'dev');
  assert.equal(a.isWorktree, false);
  const b = readGitInfo(path.join(wt, 'sub')); // subdirectory of a worktree
  assert.equal(b.branch, 'feature/sk-9-thing');
  assert.equal(b.isWorktree, true);
  assert.equal(b.worktreeName, 'wt1');
  assert.equal(b.repoName, 'main');
  assert.equal(path.resolve(b.repoRoot), path.resolve(main));

  fs.writeFileSync(path.join(main, '.git', 'HEAD'), '0123456789abcdef0123456789abcdef01234567\n');
  const c = readGitInfo(main);
  assert.equal(c.detached, true);
  assert.equal(c.branch, '0123456');
  assert.equal(readGitInfo(path.join(root, 'gone')).exists, false);
  assert.equal(readGitInfo(null).branch, null);
});

test('report config: tokenEnv, https only, loopback http allowed, bad entries refused', () => {
  const { loadConfig } = require('../src/config');
  const fsx = require('node:fs');
  const px = require('node:path');
  const dir = require('./helpers').tmpdir('amd-cfg-');
  const load = (obj, env = {}) => {
    const f = px.join(dir, `c${Math.random().toString(36).slice(2)}.json`);
    fsx.writeFileSync(f, JSON.stringify(obj));
    return loadConfig({ argv: ['--config', f], env });
  };
  const c = load({ report: { hubs: [{ url: 'https://Hub.example.com/', tokenEnv: 'T', projects: ['GitHub.com/Org/Repo', 'git@github.com:Org/Other.git'] }] } }, { T: 'abc' });
  assert.deepEqual(c.report.hubs[0], { url: 'https://hub.example.com', token: 'abc', projects: ['github.com/org/repo', 'github.com/org/other'] });
  assert.throws(() => load({ report: { hubs: [{ url: 'http://hub.example.com', token: 'x', projects: [] }] } }), /https/);
  assert.equal(load({ report: { hubs: [{ url: 'http://127.0.0.1:9', token: 'x', projects: [] }] } }).report.hubs.length, 1);
  assert.throws(() => load({ report: { hubs: [{ url: 'https://h.example.com', projects: [] }] } }), /token/);
  assert.throws(() => load({ report: { hubs: [{ url: 'https://h.example.com', tokenEnv: 'MISSING', projects: [] }] } }), /token/);
  assert.equal(load({}).report, null);
});

const { parseProgress } = require('../src/progress');
test('progress_counts_and_percents', () => {
  assert.deepEqual(parseProgress(['Running tests 45/120']), { done: 45, total: 120 });
  assert.deepEqual(parseProgress(['[12/40] compiling']), { done: 12, total: 40 });
  assert.deepEqual(parseProgress(['step (3 of 9)']), { done: 3, total: 9 });
  assert.deepEqual(parseProgress(['Downloading 37%']), { pct: 37 });
  assert.deepEqual(parseProgress(['37.5% done']), { pct: 37.5 });
  assert.deepEqual(parseProgress(['Running tests 5/20']), { done: 5, total: 20 });
  assert.deepEqual(parseProgress(['Compiling 12/30 modules']), { done: 12, total: 30 });
});
test('progress_newest_wins', () => {
  assert.deepEqual(parseProgress(['10/100', '20/100', 'some later line']), { done: 20, total: 100 });
  assert.deepEqual(parseProgress(['\u001b[32m 50%\u001b[0m']), { pct: 50 });
  assert.deepEqual(parseProgress(['10%\r20%\r30%']), { pct: 30 });
});
test('progress_rejects_lookalikes', () => {
  for (const l of ['on 12/13 at noon', 'released 2026/12/13', 'see src/1/2/file.js', 'https://x.y/1/2', 'v1.2/3',
                   '100/0 items', '5/3', '120%', 'ratio a1/2b', '1/1',
                   'due 12/13 2026', '12/13 09:30 build', 'Dec 12/13']) {
    assert.equal(parseProgress([l]), null, l);
  }
  assert.equal(parseProgress([]), null);
  assert.equal(parseProgress(null), null);
});
