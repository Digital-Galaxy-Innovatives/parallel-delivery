'use strict';
// Plain snapshots for the rule tests (what board.cjs would make of GitHub's answers), and whole runs for the CLI tests.
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { makeProject, fakeGh, fakeTool, minimalPath } = require('./harness');

const scripts = path.resolve(__dirname, '../../skill/parallel-delivery/scripts');
const load = (name) => require(path.join(scripts, 'fleet', `${name}.cjs`));

const NOW = Date.parse('2030-01-10T12:00:00Z');
const MIN = 60000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const SHA = 'a'.repeat(40);
const HEAD = 'b'.repeat(40);

const settingsText = (extra = []) => ['fleet: on', 'working_branch: dev', 'release_branch: main',
  'coordinator_agent: claude:model-a', 'agents: claude:model-a, codex:model-b', 'deploy_command: node deploy.js',
  'merge_working_branch_by: coordinator', ...extra].join('\n');
const settings = (extra) => load('settings').parse(settingsText(extra));

const tool = (name, model, account = 'A') => ({ tool: name, models: [model], account });
const BOTH = [tool('claude', 'model-a'), tool('codex', 'model-b')];
const card = (server, { tools = BOTH, jobs = 2, at = NOW - DAY } = {}) => ({ server, jobs, at, tools });

const issue = (number, o = {}) => ({ number, title: `Story ${number}`, body: 'Do the thing.', labels: [], assignees: [],
  createdAt: NOW - 2 * DAY, updatedAt: NOW - DAY, claimed: [], claimedAt: null, own: [], ...o });
const ready = (number, o) => issue(number, { labels: ['agent-ready'], ...o });
const fleetIssue = (number, o) => issue(number, { labels: ['agent-ready', 'fleet', 'in-progress'], assignees: ['fleet-bot'], ...o });

const green = [{ name: 'test', state: 'pass', url: 'https://example.invalid/run/1' }];
const red = [{ name: 'lint', state: 'fail', url: 'https://example.invalid/run/2' }];
const pr = (number, o = {}) => ({ number, branch: `feature/x-${number}-thing`, head: HEAD, base: 'dev', mergeable: 'MERGEABLE',
  draft: false, fork: false, createdAt: NOW - DAY, story: null, checks: green, reviews: [], own: [], ...o });
const review = (verdict, { commit = HEAD.slice(0, 7), at = NOW - HOUR, id = 1 } = {}) => ({ id, verdict, commit, at, body: `Review: ${verdict} at ${commit}\n\nnotes` });

// A build brief of story <issue>; its branch is feature/x-<issue>-thing-a<attempt>.
const brief = (id, number, o = {}) => ({ id, issue: number, attempt: 1, kind: 'build', from: 'dev', tool: 'claude', model: 'model-a',
  effort: 'high', runner: ['fleet', 'server-one', 'agent-claude'], account: 'A', counts: true, at: NOW - 3 * HOUR, text: `Build story ${number}.`,
  ...o, branch: o.branch ?? `feature/x-${number}-thing-a${o.attempt ?? 1}` });
const done = (briefId, outcome = 'done', o = {}) => ({ brief: briefId, outcome, account: null, resetAt: null, at: NOW - 2 * HOUR, on: null, ...o });

function snapshot(parts = {}) {
  const s = { now: NOW, me: 'fleet-bot', cfg: settings(), working: { sha: SHA, check: 'green', failed: [] },
    cards: [card('one')], issues: [], prs: [], merged: [], briefs: [], results: [], runs: [], remoteBranches: [],
    changes: [], lock: null, bad: [], ...parts };
  s.status = { issue: 1, labels: [], commentId: null, body: '', ...parts.status,
    state: { deployedSha: SHA, deployTriedSha: SHA, ...parts.status?.state } };
  return s;
}

