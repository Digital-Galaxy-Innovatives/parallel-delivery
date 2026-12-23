'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DeviceRegistry } = require('../src/devices');
const { hashPassword, checkPassword } = require('../src/auth');

const tmpfile = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'hub-')), 'hub-devices.json');

test('tokens: stored hashed, verified, revocable, ids stable across loads', () => {
  const file = tmpfile();
  const r = new DeviceRegistry(file);
  const t = r.add('Asha', 'laptop-home');
  assert.ok(!fs.readFileSync(file, 'utf8').includes(t));
  const rec = r.verify(t);
  assert.equal(rec.developer, 'Asha');
  assert.equal(rec.device, 'laptop-home');
  assert.equal(new DeviceRegistry(file).verify(t).id, rec.id);
  assert.equal(r.verify('nope'), null);
  assert.equal(r.verify(''), null);
  assert.throws(() => r.add('Bo', 'laptop-home'), /exists/);
  assert.equal(r.revoke('laptop-home'), true);
  assert.equal(r.verify(t), null);
  assert.equal(new DeviceRegistry(file).verify(t), null);
  assert.equal(r.revoke('laptop-home'), false);
});

test('a missing devices file is an empty registry', () => {
  assert.deepEqual(new DeviceRegistry(tmpfile()).list(), []);
});

test('passwords: scrypt hash round trip', () => {
  const h = hashPassword('correct horse');
  assert.ok(!h.includes('correct horse'));
  assert.equal(checkPassword('correct horse', h), true);
  assert.equal(checkPassword('wrong', h), false);
  assert.equal(checkPassword('x', 'garbage'), false);
});

test('hub config: defaults, file, flags', () => {
  const { loadHubConfig } = require('../src/config');
  const d = loadHubConfig({ argv: [], env: {} });
  assert.equal(d.host, '127.0.0.1');
  assert.equal(d.port, 4318);
  assert.equal(d.historyHours, 24);
  assert.equal(d.tls, null);
  assert.equal(d.behindProxy, false);
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'hub-')), 'hub.config.json');
  fs.writeFileSync(f, JSON.stringify({ port: 9999, passwordHash: 'scrypt$aa$bb', tls: { cert: 'c.pem', key: 'k.pem' } }));
  const c = loadHubConfig({ argv: ['--config', f, '--host', '0.0.0.0'], env: {} });
  assert.equal(c.port, 9999);
  assert.equal(c.host, '0.0.0.0');
  assert.deepEqual(c.tls, { cert: 'c.pem', key: 'k.pem' });
  assert.equal(c.devicesFile, path.join(path.dirname(f), 'hub-devices.json'));
  assert.equal(c.stateFile, path.join(path.dirname(f), 'hub-state.json'));
  const customState = path.join(path.dirname(f), 'custom-state.json');
  const c2 = loadHubConfig({ argv: ['--config', f, '--state-file', customState], env: {} });
  assert.equal(c2.stateFile, customState);
});

test('CLI: add-device prints a token once; revoke-device removes it', () => {
  const { execFileSync } = require('node:child_process');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-'));
  const cfg = path.join(dir, 'hub.config.json');
  fs.writeFileSync(cfg, '{}');
  const cli = path.join(__dirname, '..', 'src', 'index.js');
  const out = execFileSync(process.execPath, [cli, 'add-device', 'Asha', 'laptop-home', '--config', cfg], { encoding: 'utf8' });
  const token = /token:\s*(\S+)/.exec(out)[1];
  assert.equal(new DeviceRegistry(path.join(dir, 'hub-devices.json')).verify(token).developer, 'Asha');
  execFileSync(process.execPath, [cli, 'revoke-device', 'laptop-home', '--config', cfg]);
  assert.equal(new DeviceRegistry(path.join(dir, 'hub-devices.json')).verify(token), null);
});

