'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { DeviceRegistry } = require('../src/devices');
const { HubState } = require('../src/state');
const { hashPassword, ViewerSessions } = require('../src/auth');
const { createHubServer, reloadRegistry } = require('../src/server');
const { loadState, writeStateAtomic, StateSaver } = require('../src/persist');

const validBody = (extra = {}) => ({
  ready: 4,
  inProgress: 2,
  inReview: 1,
  overlapping: 0,
  needsDecision: 1,
  needsAttention: 0,
  done: 12,
  workingBranchGreen: true,
  lastMergeAt: 1700000000000,
  lastDeployAt: null,
  ...extra,
});

async function boot() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-prog-'));
  const registry = new DeviceRegistry(path.join(dir, 'hub-devices.json'));
  const devToken = registry.add('Asha', 'laptop');
  const progToken = registry.addProgress('github.com/example/shop');
  const state = new HubState({ historyMs: 3600000 });
  const cfg = { passwordHash: hashPassword('pw-123'), host: '127.0.0.1', port: 0, tls: null, behindProxy: false };
  const server = createHubServer({ cfg, registry, state, viewers: new ViewerSessions() });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    dir,
    base,
    devToken,
    progToken,
    registry,
    state,
    server,
    close: () => {
      server.closeAll();
      server.close();
    },
  };
}

const postProgress = (base, token, body) =>
  fetch(`${base}/api/progress`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });

async function loginCookie(base, password = 'pw-123') {
  const res = await fetch(`${base}/login`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: `password=${encodeURIComponent(password)}`,
  });
  return res.headers.get('set-cookie').split(';')[0];
}

test('progress_needs_a_token', async () => {
  const h = await boot();
  try {
    assert.equal((await postProgress(h.base, null, validBody())).status, 401);
    assert.equal((await postProgress(h.base, 'unknown-token', validBody())).status, 401);
    assert.equal(h.state.progress().length, 0);
  } finally {
    h.close();
  }
});

test('device_token_cannot_post_progress', async () => {
  const h = await boot();
  try {
    assert.equal((await postProgress(h.base, h.devToken, validBody())).status, 403);
    assert.equal(h.state.progress().length, 0);
  } finally {
    h.close();
  }
});