// What a pass does with the coordinator's answer (an object, a text, or null for none).
function pass(s, answer = null) {
  const rules = load('rules');
  let checked = { answer: null, refused: [] };
  if (answer !== null) {
    const text = typeof answer === 'string' ? answer : JSON.stringify(answer);
    checked = load('coordinator').check(text, rules.plan(s, null).asked, s);
  }
  const p = rules.plan(s, checked.answer);
  return { ...p, refused: [...checked.refused, ...p.refused], of: (type) => p.actions.filter((a) => a.type === type) };
}

const start = (number, o = {}) => ({ issue: number, brief: `Build ${number}.`, tool: 'codex', model: 'model-b', effort: 'high', reason: 'separate files', ...o });
const fix = (number, o = {}) => ({ issue: number, brief: `Fix ${number}.`, tool: 'claude', model: 'model-a', effort: 'medium', ...o });

// ---- Whole runs: a throwaway project with the pass installed in it, a fake gh, a fake agent and a fake wait-and-merge.

const INSTALLED = '.claude/skills/parallel-delivery/scripts';
const posix = (p) => p.replace(/\\/g, '/');
const iso = (ago = 0) => new Date(Date.now() - ago).toISOString();
const marker = (kind, data, text = '') => `<!-- fleet:${kind} ${JSON.stringify(data)} -->\n${text}`;
const ghComment = (id, body, o = {}) => ({ id, body, user: { login: 'fleet-bot', type: 'User' }, author_association: 'NONE', created_at: iso(HOUR), ...o });
const ghIssue = (number, o = {}) => ({ number, title: `Story ${number}`, body: 'Do the thing.', labels: [], assignees: [], comments: 0,
  user: { login: 'owner', type: 'User' }, author_association: 'OWNER', created_at: iso(2 * DAY), updated_at: iso(DAY), ...o });
const ghPr = (number, head, o = {}) => ({ number, headRefName: `feature/x-${number}-thing`, headRefOid: head, baseRefName: 'dev', body: '',
  mergeable: 'MERGEABLE', isDraft: false, isCrossRepository: false, createdAt: iso(DAY),
  statusCheckRollup: [{ __typename: 'CheckRun', name: 'test', status: 'COMPLETED', conclusion: 'SUCCESS', workflowName: 'ci', detailsUrl: 'https://example.invalid/1' }], ...o });
const ciRun = (sha, o = {}) => ({ id: 1, name: 'ci', path: '.github/workflows/ci.yml', status: 'completed', conclusion: 'success', head_sha: sha,
  head_branch: 'dev', event: 'push', created_at: iso(HOUR), ...o });
const cardComment = () => ghComment(10, marker('card', { server: 'one', jobs: 3, at: iso(), tools: BOTH }));

const agentScript = (outside, name) => `const fs = require('fs'); const o = ${JSON.stringify(posix(outside))};
fs.appendFileSync(o + '/${name}-log', JSON.stringify(process.argv.slice(2)) + '\\n');
fs.writeFileSync(o + '/${name}-env', JSON.stringify(Object.keys(process.env)));
if (fs.existsSync(o + '/hang')) { setInterval(() => {}, 1000); }
else {
  if (fs.existsSync(o + '/answer')) process.stdout.write(fs.readFileSync(o + '/answer', 'utf8'));
  else process.exit(1);
}
`;

