'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { HubState } = require('../src/state');
const { DeviceRegistry } = require('../src/devices');
const { hashPassword } = require('../src/auth');
const { loadState, writeStateAtomic, StateSaver } = require('../src/persist');
const { serve } = require('../src/server');

const tmpdir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'hub-persist-'));
const devA = { id: 'devA', developer: 'Asha', device: 'laptop' };
const devB = { id: 'devB', developer: 'Bo', device: 'desktop' };
const sess = (key, extra = {}) => ({ key, status: 'running', project: 'github.com/example/shop', ...extra });
const ingestBody = (sessions) => ({ full: true, truncated: false, sessions, removed: [], sentAt: 0 });
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function clock(t = 1000000) {
  const c = () => t;
  c.add = (ms) => (t += ms);
  return c;
}

test('state_survives_restart', () => {
  const dir = tmpdir();
  const file = path.join(dir, 'hub-state.json');
  const now = clock();
  const st1 = new HubState({ now, historyMs: 3600000 });
  st1.ingest(devA, ingestBody([sess('s1', { name: 'Fix header' })]));
  writeStateAtomic(file, st1.snapshot());

  const loaded = loadState(file, { warn: () => {} });
  assert.equal(loaded.version, 1);
  const st2 = new HubState({ now, historyMs: 3600000 });
  st2.restore(loaded, { allowedDeviceIds: new Set(['devA']) });

  const rows = st2.list();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].key, 'devA:s1');
  assert.equal(rows[0].developer, 'Asha');
  assert.equal(rows[0].device, 'laptop');
  assert.equal(rows[0].name, 'Fix header');
});

test('restored_device_is_offline_until_heard', () => {
  const now = clock();
  const st1 = new HubState({ now, historyMs: 3600000, offlineMs: 180000 });
  st1.ingest(devA, ingestBody([sess('s1')]));

  const st2 = new HubState({ now, historyMs: 3600000, offlineMs: 180000 });
  st2.restore(st1.snapshot(), { allowedDeviceIds: new Set(['devA']) });

  assert.equal(st2.devices()[0].online, false);
  assert.equal(st2.list()[0].deviceOnline, false);

  // Even though lastSeenAt is brand new, sweep must not mark it online.
  now.add(1000);
  st2.sweep();
  assert.equal(st2.devices()[0].online, false);
  assert.equal(st2.list()[0].deviceOnline, false);

  // Once the device is heard from again, it comes back online.
  const events = [];
  st2.on('device', (d) => events.push(d));
  st2.ingest(devA, ingestBody([sess('s1')]));
  assert.equal(st2.devices()[0].online, true);
  assert.equal(st2.list()[0].deviceOnline, true);
  assert.equal(events.some((e) => e.id === 'devA' && e.online === true), true);

  // Silent longer than historyMs still drops a restored device.
  now.add(3600001);
  st2.sweep();
  assert.equal(st2.devices().length, 0);
  assert.equal(st2.list().length, 0);
});

test('missing_file_starts_empty', () => {
  const dir = tmpdir();
  const file = path.join(dir, 'hub-state.json');
  const warnings = [];
  const loaded = loadState(file, { warn: (m) => warnings.push(m) });
  assert.equal(loaded, null);
  assert.deepEqual(warnings, []);
});

test('corrupt_file_starts_empty_and_is_kept', () => {
  const dir = tmpdir();
  const file = path.join(dir, 'hub-state.json');
  const bad = `${file}.bad`;

  // Corrupt JSON
  fs.writeFileSync(file, '{not valid json');
  const warnings = [];
  assert.equal(loadState(file, { warn: (m) => warnings.push(m) }), null);
  assert.equal(warnings.length, 1);
  assert.equal(fs.existsSync(file), false);
  assert.equal(fs.readFileSync(bad, 'utf8'), '{not valid json');

  // Wrong version
  const wrongVer = JSON.stringify({ version: 99, devices: [], progress: [] });
  fs.writeFileSync(file, wrongVer);
  const warnings2 = [];
  assert.equal(loadState(file, { warn: (m) => warnings2.push(m) }), null);
  assert.equal(warnings2.length, 1);
  assert.equal(fs.existsSync(file), false);
  assert.equal(fs.readFileSync(bad, 'utf8'), wrongVer);
});

test('write_is_atomic_and_throttled', async () => {
  const dir = tmpdir();
  const file = path.join(dir, 'hub-state.json');
  const now = clock();
  const st = new HubState({ now, historyMs: 3600000 });
  const writes = [];
  const saver = new StateSaver({
    file,
    state: st,
    intervalMs: 80,
    write: (f, data) => {
      writes.push({ f, count: data.devices[0].sessions.length });
      writeStateAtomic(f, data);
    },
  });
  saver.start();
  try {
    st.ingest(devA, ingestBody([sess('s1')]));
    st.ingest(devA, ingestBody([sess('s1'), sess('s2')]));
    st.ingest(devA, ingestBody([sess('s1'), sess('s2'), sess('s3')]));
    assert.equal(writes.length, 1);

    // No temp files left beside the state file after atomic rename.
    const files = fs.readdirSync(dir);
    assert.deepEqual(files, ['hub-state.json']);
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    }

    // Trailing write flushes the latest state after the throttle window.
    await wait(140);
    assert.equal(writes.length, 2);
    assert.equal(writes[1].count, 3);
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).devices[0].sessions.length, 3);

    // Clean stop writes once more.
    saver.stop();
    assert.equal(writes.length, 3);
  } finally {
    saver.stop();
  }
});