test('root _save copies owner and group via file descriptor from lstat of existing file or parent folder', () => {
  const dir = tmpfile() + '-dir';
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'hub-devices.json');

  // Root with a new file: lstat parent folder, fchown the open fd
  const callsNew = [];
  const rNew = new DeviceRegistry(file, {
    getuid: () => 0,
    lstat: (p) => {
      callsNew.push(['lstat', p]);
      if (p === file) {
        const err = new Error('ENOENT');
        err.code = 'ENOENT';
        throw err;
      }
      return { uid: 1001, gid: 1002, isFile: () => false };
    },
    fchown: (fd, uid, gid) => callsNew.push(['fchown', fd, uid, gid]),
  });
  rNew.add('Asha', 'laptop');
  assert.deepEqual(callsNew.slice(0, 2), [
    ['lstat', file],
    ['lstat', dir],
  ]);
  assert.equal(callsNew.length, 3);
  assert.equal(callsNew[2][0], 'fchown');
  assert.equal(typeof callsNew[2][1], 'number');
  assert.equal(callsNew[2][2], 1001);
  assert.equal(callsNew[2][3], 1002);

  // Root with an existing file: lstat existing file, fchown the open fd
  const callsExisting = [];
  const origOpen = fs.openSync;
  let lastFd = null;
  fs.openSync = (...args) => {
    lastFd = origOpen.apply(fs, args);
    return lastFd;
  };
  try {
    const rExisting = new DeviceRegistry(file, {
      getuid: () => 0,
      lstat: (p) => {
        callsExisting.push(['lstat', p]);
        return { uid: 2001, gid: 2002, isFile: () => true };
      },
      fchown: (fd, uid, gid) => callsExisting.push(['fchown', fd, uid, gid]),
    });
    rExisting.add('Bo', 'desktop');
  } finally {
    fs.openSync = origOpen;
  }
  assert.deepEqual(callsExisting, [
    ['lstat', file],
    ['fchown', lastFd, 2001, 2002],
  ]);

  // Not root: neither lstat nor fchown is called
  const callsNonRoot = [];
  const rNonRoot = new DeviceRegistry(file, {
    getuid: () => 1000,
    lstat: (p) => callsNonRoot.push(['lstat', p]),
    fchown: (fd, uid, gid) => callsNonRoot.push(['fchown', fd, uid, gid]),
  });
  rNonRoot.add('Cy', 'mini');
  assert.deepEqual(callsNonRoot, []);

  // No getuid: neither lstat nor fchown is called
  const callsNoGetuid = [];
  const rNoGetuid = new DeviceRegistry(file, {
    getuid: undefined,
    lstat: (p) => callsNoGetuid.push(['lstat', p]),
    fchown: (fd, uid, gid) => callsNoGetuid.push(['fchown', fd, uid, gid]),
  });
  rNoGetuid.add('Di', 'work');
  assert.deepEqual(callsNoGetuid, []);
});

test('root _save rejects a non-regular registry file and leaves no temp file', () => {
  const file = tmpfile();
  const dir = path.dirname(file);
  const r0 = new DeviceRegistry(file);
  r0.add('Asha', 'laptop');
  const before = fs.readFileSync(file, 'utf8');

  let chownCalled = false;
  const r = new DeviceRegistry(file, {
    getuid: () => 0,
    lstat: () => ({ uid: 1001, gid: 1002, isFile: () => false }),
    fchown: () => {
      chownCalled = true;
    },
  });
  assert.throws(() => r.add('Bo', 'desktop'), /regular file/i);
  assert.equal(chownCalled, false);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  assert.deepEqual(fs.readdirSync(dir), ['hub-devices.json']);
});