// board: { issues, comments: { n: [] }, prs, merged, jobRuns, laterRuns, headRuns, reread: { n: issue } }. The status issue is #1.
// permissions: { login: 'write' }, null where GitHub refuses to say.
// jobRuns is the first page of the run list, laterRuns the second; requested, waiting, pending, queued and in_progress are the lists by status.
function ghRules(sha, board) {
  const repo = String.raw`repos/\{owner\}/\{repo\}`;
  const listed = (re, value) => ({ match: new RegExp(re), out: JSON.stringify([value]) });
  const issues = board.issues ?? [ghIssue(1, { title: 'Delivery status', comments: 1 })];
  const comments = { 1: [cardComment()], ...board.comments };
  return [
    { match: new RegExp(`^api -X POST ${repo}/issues/\\d+/comments `), out: '{"id": 900}' },
    { match: new RegExp(`^api -X POST ${repo}/issues --input `), out: '{"number": 1}' },
    { match: /^api -X (POST|DELETE|PATCH) /, out: '{}' },
    { match: /^(workflow run|pr close|run cancel) /, code: board.workflowFails ? 1 : 0 },
    { match: /^api user$/, out: '{"login":"fleet-bot"}' },
    ...Object.entries({ owner: 'admin', ...board.permissions }).map(([login, permission]) => ({ match: new RegExp(`^api ${repo}/collaborators/${login}/permission$`),
      code: permission ? 0 : 1, out: JSON.stringify(permission ? { permission } : { message: 'Must have push access to view collaborator permission.', status: '403' }) })),
    listed(`^api --paginate --slurp ${repo}/issues\\?state=open`, issues),
    ...Object.entries(comments).map(([n, list]) => listed(`^api --paginate --slurp ${repo}/issues/${n}/comments`, list)),
    listed(`^api --paginate --slurp ${repo}/issues/\\d+/comments`, []),
    ...issues.map((i) => ({ match: new RegExp(`^api ${repo}/issues/${i.number}$`), out: JSON.stringify(board.reread?.[i.number]
      ?? { ...i, assignees: [{ login: 'fleet-bot' }] }) })),
    { match: /^pr list .*--state open/, out: JSON.stringify(board.prs ?? []) },
    { match: /^pr list .*--state merged/, out: JSON.stringify(board.merged ?? []) },
    ...[board.jobRuns ?? [], board.laterRuns ?? []].map((runs, i) => ({ match: new RegExp(`actions/runs\\?per_page=100&page=${i + 1}$`),
      out: JSON.stringify({ workflow_runs: runs.map((r) => ({ event: 'workflow_dispatch', ...r })) }) })),
    ...['requested', 'waiting', 'pending', 'queued', 'in_progress'].map((status) => ({ match: new RegExp(`actions/runs\\?status=${status}&per_page=100$`),
      out: JSON.stringify({ workflow_runs: (board[status] ?? []).map((r) => ({ event: 'workflow_dispatch', status, ...r })) }) })),
    { match: /actions\/runs\?head_sha=/, out: JSON.stringify({ workflow_runs: board.headRuns ?? [ciRun(sha)] }) },
  ];
}

function install(root, outside) {
  const target = path.join(root, INSTALLED);
  fs.mkdirSync(path.join(target, 'fleet'), { recursive: true });
  fs.copyFileSync(path.join(scripts, 'fleet-pass.cjs'), path.join(target, 'fleet-pass.cjs'));
  for (const f of fs.readdirSync(path.join(scripts, 'fleet'))) fs.copyFileSync(path.join(scripts, 'fleet', f), path.join(target, 'fleet', f));
  const o = posix(outside);
  fs.writeFileSync(path.join(target, 'wait-and-merge.sh'),
    `#!/usr/bin/env bash\necho "$*" >> "${o}/merge-log"\nif [ -f "${o}/merge-exit" ]; then echo refused >&2; exit 1; fi\n`);
  fs.writeFileSync(path.join(target, 'wait-and-merge.ps1'),
    `param([Parameter(Position = 0)][int]$Pr, [switch]$NoWait, [switch]$NoCheck)\n` +
    `Add-Content -Path "${o}/merge-log" -Value "$Pr $(if ($NoWait) {'--no-wait'}) $(if ($NoCheck) {'--no-check'})"\n` +
    `if (Test-Path "${o}/merge-exit") { [Console]::Error.WriteLine('refused'); exit 1 }\n`);
}