test('revoked_device_not_restored', () => {
  const now = clock();
  const st1 = new HubState({ now, historyMs: 3600000 });
  st1.ingest(devA, ingestBody([sess('a1')]));
  st1.ingest(devB, ingestBody([sess('b1')]));

  const st2 = new HubState({ now, historyMs: 3600000 });
  st2.restore(st1.snapshot(), { allowedDeviceIds: new Set(['devA']) });
  assert.deepEqual(st2.devices().map((d) => d.id), ['devA']);
  assert.deepEqual(st2.list().map((r) => r.key), ['devA:a1']);

  // Device silent longer than historyMs is also not restored.
  now.add(3600001);
  const st3 = new HubState({ now, historyMs: 3600000 });
  st3.restore(st1.snapshot(), { allowedDeviceIds: new Set(['devA', 'devB']) });
  assert.equal(st3.devices().length, 0);
  assert.equal(st3.list().length, 0);
});

test('no_token_or_hash_in_state_file', () => {
  const dir = tmpdir();
  const devicesFile = path.join(dir, 'hub-devices.json');
  const stateFile = path.join(dir, 'hub-state.json');
  const registry = new DeviceRegistry(devicesFile);
  const devToken = registry.add('Asha', 'laptop');
  const progToken = registry.addProgress('github.com/example/shop');
  const hashes = JSON.parse(fs.readFileSync(devicesFile, 'utf8')).devices.map((r) => r.tokenHash);
  const dev = registry.verify(devToken);

  const st = new HubState({ historyMs: 3600000 });
  st.ingest(dev, ingestBody([sess('s1')]));
  st.setProgress('github.com/example/shop', {
    ready: 1,
    inProgress: 2,
    inReview: 0,
    overlapping: 0,
    needsDecision: 0,
    needsAttention: 0,
    done: 3,
    workingBranchGreen: true,
    lastMergeAt: 1700000000000,
    lastDeployAt: null,
  });
  writeStateAtomic(stateFile, st.snapshot());

  const raw = fs.readFileSync(stateFile, 'utf8');
  assert.ok(!raw.includes(devToken));
  assert.ok(!raw.includes(progToken));
  for (const h of hashes) assert.ok(!raw.includes(h));
  assert.ok(!raw.includes('tokenHash'));

  const parsed = JSON.parse(raw);
  assert.deepEqual(Object.keys(parsed).sort(), ['devices', 'progress', 'version']);
  assert.deepEqual(Object.keys(parsed.devices[0]).sort(), ['developer', 'device', 'id', 'lastSeenAt', 'sessions']);
});

test('serve_restores_and_rewrites_on_clean_stop', async () => {
  const dir = tmpdir();
  const devicesFile = path.join(dir, 'hub-devices.json');
  const stateFile = path.join(dir, 'hub-state.json');
  const registry = new DeviceRegistry(devicesFile);
  const token = registry.add('Asha', 'laptop');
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

  const s1 = serve(cfg);
  await new Promise((r) => (s1.listening ? r() : s1.once('listening', r)));
  const base1 = `http://127.0.0.1:${s1.address().port}`;
  const res1 = await fetch(`${base1}/api/ingest`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify(ingestBody([sess('k1', { name: 'Persisted' })])),
  });
  assert.equal(res1.status, 200);
  await s1.shutdown();

  assert.equal(fs.existsSync(stateFile), true);
  const writtenBefore = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  assert.equal(writtenBefore.devices.length, 1);

  // Overwrite mtime into the past to verify the second clean stop rewrites it.
  const past = new Date(Date.now() - 10000);
  fs.utimesSync(stateFile, past, past);

  const s2 = serve(cfg);
  await new Promise((r) => (s2.listening ? r() : s2.once('listening', r)));
  const base2 = `http://127.0.0.1:${s2.address().port}`;
  const loginRes = await fetch(`${base2}/login`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'password=pw-123',
  });
  const cookie = loginRes.headers.get('set-cookie').split(';')[0];
  const snap = await (await fetch(`${base2}/api/sessions`, { headers: { Cookie: cookie } })).json();
  assert.equal(snap.sessions.length, 1);
  assert.equal(snap.sessions[0].name, 'Persisted');
  assert.equal(snap.sessions[0].deviceOnline, false);
  assert.equal(snap.devices[0].online, false);

  await s2.shutdown();
  assert.ok(fs.statSync(stateFile).mtimeMs > past.getTime());
});

test('failed_write_reported_once_and_carries_on', () => {
  const warnings = [];
  const st = new HubState({ historyMs: 3600000 });
  const saver = new StateSaver({
    file: path.join(tmpdir(), 'hub-state.json'),
    state: st,
    intervalMs: 0,
    warn: (m) => warnings.push(m),
    write: () => {
      throw new Error('disk full');
    },
  });
  saver.start();
  st.ingest(devA, ingestBody([sess('s1')]));
  st.ingest(devA, ingestBody([sess('s1'), sess('s2')]));
  saver.stop();
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /disk full/);
});
