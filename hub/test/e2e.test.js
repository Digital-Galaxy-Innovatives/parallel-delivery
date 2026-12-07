'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DeviceRegistry } = require('../src/devices');
const { HubState } = require('../src/state');
const { hashPassword, ViewerSessions } = require('../src/auth');
const { createHubServer } = require('../src/server');
const M = path.join(__dirname, '..', '..', 'monitor');
const { Store } = require(path.join(M, 'src', 'store'));
const { Reporter } = require(path.join(M, 'src', 'report'));
const { loadConfig } = require(path.join(M, 'src', 'config'));
const { ProcessTable } = require(path.join(M, 'src', 'procs'));
const { fakeHomes } = require(path.join(M, 'test', 'helpers'));

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 4000) {
  const t = Date.now();
  while (!(await fn())) {
    if (Date.now() - t > ms) throw new Error('timed out');
    await wait(25);
  }
}

async function startHub(registry, port = 0) {
  const state = new HubState({ historyMs: 3600000 });
  const server = createHubServer({ cfg: { passwordHash: hashPassword('pw') }, registry, state, viewers: new ViewerSessions() });
  await new Promise((r) => server.listen(port, '127.0.0.1', r));
  return { state, server, port: server.address().port, close: () => new Promise((r) => { server.closeAll(); server.close(r); }) };
}

async function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-e2e-'));
  const registry = new DeviceRegistry(path.join(dir, 'hub-devices.json'));
  const token = registry.add('Asha', 'laptop');
  const hub = await startHub(registry);
  const url = `http://127.0.0.1:${hub.port}`;
  const homes = fakeHomes();
  fs.writeFileSync(path.join(homes.repo, '.git', 'config'), '[remote "origin"]\n\turl = git@github.com:org/app.git\n');
  fs.writeFileSync(path.join(homes.repo, 'delivery.yml'), `team_hub: ${url}\n`);
  const cfg = loadConfig({ argv: ['--claude-home', homes.claudeHome, '--codex-home', homes.codexHome], env: {} });
  cfg.report = { hubs: [{ url, token, projects: ['github.com/org/app'] }] };
  const procs = new ProcessTable({ runner: async () => [{ pid: process.pid, ppid: 0, name: 'node', start: Date.now() - 120000, cmd: 'claude' }] });
  const store = new Store(cfg, { procs });
  await store.prime();
  const reporter = new Reporter(store, cfg, { batchMs: 20, fullMs: 200, timeoutMs: 500, minBackoffMs: 50, maxBackoffMs: 200 });
  store.reportStatus = () => reporter.status();
  reporter.start();
  return { hub, registry, store, reporter, cfg, homes };
}

test('monitor to hub: shared sessions appear, nothing else', async () => {
  const t = await setup();
  try {
    await until(() => t.hub.state.list().length === t.store.list().length && t.store.list().length > 0);
    const rows = t.hub.state.list();
    assert.ok(rows.every((r) => r.project === 'github.com/org/app' && r.developer === 'Asha' && r.device === 'laptop'));
    const json = JSON.stringify(rows);
    assert.ok(!json.includes(t.homes.repo) && !json.includes(t.homes.repo.replace(/\\/g, '/')), 'no local path');
    assert.ok(!json.includes(t.homes.sessionId), 'no raw session id');
    t.cfg.report.hubs[0].projects = [];
    await until(() => t.hub.state.list().length === 0);
  } finally {
    t.reporter.stop();
    t.store.stop();
    await t.hub.close();
  }
});

test('hub restart is restored by the next full snapshot', async () => {
  const t = await setup();
  let hub2;
  try {
    await until(() => t.hub.state.list().length > 0);
    const n = t.hub.state.list().length;
    await t.hub.close();
    await until(() => t.reporter.status()[0].ok === false);
    hub2 = await startHub(t.registry, t.hub.port);
    await until(() => hub2.state.list().length === n);
    await until(() => t.reporter.status()[0].ok === true);
  } finally {
    t.reporter.stop();
    t.store.stop();
    if (hub2) await hub2.close();
  }
});
