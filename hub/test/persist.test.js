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
  assert.equal(saver.timer, null);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /disk full/);
});

test('state file is written to a temp file and renamed, never written in place', () => {
  const dir = tmpdir();
  const file = path.join(dir, 'hub-state.json');
  const origWrite = fs.writeFileSync;
  const origRename = fs.renameSync;
  const ops = [];
  fs.writeFileSync = (p, data, opts) => {
    ops.push(['write', p, opts]);
    return origWrite(p, data, opts);
  };
  fs.renameSync = (from, to) => {
    ops.push(['rename', from, to]);
    return origRename(from, to);
  };
  try {
    writeStateAtomic(file, { version: 1, devices: [], progress: [] });
  } finally {
    fs.writeFileSync = origWrite;
    fs.renameSync = origRename;
  }
  assert.equal(ops.length, 2);
  assert.equal(ops[0][0], 'write');
  assert.notEqual(ops[0][1], file);
  assert.match(path.basename(ops[0][1]), /^hub-state\.json\..+\.tmp$/);
  assert.equal(ops[0][2].mode, 0o600);
  assert.equal(ops[1][0], 'rename');
  assert.equal(ops[1][1], ops[0][1]);
  assert.equal(ops[1][2], file);
  assert.deepEqual(fs.readdirSync(dir), ['hub-state.json']);

  // Failing rename removes temp file and keeps previous file intact.
  const before = fs.readFileSync(file, 'utf8');
  fs.renameSync = () => {
    throw new Error('boom');
  };
  try {
    assert.throws(() => writeStateAtomic(file, { version: 1, devices: [1], progress: [] }), /boom/);
  } finally {
    fs.renameSync = origRename;
  }
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  assert.deepEqual(fs.readdirSync(dir), ['hub-state.json']);
});

test('serve gives restore allowed device ids and rewrites state file when revoked or expired devices are dropped', async () => {
  const dir = tmpdir();
  const devicesFile = path.join(dir, 'hub-devices.json');
  const stateFile = path.join(dir, 'hub-state.json');
  const registry = new DeviceRegistry(devicesFile);
  const tokA = registry.add('Asha', 'laptop-a');
  const tokB = registry.add('Bo', 'laptop-b');
  const tokC = registry.add('Cy', 'laptop-c');
  const idA = registry.verify(tokA).id;
  const idB = registry.verify(tokB).id;
  const idC = registry.verify(tokC).id;

  const now = Date.now();
  writeStateAtomic(stateFile, {
    version: 1,
    devices: [
      { id: idA, developer: 'Asha', device: 'laptop-a', lastSeenAt: now, sessions: [sess('a1')] },
      { id: idB, developer: 'Bo', device: 'laptop-b', lastSeenAt: now, sessions: [sess('b1')] },
      { id: idC, developer: 'Cy', device: 'laptop-c', lastSeenAt: now - 25 * 3600000, sessions: [sess('c1')] },
    ],
    progress: [],
  });

  // Revoke A before starting the hub.
  assert.equal(registry.revoke('laptop-a'), true);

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
    const base = `http://127.0.0.1:${s.address().port}`;
    const loginRes = await fetch(`${base}/login`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'password=pw-123',
    });
    const cookie = loginRes.headers.get('set-cookie').split(';')[0];
    const snap = await (await fetch(`${base}/api/sessions`, { headers: { Cookie: cookie } })).json();
    assert.deepEqual(snap.devices.map((d) => d.id), [idB]);
    assert.deepEqual(snap.sessions.map((r) => r.key), [`${idB}:b1`]);

    // Without waiting for any new change or shutdown, the state file is already rewritten.
    const saved = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    assert.deepEqual(saved.devices.map((d) => d.id), [idB]);
  } finally {
    await s.shutdown();
  }
});

test('a progress change alone causes a save', () => {
  const dir = tmpdir();
  const file = path.join(dir, 'hub-state.json');
  const st = new HubState({ historyMs: 3600000 });
  const writes = [];
  const saver = new StateSaver({
    file,
    state: st,
    intervalMs: 0,
    write: (f, data) => {
      writes.push(data);
      writeStateAtomic(f, data);
    },
  });
  saver.start();
  try {
    st.setProgress('github.com/example/shop', {
      ready: 1,
      inProgress: 2,
      inReview: 3,
      overlapping: 0,
      needsDecision: 0,
      needsAttention: 0,
      done: 4,
      workingBranchGreen: true,
      lastMergeAt: null,
      lastDeployAt: null,
    });
    assert.equal(writes.length, 1);
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(saved.progress.length, 1);
    assert.equal(saved.progress[0].project, 'github.com/example/shop');
    assert.equal(saved.progress[0].done, 4);
  } finally {
    saver.stop();
  }
});