test('root _save fchown failure fails clearly, keeps old file, and leaves no temp file', () => {
  const file = tmpfile();
  const dir = path.dirname(file);
  const r0 = new DeviceRegistry(file);
  r0.add('Asha', 'laptop');
  const before = fs.readFileSync(file, 'utf8');

  const r = new DeviceRegistry(file, {
    getuid: () => 0,
    lstat: () => ({ uid: 1001, gid: 1002, isFile: () => true }),
    fchown: () => {
      throw new Error('operation not permitted');
    },
  });
  assert.throws(() => r.add('Bo', 'desktop'), /owner|fchown|operation not permitted/i);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  assert.deepEqual(fs.readdirSync(dir), ['hub-devices.json']);
});

test('_save ignores a leftover or planted <file>.tmp', () => {
  const file = tmpfile();
  const fixedTmp = `${file}.tmp`;
  fs.writeFileSync(fixedTmp, 'planted sentinel');

  const r = new DeviceRegistry(file);
  const token = r.add('Asha', 'laptop');

  assert.equal(fs.readFileSync(fixedTmp, 'utf8'), 'planted sentinel');
  assert.equal(new DeviceRegistry(file).verify(token).developer, 'Asha');
});

test('_save uses a different random temp name opened with wx and 0600 on each save', () => {
  const file = tmpfile();
  const r = new DeviceRegistry(file);
  const opens = [];
  const origOpen = fs.openSync;
  fs.openSync = (p, flags, mode) => {
    opens.push({ p, flags, mode });
    return origOpen.call(fs, p, flags, mode);
  };
  try {
    r.add('Asha', 'laptop');
    r.add('Bo', 'desktop');
  } finally {
    fs.openSync = origOpen;
  }
  assert.equal(opens.length, 2);
  assert.notEqual(opens[0].p, opens[1].p);
  assert.notEqual(opens[0].p, `${file}.tmp`);
  assert.notEqual(opens[1].p, `${file}.tmp`);
  for (const o of opens) {
    assert.ok(o.p.startsWith(`${file}.`) && o.p.endsWith('.tmp'), `unexpected temp name: ${o.p}`);
    assert.equal(o.flags, 'wx');
    assert.equal(o.mode, 0o600);
  }
});

test('_save removes leftover temp file when rename fails', () => {
  const file = tmpfile();
  const dir = path.dirname(file);
  const r0 = new DeviceRegistry(file);
  r0.add('Asha', 'laptop');
  const before = fs.readFileSync(file, 'utf8');

  const origRename = fs.renameSync;
  fs.renameSync = () => {
    throw new Error('rename failed');
  };
  try {
    assert.throws(() => r0.add('Bo', 'desktop'), /rename failed/);
  } finally {
    fs.renameSync = origRename;
  }
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  assert.deepEqual(fs.readdirSync(dir), ['hub-devices.json']);
});

test('DeviceRegistry rejects valid JSON with the wrong shape on load', () => {
  const badShapes = [
    '{"devices":[null]}',
    '{"devices":{}}',
    '{"devices":"nope"}',
    '{}',
    '[]',
    'null',
    '{"devices":[{"id":"a"}]}',
    '{"devices":[{"id":"a","kind":"progress","tokenHash":"ab"}]}',
    '{"devices":[{"id":"a","tokenHash":"ab","developer":"Asha"}]}',
    '{"devices":[{"id":"a","kind":"other","tokenHash":"ab","developer":"Asha","device":"d"}]}',
  ];
  for (const raw of badShapes) {
    const file = tmpfile();
    fs.writeFileSync(file, raw);
    assert.throws(() => new DeviceRegistry(file), /Cannot read/, `expected throw for ${raw}`);
  }
});

test('duplicate check between device name and progress project ignores case', () => {
  const r1 = new DeviceRegistry(tmpfile());
  r1.addProgress('github.com/example/shop');
  assert.throws(() => r1.add('Asha', 'GitHub.com/Example/Shop'), /exists/);
  assert.equal(r1.list().length, 1);

  const r2 = new DeviceRegistry(tmpfile());
  r2.add('Asha', 'GitHub.com/Example/Shop');
  assert.throws(() => r2.addProgress('github.com/example/shop'), /exists/);
  assert.equal(r2.list().length, 1);
});