function project({ settingsExtra = [], fleet = 'on', board = {}, answer } = {}) {
  const extra = [`fleet: ${fleet}`, 'coordinator_agent: claude:model-a', 'agents: claude:model-a, codex:model-b', ...settingsExtra].join('\n');
  const p = makeProject({ deliveryExtra: extra });
  const bin = fakeGh(p.outside, []);
  // Bodies come on standard input: shown after the arguments, so that the log and the rules see them.
  const gh = path.join(bin, 'gh.js');
  fs.writeFileSync(gh, "if (process.argv.includes('--input')) for (const [k, v] of Object.entries(JSON.parse(require('fs').readFileSync(0, 'utf8')))) process.argv.push(k + '=' + v);\n"
    + fs.readFileSync(gh, 'utf8'));
  for (const name of ['claude', 'codex', 'agy']) fakeTool(bin, name, agentScript(p.outside, name));
  install(p.root, p.outside);
  const sha = p.git('rev-parse', 'HEAD').trim();
  // Rules can be replaced between two runs: the board changes.
  const setBoard = (b) => {
    const rules = ghRules(sha, b).map((r) => ({ source: r.match.source, flags: r.match.flags, out: r.out ?? '', code: r.code ?? 0 }));
    fs.writeFileSync(path.join(p.outside, 'gh-rules.json'), JSON.stringify(rules));
    fs.rmSync(path.join(p.outside, 'gh-log'), { force: true });
  };
  setBoard(typeof board === 'function' ? board(sha) : board);
  if (answer !== undefined) p.write('answer', typeof answer === 'string' ? answer : JSON.stringify(answer));

  // Not spawnSync: it would block this process, and the tests of the file would run one at a time.
  const run = (args = [], env = {}) => new Promise((resolve, reject) => {
    const e = { ...process.env, ...env };
    for (const k of Object.keys(e)) if (k.toUpperCase() === 'PATH' || (k === 'FLEET_HUB_TOKEN' && !('FLEET_HUB_TOKEN' in env))) delete e[k];
    e.PATH = minimalPath(bin);
    const child = spawn(process.execPath, [path.join(p.root, INSTALLED, 'fleet-pass.cjs'), ...args],
      { cwd: p.root, env: e, stdio: ['ignore', 'pipe', 'pipe'], timeout: 90000 });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (d) => { stdout += d; });
    child.stderr.setEncoding('utf8').on('data', (d) => { stderr += d; });
    child.once('error', reject);
    child.once('close', (code) => resolve({ code, stdout, all: stdout + stderr }));
  });
  // Every call gh was given that changes something.
  const writes = () => p.read('gh-log').split('\n').filter((l) => /^(api -X|workflow run|pr close|run cancel)/.test(l));
  return { ...p, bin, sha, run, setBoard, writes, gh: () => p.read('gh-log') };
}

// The body of the last status comment the pass wrote, as gh was given it.
function statusBody(log) {
  const all = [...log.matchAll(/^api -X (?:POST|PATCH) \S+ --input - body=(<!-- fleet:status [\s\S]*?)(?=\n(?:api|pr|workflow|run) |\n?$(?![\s\S]))/gm)];
  return all.length ? all[all.length - 1][1].replace(/\n$/, '') : null;
}

// A hub in its own process (the pass is run with spawnSync): it writes what it is sent and answers with status.
function startHub(dir, status = 200) {
  const out = posix(path.join(dir, 'hub-log'));
  const child = spawn(process.execPath, ['-e',
    `const fs = require('fs'); const s = require('http').createServer((q, r) => { let b = ''; q.on('data', (d) => b += d); q.on('end', () => {
       fs.appendFileSync(${JSON.stringify(out)}, JSON.stringify({ method: q.method, url: q.url, auth: q.headers.authorization, body: b }) + '\\n');
       r.statusCode = ${status}; r.end('you sent ' + q.headers.authorization); }); });
     s.listen(0, '127.0.0.1', () => console.log(s.address().port));`], { stdio: ['ignore', 'pipe', 'inherit'] });
  return new Promise((resolve, reject) => {
    child.stdout.once('data', (d) => resolve({ url: `http://127.0.0.1:${String(d).trim()}`, stop: () => child.kill() }));
    child.once('error', reject);
  });
}

module.exports = { project, statusBody, startHub, marker, ghComment, ghIssue, ghPr, ciRun, cardComment, iso, INSTALLED,
  minimalPath, scripts, load, NOW, MIN, HOUR, DAY, SHA, HEAD, BOTH, settings, settingsText, tool, card, issue, ready, fleetIssue,
  green, red, pr, review, brief, done, snapshot, pass, start, fix };
