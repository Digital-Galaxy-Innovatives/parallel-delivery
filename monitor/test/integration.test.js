'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const { Store } = require('../src/store');
const { createServer } = require('../src/server');
const { ProcessTable } = require('../src/procs');
const { loadConfig } = require('../src/config');
const { fakeHomes, snapshotTree, claudeEnd } = require('./helpers');

function get(port, path, headers = {}, method = 'GET') {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path, method, headers }, (res) => {
      let body = '';
      res.on('data', (c) => (body += c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

async function boot(homes) {
  const cfg = loadConfig({ argv: ['--claude-home', homes.claudeHome, '--codex-home', homes.codexHome, '--port', '0'], env: {} });
  const procs = new ProcessTable({ runner: async () => [{ pid: process.pid, ppid: 0, name: 'node', start: Date.now() - 120000, cmd: 'claude --resume' }] });
  const store = new Store(cfg, { procs });
  await store.prime();
  const server = createServer(store, cfg);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { cfg, store, server, port: server.address().port, close: () => new Promise((r) => { server.closeAll(); store.stop(); server.close(r); }) };
}

test('end to end: discovers both agents, serves read-only API, never modifies agent files', async () => {
  const homes = fakeHomes();
  const before = snapshotTree(homes.root);
  const app = await boot(homes);
  try {
    const list = JSON.parse((await get(app.port, '/api/sessions')).body);
    assert.equal(list.sessions.length, 2);
    const c = list.sessions.find((s) => s.agent === 'claude');
    const x = list.sessions.find((s) => s.agent === 'codex');

    assert.equal(c.name, 'Fixture session');
    assert.equal(c.pid, process.pid);
    assert.equal(c.alive, true);
    assert.equal(c.status, 'running');
    assert.equal(c.branch, 'feature/demo', 'branch read from .git/HEAD');
    assert.equal(c.plan.total, 2);
    assert.equal(c.tests.length, 2);
    assert.equal(x.headless, true);
    assert.equal(x.status, 'completed');
    assert.equal(x.task, 'Implement the parser and test it');

    const detail = JSON.parse((await get(app.port, '/api/sessions/' + encodeURIComponent(c.key))).body);
    assert.ok(detail.timeline.length > 3);
    assert.equal(detail.source, homes.claudeFile);
    assert.equal((await get(app.port, '/api/sessions/nope')).status, 404);

    // static UI + security headers
    const idx = await get(app.port, '/');
    assert.equal(idx.status, 200);
    assert.match(idx.headers['content-security-policy'], /default-src 'none'/);
    assert.equal((await get(app.port, '/../package.json')).status, 404);
    assert.equal((await get(app.port, '/%2e%2e/package.json')).status, 404);

    // read-only API surface and DNS-rebinding guard
    for (const m of ['POST', 'PUT', 'DELETE', 'PATCH']) assert.equal((await get(app.port, '/api/sessions', {}, m)).status, 405, m);
    assert.equal((await get(app.port, '/api/sessions', { Host: 'evil.example.com' })).status, 403);

    // the monitor must not have touched a single byte or timestamp it reads
    assert.deepEqual(snapshotTree(homes.root), before);
  } finally {
    await app.close();
  }
});

test('live updates: appended transcript lines produce an SSE upsert with the new status', async () => {
  const homes = fakeHomes();
  const app = await boot(homes);
  const events = [];
  const req = http.get({ host: '127.0.0.1', port: app.port, path: '/api/events' });
  let buf = '';
  req.on('response', (res) => {
    res.setEncoding('utf8');
    res.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const block = buf.slice(0, i);
        buf = buf.slice(i + 2);
        const ev = /^event: (.+)$/m.exec(block);
        const data = /^data: (.+)$/m.exec(block);
        if (ev && data) events.push([ev[1], JSON.parse(data[1])]);
      }
    });
  });
  try {
    const waitFor = async (pred, ms = 5000) => {
      const t0 = Date.now();
      while (Date.now() - t0 < ms) {
        const hit = events.find(pred);
        if (hit) return hit;
        await new Promise((r) => setTimeout(r, 50));
      }
      throw new Error('timed out; got ' + events.map((e) => e[0]).join(','));
    };
    const snap = await waitFor((e) => e[0] === 'snapshot');
    assert.equal(snap[1].sessions.length, 2);

    // The agent finishes its turn: append what the agent would write, then tick the monitor.
    fs.appendFileSync(homes.claudeFile, JSON.stringify(claudeEnd(homes.fixture)) + '\n');
    fs.writeFileSync(require('node:path').join(homes.claudeHome, 'sessions', `${process.pid}.json`), JSON.stringify({ pid: process.pid, sessionId: homes.sessionId, cwd: homes.repo, kind: 'interactive', entrypoint: 'cli', name: 'Fixture session', status: 'idle', updatedAt: Date.now() }));
    app.store.discover();
    app.store.tick({ force: true });
    const up = await waitFor((e) => e[0] === 'session' && e[1].agent === 'claude' && e[1].status === 'idle');
    assert.match(up[1].finalMessage, /All done/);

    // A session vanishing from disk is removed from the dashboard.
    fs.rmSync(homes.codexFile);
    app.store.discover();
    await waitFor((e) => e[0] === 'remove' && e[1].key.startsWith('codex:'));
  } finally {
    req.destroy();
    await app.close();
  }
});

