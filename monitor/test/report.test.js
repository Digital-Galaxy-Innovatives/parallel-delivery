'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { tmpdir } = require('./helpers');
const { readGitInfo } = require('../src/git');
const { Reporter } = require('../src/report');

const HUB_YML = (url) => `team_hub: ${url}\n`;

function makeRepo(root, name, { hub, remote }) {
  const dir = path.join(root, name);
  fs.mkdirSync(path.join(dir, '.git', 'worktrees'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  fs.writeFileSync(path.join(dir, '.git', 'config'), `[remote "origin"]\n\turl = ${remote}\n`);
  if (hub) fs.writeFileSync(path.join(dir, 'delivery.yml'), HUB_YML(hub));
  return dir;
}

function makeWorktree(root, main, name, hub) {
  const wt = path.join(root, name);
  const gd = path.join(main, '.git', 'worktrees', name);
  fs.mkdirSync(gd, { recursive: true });
  fs.mkdirSync(wt);
  fs.writeFileSync(path.join(wt, '.git'), `gitdir: ${gd}\n`);
  fs.writeFileSync(path.join(gd, 'HEAD'), 'ref: refs/heads/wt-branch\n');
  fs.writeFileSync(path.join(gd, 'commondir'), '../..\n');
  if (hub) fs.writeFileSync(path.join(wt, 'delivery.yml'), HUB_YML(hub));
  return wt;
}

/** A fake hub that records bodies and keeps state the way the real one does. */
function fakeHub({ status = 200, hang = false } = {}) {
  const bodies = [];
  const state = new Map();
  let open = 0;
  let maxOpen = 0;
  let requests = 0;
  const server = http.createServer((req, res) => {
    requests++;
    open++;
    maxOpen = Math.max(maxOpen, open);
    res.on('close', () => open--);
    if (hang) return;
    let data = '';
    req.on('data', (c) => (data += c));
    req.on('end', () => {
      if (status !== 200) {
        res.writeHead(status);
        return res.end('{}');
      }
      if (req.method === 'POST') {
        const b = JSON.parse(data);
        bodies.push(b);
        if (b.full && !b.truncated) state.clear();
        for (const k of b.removed) state.delete(k);
        for (const s of b.sessions) state.set(s.key, s);
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, deviceId: 'dev1' }));
    });
  });
  return new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${server.address().port}`, bodies, state, server, stats: () => ({ requests, maxOpen }) })),
  );
}

function fixture(hubUrl) {
  const root = tmpdir('amd-rep-');
  const shared = makeRepo(root, 'shared', { hub: hubUrl, remote: 'git@github.com:org/shared.git' });
  const otherhub = makeRepo(root, 'otherhub', { hub: 'https://other.example.com', remote: 'git@github.com:org/otherhub.git' });
  const priv = makeRepo(root, 'private', { hub: hubUrl, remote: 'git@github.com:org/private.git' });
  const wt = makeWorktree(root, shared, 'shared-wt', 'https://other.example.com');
  const cwd = {};
  const sum = (key, dir, extra = {}) => {
    cwd[key] = dir;
    return { key, agent: 'claude', name: null, status: 'running', worktree: path.basename(dir), branch: 'main', activity: { kind: 'tool', text: `Edit ${dir}${path.sep}x.js` }, plan: { items: [] }, lastActivityAt: 1, ...extra };
  };
  const summaries = [
    sum('claude:s1', shared, { task: 'Shared task' }),
    sum('claude:s2', otherhub, { task: 'Otherhub task' }),
    sum('claude:s3', priv, { task: 'Private task', branch: 'secret-branch' }),
    sum('claude:s1/a', priv, {
      parentKey: 'claude:s1',
      subagent: { type: 'Explore' },
      branch: 'secret-branch',
      // the way Claude Code's Bash tool (Git Bash) spells a Windows path
      activity: { kind: 'tool', text: `$ cd ${priv.replace(/^([A-Za-z]):/, (_, d) => '/' + d.toLowerCase()).replace(/\\/g, '/')} && npm test` },
    }),
    sum('claude:s3/b', shared, { parentKey: 'claude:s3', subagent: { type: 'Explore' }, task: 'Child of private' }),
    sum('claude:s4', wt, { task: 'Worktree task' }),
  ];
  const store = { list: () => summaries, gitOf: (k) => (cwd[k] ? readGitInfo(cwd[k]) : null) };
  return { store, summaries };
}

const FAST = { batchMs: 10, fullMs: 150, timeoutMs: 200, minBackoffMs: 50, maxBackoffMs: 400 };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 2000) {
  const t = Date.now();
  while (!fn()) {
    if (Date.now() - t > ms) throw new Error('timed out');
    await wait(10);
  }
}
const cfgFor = (url, projects = ['github.com/org/shared', 'github.com/org/otherhub']) => ({ report: { hubs: [{ url, token: 't0k', projects }] } });

test('leak test: only the shared project reaches the hub', async () => {
  const hub = await fakeHub();
  const { store } = fixture(hub.url);
  const r = new Reporter(store, cfgFor(hub.url), FAST);
  r.start();
  try {
    await until(() => hub.bodies.length >= 2);
    const all = JSON.stringify(hub.bodies);
    const user = os.userInfo().username;
    const banned = ['otherhub', 'private', 'secret-branch', 'Private task', 'Child of private', 'Worktree task', 'shared-wt', 's1/a', 'claude:s1'];
    if (user.length >= 3) banned.push(user);
    for (const s of banned) assert.ok(!all.toLowerCase().includes(s.toLowerCase()), s);
    assert.equal(hub.state.size, 2);
    assert.ok([...hub.state.values()].every((s) => s.project === 'github.com/org/shared'));
    assert.equal(r.status()[0].ok, true);
    assert.deepEqual(r.status()[0].sharedKeys.sort(), ['claude:s1', 'claude:s1/a']);
  } finally {
    r.stop();
    hub.server.close();
  }
});

test('unsharing removes sessions from the hub', async () => {
  const hub = await fakeHub();
  const { store } = fixture(hub.url);
  const cfg = cfgFor(hub.url);
  const r = new Reporter(store, cfg, FAST);
  r.start();
  try {
    await until(() => hub.state.size === 2);
    cfg.report.hubs[0].projects = [];
    // The hub empties its state before the reporter has read the reply: wait for both.
    await until(() => hub.state.size === 0 && r.status()[0].shared === 0);
    assert.equal(r.status()[0].shared, 0);
  } finally {
    r.stop();
    hub.server.close();
  }
});

test('401 backs off and reports unauthorized', async () => {
  const hub = await fakeHub({ status: 401 });
  const { store } = fixture(hub.url);
  const r = new Reporter(store, cfgFor(hub.url), FAST);
  r.start();
  try {
    await wait(700);
    assert.ok(hub.stats().requests <= 6, `requests: ${hub.stats().requests}`);
    assert.equal(r.status()[0].lastError, 'unauthorized');
    assert.equal(r.status()[0].ok, false);
  } finally {
    r.stop();
    hub.server.close();
  }
});

test('a hub that never answers gets one request at a time', async () => {
  const hub = await fakeHub({ hang: true });
  const { store } = fixture(hub.url);
  const r = new Reporter(store, cfgFor(hub.url), FAST);
  r.start();
  try {
    await wait(600);
    assert.equal(hub.stats().maxOpen, 1);
    assert.match(r.status()[0].lastError, /timeout|abort/i);
  } finally {
    r.stop();
    hub.server.closeAllConnections();
    hub.server.close();
  }
});

test('store.gitOf gives a session\'s own git info; meta carries the reporter status', async () => {
  const { Store } = require('../src/store');
  const { fakeHomes } = require('./helpers');
  const { loadConfig } = require('../src/config');
  const homes = fakeHomes();
  const cfg = loadConfig({ argv: ['--claude-home', homes.claudeHome, '--codex-home', homes.codexHome], env: homes.env });
  const { ProcessTable } = require('../src/procs');
  const procs = new ProcessTable({ runner: async () => [{ pid: process.pid, ppid: 0, name: 'node', start: Date.now() - 120000, cmd: 'claude' }] });
  const store = new Store(cfg, { procs });
  await store.prime();
  const key = `claude:${homes.sessionId}`;
  assert.equal(store.gitOf(key).root, homes.repo);
  assert.equal(store.gitOf('claude:nope'), null);
  assert.equal(store.meta().report, null);
  store.reportStatus = () => [{ url: 'x', ok: true }];
  assert.deepEqual(store.meta().report, [{ url: 'x', ok: true }]);
  store.stop();
});

function scriptedHub(answer) {
  const seen = [];
  const server = http.createServer((req, res) => {
    let data = '';
    req.on('data', (c) => (data += c));
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url, body: data });
      const [code, headers, body] = answer(req, seen);
      res.writeHead(code, { 'Content-Type': 'application/json', ...headers });
      res.end(body || '{}');
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${server.address().port}`, seen, server })));
}

