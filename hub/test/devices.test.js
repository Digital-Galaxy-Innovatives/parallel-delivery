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