test('two changes close together cause one write until the default 5-second interval passes', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let nowMs = 10000;
  const writes = [];
  const st = new HubState({ now: () => nowMs, historyMs: 3600000 });
  const saver = new StateSaver({
    file: path.join(tmpdir(), 'hub-state.json'),
    state: st,
    now: () => nowMs,
    write: (_, data) => writes.push(data.devices[0].sessions.length),
  });
  saver.start();
  try {
    // Register device with no sessions so only 'device' fires and no timer is left running.
    st.ingest(devA, ingestBody([]));
    assert.equal(writes.length, 1);

    nowMs += 100;
    st.ingest(devA, ingestBody([sess('s1')]));
    nowMs += 100;
    st.ingest(devA, ingestBody([sess('s1'), sess('s2')]));
    assert.equal(writes.length, 1);

    nowMs += 4899;
    t.mock.timers.tick(4899);
    assert.equal(writes.length, 1);

    nowMs += 1;
    t.mock.timers.tick(1);
    assert.equal(writes.length, 2);
    assert.equal(writes[1], 2);
  } finally {
    saver.stop();
  }
});

test('clock stepping back does not delay the next save beyond intervalMs', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  // Part 1: injected clock steps back an hour after the first write.
  let nowMs = 10_000_000;
  const writes = [];
  const st = new HubState({ now: () => nowMs, historyMs: 3600000 });
  const saver = new StateSaver({
    file: path.join(tmpdir(), 'hub-state.json'),
    state: st,
    intervalMs: 100,
    now: () => nowMs,
    write: (_, data) => writes.push(data.devices[0].sessions.length),
  });
  saver.start();
  try {
    st.ingest(devA, ingestBody([]));
    assert.equal(writes.length, 1);
    nowMs -= 3600_000;
    st.ingest(devA, ingestBody([sess('s1')]));
    assert.equal(writes.length, 1);
    t.mock.timers.tick(100);
    assert.equal(writes.length, 2);
    assert.equal(writes[1], 1);
  } finally {
    saver.stop();
  }

  // Part 2: default clock is monotonic (unaffected when Date.now steps back an hour).
  const origDateNow = Date.now;
  let fakeWall = origDateNow();
  Date.now = () => fakeWall;
  const writesDefault = [];
  const st2 = new HubState({ historyMs: 3600000 });
  const saver2 = new StateSaver({
    file: path.join(tmpdir(), 'hub-state.json'),
    state: st2,
    intervalMs: 100,
    write: (_, data) => writesDefault.push(data.devices[0].sessions.length),
  });
  saver2.start();
  try {
    st2.ingest(devA, ingestBody([]));
    assert.equal(writesDefault.length, 1);
    fakeWall -= 3600_000;
    st2.ingest(devA, ingestBody([sess('s1')]));
    assert.equal(writesDefault.length, 1);
    t.mock.timers.tick(100);
    assert.equal(writesDefault.length, 2);
    assert.equal(writesDefault[1], 1);
  } finally {
    saver2.stop();
    Date.now = origDateNow;
  }
});

test('failed save retries after intervalMs with one warning until a save succeeds, and stop leaves no timer', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let nowMs = 1000;
  let shouldFail = true;
  let attempts = 0;
  const warnings = [];
  const st = new HubState({ now: () => nowMs, historyMs: 3600000 });
  const saver = new StateSaver({
    file: path.join(tmpdir(), 'hub-state.json'),
    state: st,
    intervalMs: 100,
    now: () => nowMs,
    warn: (m) => warnings.push(m),
    write: () => {
      attempts++;
      if (shouldFail) throw new Error('disk full');
    },
  });
  saver.start();
  st.ingest(devA, ingestBody([]));
  assert.equal(attempts, 1);
  assert.equal(warnings.length, 1);
  assert.ok(saver.timer);

  // Retries without any new change, still only one warning.
  nowMs += 100;
  t.mock.timers.tick(100);
  assert.equal(attempts, 2);
  assert.equal(warnings.length, 1);
  nowMs += 100;
  t.mock.timers.tick(100);
  assert.equal(attempts, 3);
  assert.equal(warnings.length, 1);

  // Save recovers -> succeeds, clears dirty and resets warning state.
  shouldFail = false;
  nowMs += 100;
  t.mock.timers.tick(100);
  assert.equal(attempts, 4);
  assert.equal(saver.dirty, false);
  assert.equal(saver.timer, null);

  // A later failure after a working save warns once again.
  shouldFail = true;
  nowMs += 100;
  st.ingest(devA, ingestBody([sess('s1')]));
  assert.equal(attempts, 5);
  assert.equal(warnings.length, 2);
  assert.ok(saver.timer);

  // stop() leaves no timer even when the final write fails.
  saver.stop();
  assert.equal(saver.timer, null);
  const attemptsAfterStop = attempts;
  nowMs += 500;
  t.mock.timers.tick(500);
  assert.equal(attempts, attemptsAfterStop);
  assert.equal(warnings.length, 2);

  // Confirm the real retry timer is unref'd and cleared on stop().
  t.mock.timers.reset();
  const realSt = new HubState({ historyMs: 3600000 });
  const realSaver = new StateSaver({
    file: path.join(tmpdir(), 'hub-state.json'),
    state: realSt,
    intervalMs: 60000,
    warn: () => {},
    write: () => {
      throw new Error('disk full');
    },
  });
  realSaver.start();
  realSt.ingest(devA, ingestBody([]));
  assert.ok(realSaver.timer);
  assert.equal(realSaver.timer.hasRef(), false);
  realSaver.stop();
  assert.equal(realSaver.timer, null);
});