test('progress_token_cannot_ingest', async () => {
  const h = await boot();
  try {
    const ingestRes = await fetch(`${h.base}/api/ingest`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${h.progToken}` },
      body: JSON.stringify({ full: true, sessions: [{ key: 'k1', status: 'running' }], removed: [] }),
    });
    assert.equal(ingestRes.status, 403);
    const devRes = await fetch(`${h.base}/api/device`, {
      headers: { Authorization: `Bearer ${h.progToken}` },
    });
    assert.equal(devRes.status, 403);
    assert.equal(h.state.list().length, 0);
  } finally {
    h.close();
  }
});

test('exact_fields_accepted', async () => {
  const h = await boot();
  try {
    const ev = [];
    h.state.on('progress', (p) => ev.push(p));

    const r = await postProgress(h.base, h.progToken, validBody());
    assert.equal(r.status, 200);
    assert.equal(h.state.progress().length, 1);
    const stored = h.state.progress()[0];
    assert.equal(stored.project, 'github.com/example/shop');
    assert.equal(stored.ready, 4);
    assert.equal(stored.inProgress, 2);
    assert.equal(stored.inReview, 1);
    assert.equal(stored.overlapping, 0);
    assert.equal(stored.needsDecision, 1);
    assert.equal(stored.needsAttention, 0);
    assert.equal(stored.done, 12);
    assert.equal(stored.workingBranchGreen, true);
    assert.equal(stored.lastMergeAt, 1700000000000);
    assert.equal(stored.lastDeployAt, null);
    assert.equal(typeof stored.receivedAt, 'number');
    assert.equal(ev.length, 1);
    assert.equal(ev[0].project, 'github.com/example/shop');

    // Boundary values: 0, 1000000, workingBranchGreen false/null, lastMergeAt null/0
    const r2 = await postProgress(
      h.base,
      h.progToken,
      validBody({ ready: 0, done: 1000000, workingBranchGreen: false, lastMergeAt: null, lastDeployAt: 0 }),
    );
    assert.equal(r2.status, 200);
    assert.equal(h.state.progress()[0].done, 1000000);
    assert.equal(h.state.progress()[0].workingBranchGreen, false);
    assert.equal(h.state.progress()[0].lastDeployAt, 0);
    assert.equal(ev.length, 2);

    const r3 = await postProgress(h.base, h.progToken, validBody({ workingBranchGreen: null }));
    assert.equal(r3.status, 200);
    assert.equal(h.state.progress()[0].workingBranchGreen, null);

    // Signed-in viewer sees progress in /api/sessions
    const cookie = await loginCookie(h.base);
    const snap = await (await fetch(`${h.base}/api/sessions`, { headers: { Cookie: cookie } })).json();
    assert.equal(snap.progress.length, 1);
    assert.equal(snap.progress[0].project, 'github.com/example/shop');
  } finally {
    h.close();
  }
});

test('extra_missing_or_mistyped_field_refused', async () => {
  const h = await boot();
  try {
    const badBodies = [
      '{not json',
      '[]',
      'null',
      validBody({ extra: 1 }),
      validBody({ title: 'secret story title' }),
      validBody({ project: 'github.com/other/repo' }),
      (() => { const b = validBody(); delete b.ready; return b; })(),
      (() => { const b = validBody(); delete b.lastDeployAt; return b; })(),
      validBody({ ready: -1 }),
      validBody({ ready: 1.5 }),
      validBody({ done: 1000001 }),
      validBody({ inProgress: '2' }),
      validBody({ needsDecision: null }),
      validBody({ workingBranchGreen: 'yes' }),
      validBody({ workingBranchGreen: 1 }),
      validBody({ lastMergeAt: '2026-01-01' }),
      validBody({ lastDeployAt: -5 }),
      validBody({ lastDeployAt: 1.25 }),
      validBody({ lastDeployAt: true }),
    ];
    for (const b of badBodies) {
      const r = await postProgress(h.base, h.progToken, b);
      assert.equal(r.status, 400, `expected 400 for ${JSON.stringify(b)}`);
      assert.equal(h.state.progress().length, 0);
    }

    // Body exactly 4096 bytes -> 200; 4097 bytes -> 413
    const baseJson = JSON.stringify(validBody());
    const atLimit = baseJson + ' '.repeat(4096 - Buffer.byteLength(baseJson, 'utf8'));
    assert.equal(Buffer.byteLength(atLimit, 'utf8'), 4096);
    const r4096 = await postProgress(h.base, h.progToken, atLimit);
    assert.equal(r4096.status, 200);
    assert.equal(h.state.progress().length, 1);

    const overJson = JSON.stringify(validBody({ done: 99 }));
    const overLimit = overJson + ' '.repeat(4097 - Buffer.byteLength(overJson, 'utf8'));
    assert.equal(Buffer.byteLength(overLimit, 'utf8'), 4097);
    const r413 = await postProgress(h.base, h.progToken, overLimit).catch(() => ({ status: 413 }));
    assert.equal(r413.status, 413);
    assert.equal(h.state.progress()[0].done, 12);
  } finally {
    h.close();
  }
});

test('project_comes_from_the_token', async () => {
  const h = await boot();
  try {
    const otherToken = h.registry.addProgress('github.com/example/api');
    const r1 = await postProgress(h.base, h.progToken, validBody({ done: 1 }));
    const r2 = await postProgress(h.base, otherToken, validBody({ done: 9 }));
    assert.equal(r1.status, 200);
    assert.equal(r2.status, 200);

    // Passing project inside the body is rejected as an extra field.
    const spoof = await postProgress(h.base, h.progToken, validBody({ project: 'github.com/example/api' }));
    assert.equal(spoof.status, 400);

    const byProject = new Map(h.state.progress().map((p) => [p.project, p]));
    assert.equal(byProject.get('github.com/example/shop').done, 1);
    assert.equal(byProject.get('github.com/example/api').done, 9);
  } finally {
    h.close();
  }
});

test('progress_is_restored', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-prog-restore-'));
  const file = path.join(dir, 'hub-state.json');
  const st1 = new HubState({ historyMs: 3600000 });
  st1.setProgress('github.com/example/shop', validBody({ done: 7 }));
  writeStateAtomic(file, st1.snapshot());

  const loaded = loadState(file, { warn: () => {} });
  const st2 = new HubState({ historyMs: 3600000 });
  st2.restore(loaded, { allowedDeviceIds: new Set() });

  const list = st2.progress();
  assert.equal(list.length, 1);
  assert.equal(list[0].project, 'github.com/example/shop');
  assert.equal(list[0].done, 7);
  assert.equal(typeof list[0].receivedAt, 'number');
});

test('signed_out_viewer_sees_no_progress', async () => {
  const h = await boot();
  try {
    assert.equal((await postProgress(h.base, h.progToken, validBody())).status, 200);
    assert.equal((await fetch(`${h.base}/api/sessions`)).status, 401);
    assert.equal((await fetch(`${h.base}/api/events`)).status, 401);
  } finally {
    h.close();
  }
});

test('CLI: add-progress, list-devices and revoke-device manage progress tokens', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-prog-cli-'));
  const cfg = path.join(dir, 'hub.config.json');
  fs.writeFileSync(cfg, '{}');
  const cli = path.join(__dirname, '..', 'src', 'index.js');

  const out = execFileSync(process.execPath, [cli, 'add-progress', 'github.com/example/shop', '--config', cfg], { encoding: 'utf8' });
  const token = /token:\s*(\S+)/.exec(out)[1];
  const devicesFile = path.join(dir, 'hub-devices.json');
  assert.ok(!fs.readFileSync(devicesFile, 'utf8').includes(token));
  assert.deepEqual(new DeviceRegistry(devicesFile).verify(token).kind, 'progress');
  assert.equal(new DeviceRegistry(devicesFile).verify(token).project, 'github.com/example/shop');

  const listOut = execFileSync(process.execPath, [cli, 'list-devices', '--config', cfg], { encoding: 'utf8' });
  assert.match(listOut, /github\.com\/example\/shop\s+progress/);

  execFileSync(process.execPath, [cli, 'revoke-device', 'github.com/example/shop', '--config', cfg]);
  assert.equal(new DeviceRegistry(devicesFile).verify(token), null);
});

test('progress tokens are stored in lower case, reject other-case duplicates, and revoke case-insensitively', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-prog-case-'));
  const devicesFile = path.join(dir, 'hub-devices.json');
  const r = new DeviceRegistry(devicesFile);
  const t = r.addProgress('  GitHub.com/Example/Shop  ');
  assert.equal(r.verify(t).project, 'github.com/example/shop');
  assert.equal(r.list()[0].project, 'github.com/example/shop');
  assert.equal(new DeviceRegistry(devicesFile).verify(t).project, 'github.com/example/shop');
  assert.throws(() => r.addProgress('github.com/example/shop'), /exists/);
  assert.throws(() => r.addProgress('GITHUB.COM/EXAMPLE/SHOP'), /exists/);

  // Device names keep matching exactly, as today.
  const devTok = r.add('Asha', 'Laptop-Home');
  assert.equal(r.revoke('laptop-home'), false);
  assert.equal(r.verify(devTok).device, 'Laptop-Home');

  // Revoke finds a progress token whatever capitals are typed.
  assert.equal(r.revoke('GitHub.COM/example/SHOP'), true);
  assert.equal(r.verify(t), null);
  assert.equal(r.revoke('github.com/example/shop'), false);
});

test('CLI: add-progress prints lower-case project name and revoke-device matches any case', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-prog-case-cli-'));
  const cfg = path.join(dir, 'hub.config.json');
  fs.writeFileSync(cfg, '{}');
  const cli = path.join(__dirname, '..', 'src', 'index.js');
  const devicesFile = path.join(dir, 'hub-devices.json');

  const out = execFileSync(process.execPath, [cli, 'add-progress', 'GitHub.com/Example/Shop', '--config', cfg], { encoding: 'utf8' });
  assert.match(out, /Progress token for github\.com\/example\/shop added/);
  const token = /token:\s*(\S+)/.exec(out)[1];
  assert.equal(new DeviceRegistry(devicesFile).verify(token).project, 'github.com/example/shop');

  execFileSync(process.execPath, [cli, 'revoke-device', 'GITHUB.COM/Example/Shop', '--config', cfg]);
  assert.equal(new DeviceRegistry(devicesFile).verify(token), null);
});

test('event stream snapshot includes progress and emits progress events', async () => {
  const h = await boot();
  const ac = new AbortController();
  try {
    assert.equal((await postProgress(h.base, h.progToken, validBody({ done: 3 }))).status, 200);
    const cookie = await loginCookie(h.base);
    const res = await fetch(`${h.base}/api/events`, { headers: { Cookie: cookie }, signal: ac.signal });
    assert.equal(res.status, 200);
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    const readUntil = async (needle) => {
      while (!buf.includes(needle)) {
        const { value, done } = await reader.read();
        if (done) throw new Error(`stream ended before ${needle}`);
        buf += decoder.decode(value, { stream: true });
      }
    };
    await readUntil('event: snapshot');
    await readUntil('"done":3');
    assert.equal((await postProgress(h.base, h.progToken, validBody({ done: 4 }))).status, 200);
    await readUntil('event: progress');
    await readUntil('"done":4');
  } finally {
    ac.abort();
    h.close();
  }
});

test('reloadRegistry drops revoked project progress, emits progress-remove on event stream, updates state file, and keeps valid projects', async () => {
  const h = await boot();
  const ac = new AbortController();
  const devicesFile = path.join(h.dir, 'hub-devices.json');
  const stateFile = path.join(h.dir, 'hub-state.json');
  const saver = new StateSaver({ file: stateFile, state: h.state, intervalMs: 0 });
  saver.start();
  try {
    const keepToken = h.registry.addProgress('github.com/example/keep');
    assert.equal((await postProgress(h.base, h.progToken, validBody({ done: 2 }))).status, 200);
    assert.equal((await postProgress(h.base, keepToken, validBody({ done: 5 }))).status, 200);
    assert.equal(h.state.progress().length, 2);

    const cookie = await loginCookie(h.base);
    const res = await fetch(`${h.base}/api/events`, { headers: { Cookie: cookie }, signal: ac.signal });
    assert.equal(res.status, 200);
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    const readUntil = async (needle) => {
      while (!buf.includes(needle)) {
        const { value, done } = await reader.read();
        if (done) throw new Error(`stream ended before ${needle}`);
        buf += decoder.decode(value, { stream: true });
      }
    };
    await readUntil('event: snapshot');
    await readUntil('"project":"github.com/example/shop"');
    await readUntil('"project":"github.com/example/keep"');

    // Revoke only shop on disk, then call reloadRegistry directly (no 5s wait).
    new DeviceRegistry(devicesFile).revoke('github.com/example/shop');
    const errors = [];
    assert.equal(reloadRegistry({ registry: h.registry, state: h.state, devicesFile, saver, onError: (e) => errors.push(e) }), true);
    assert.deepEqual(errors, []);

    await readUntil('event: progress-remove');
    await readUntil('{"project":"github.com/example/shop"}');

    // shop is gone, keep remains, and saved state file no longer holds shop.
    assert.deepEqual(h.state.progress().map((p) => p.project), ['github.com/example/keep']);
    const saved = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    assert.deepEqual(saved.progress.map((p) => p.project), ['github.com/example/keep']);
  } finally {
    saver.stop();
    ac.abort();
    h.close();
  }
});

test('reloadRegistry drops nothing when the registry file cannot be read', () => {
  const hDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-prog-unreadable-'));
  const devicesFile = path.join(hDir, 'hub-devices.json');
  const registry = new DeviceRegistry(devicesFile);
  registry.addProgress('github.com/example/shop');
  const state = new HubState({ historyMs: 3600000 });
  state.setProgress('github.com/example/shop', validBody({ done: 3 }));
  const removed = [];
  state.on('progress-remove', (e) => removed.push(e));

  fs.writeFileSync(devicesFile, '{not valid json');
  const errors = [];
  assert.equal(reloadRegistry({ registry, state, devicesFile, onError: (e) => errors.push(e) }), false);
  assert.equal(errors.length, 1);
  assert.deepEqual(state.progress().map((p) => p.project), ['github.com/example/shop']);
  assert.deepEqual(removed, []);
});

test('reloadRegistry drops nothing when the registry file has valid JSON of the wrong shape', () => {
  for (const bad of ['{"devices":[null]}', '{"devices":{}}']) {
    const hDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-prog-badshape-'));
    const devicesFile = path.join(hDir, 'hub-devices.json');
    const registry = new DeviceRegistry(devicesFile);
    const tok = registry.addProgress('github.com/example/shop');
    const state = new HubState({ historyMs: 3600000 });
    state.setProgress('github.com/example/shop', validBody({ done: 3 }));
    const removed = [];
    state.on('progress-remove', (e) => removed.push(e));

    fs.writeFileSync(devicesFile, bad);
    const errors = [];
    assert.equal(reloadRegistry({ registry, state, devicesFile, onError: (e) => errors.push(e) }), false);
    assert.equal(errors.length, 1);
    assert.equal(registry.verify(tok).project, 'github.com/example/shop');
    assert.deepEqual(state.progress().map((p) => p.project), ['github.com/example/shop']);
    assert.deepEqual(removed, []);
  }
});

test('revoked project progress is not restored after restart and is removed from the state file', async () => {
  const { serve } = require('../src/server');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-prog-restart-'));
  const devicesFile = path.join(dir, 'hub-devices.json');
  const stateFile = path.join(dir, 'hub-state.json');
  const registry = new DeviceRegistry(devicesFile);
  const shopToken = registry.addProgress('github.com/example/shop');
  registry.addProgress('github.com/example/keep');
  const state1 = new HubState({ historyMs: 3600000 });
  state1.setProgress('github.com/example/shop', validBody({ done: 4 }));
  state1.setProgress('github.com/example/keep', validBody({ done: 8 }));
  writeStateAtomic(stateFile, state1.snapshot());

  // Revoke shop before restarting.
  assert.equal(registry.revoke('github.com/example/shop'), true);
  assert.equal(registry.verify(shopToken), null);

  const cfg = {
    host: '127.0.0.1',
    port: 0,
    passwordHash: hashPassword('pw-123'),
    tls: null,
    behindProxy: false,
    historyHours: 24,
    historyMs: 24 * 3600000,
    devicesFile,
    stateFile,
  };
  const s = serve(cfg);
  await new Promise((r) => (s.listening ? r() : s.once('listening', r)));
  try {
    const cookie = await loginCookie(`http://127.0.0.1:${s.address().port}`);
    const snap = await (await fetch(`http://127.0.0.1:${s.address().port}/api/sessions`, { headers: { Cookie: cookie } })).json();
    assert.deepEqual(snap.progress.map((p) => p.project), ['github.com/example/keep']);
    const saved = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    assert.deepEqual(saved.progress.map((p) => p.project), ['github.com/example/keep']);
  } finally {
    await s.shutdown();
  }
});