test('config: refuses to treat a non-loopback bind as normal and parses kebab-case flags', () => {
  const cfg = loadConfig({ argv: ['--claude-home', 'X', '--history-hours=3', '--no-codex', '--once'], env: { AMD_PORT: '5555' } });
  assert.equal(cfg.historyHours, 3);
  assert.equal(cfg.enableCodex, false);
  assert.equal(cfg.once, true);
  assert.equal(cfg.port, 5555);
  assert.equal(cfg.host, '127.0.0.1');
  assert.equal(cfg.allowRemote, false);
});

test('robustness: a garbage transcript and a vanished file do not crash the store', async () => {
  const homes = fakeHomes();
  fs.writeFileSync(homes.claudeFile, 'garbage\n{"type":\n\u0000\u0000\n');
  const app = await boot(homes);
  try {
    assert.equal(app.store.list().length, 2);
    fs.rmSync(homes.claudeFile);
    app.store.tick({ force: true });
    assert.equal(app.store.meta().stats.errors.length, 0);
  } finally {
    await app.close();
  }
});

test('read-only by construction: the source calls no filesystem write API and spawns only the process listers', () => {
  const path = require('node:path');
  const dir = path.join(__dirname, '..', 'src');
  const files = [];
  (function walk(d) {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) (e.isDirectory() ? walk(path.join(d, e.name)) : files.push(path.join(d, e.name)));
  })(dir);
  const banned = /\bfs\.(?:write\w*|append\w*|unlink\w*|rm\w*|rename\w*|mkdir\w*|chmod\w*|chown\w*|utimes\w*|copyFile\w*|truncate\w*|symlink\w*|createWriteStream|ftruncate|futimes|link\w*|cp\w*)\b/;
  for (const f of files) {
    const src = fs.readFileSync(f, 'utf8');
    assert.equal(banned.test(src), false, `${path.basename(f)} uses a write API`);
    for (const m of src.matchAll(/openSync\([^)]*\)/g)) assert.match(m[0], /'r'/, `${path.basename(f)}: ${m[0]} must open read-only`);
  }
  const spawns = files.flatMap((f) => [...fs.readFileSync(f, 'utf8').matchAll(/(?:execFile(?:Sync)?|spawn)\(\s*'([^']+)'/g)].map((m) => m[1]));
  assert.deepEqual([...new Set(spawns)].sort(), ['powershell.exe', 'ps']);
});

test('serves_shared_files', async () => {
  const homes = fakeHomes();
  const app = await boot(homes);
  try {
    const js = await get(app.port, '/shared/view.js');
    assert.equal(js.status, 200);
    assert.ok(js.headers['content-type'].startsWith('text/javascript'));
    assert.equal((await get(app.port, '/shared/tokens.css')).status, 200);
    assert.equal((await get(app.port, '/shared/../../src/index.js')).status, 404);
  } finally {
    await app.close();
  }
});