test('a redirect is a failed send: nothing goes to the other host', async () => {
  const elsewhere = await scriptedHub(() => [200, {}, '{"ok":true,"deviceId":"dev1"}']);
  const hub = await scriptedHub(() => [307, { Location: elsewhere.url + '/api/ingest' }]);
  const { store } = fixture(hub.url);
  const r = new Reporter(store, cfgFor(hub.url), FAST);
  r.start();
  try {
    await wait(400);
    assert.equal(elsewhere.seen.length, 0);
    assert.equal(r.status()[0].ok, false);
  } finally {
    r.stop();
    hub.server.close();
    elsewhere.server.close();
  }
});

test('after a 401 the reporter only probes the device, never re-posts sessions', async () => {
  let revoked = false;
  const hub = await scriptedHub((req) => (revoked ? [401, {}] : [200, {}, '{"ok":true,"deviceId":"dev1"}']));
  const { store } = fixture(hub.url);
  const r = new Reporter(store, cfgFor(hub.url), FAST);
  r.start();
  try {
    await until(() => hub.seen.some((x) => x.method === 'POST'));
    revoked = true;
    const at = hub.seen.length;
    await wait(700);
    const after = hub.seen.slice(at + 1); // the request in flight when revoked may be a POST
    assert.ok(after.length >= 1);
    assert.ok(after.every((x) => x.method === 'GET'), after.map((x) => x.method).join(','));
    assert.equal(r.status()[0].lastError, 'unauthorized');
  } finally {
    r.stop();
    hub.server.close();
  }
});
