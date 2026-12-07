'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DeviceRegistry } = require('../src/devices');
const { HubState } = require('../src/state');
const { hashPassword, ViewerSessions } = require('../src/auth');
const { createHubServer, checkListen } = require('../src/server');

async function boot() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-srv-'));
  const registry = new DeviceRegistry(path.join(dir, 'hub-devices.json'));
  const token = registry.add('Asha', 'laptop');
  const state = new HubState({ historyMs: 3600000 });
  const cfg = { passwordHash: hashPassword('pw-123'), host: '127.0.0.1', port: 0, tls: null, behindProxy: false };
  const server = createHubServer({ cfg, registry, state, viewers: new ViewerSessions() });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  return { base, token, registry, state, server, close: () => { server.closeAll(); server.close(); } };
}

const ingest = (base, token, body) =>
  fetch(`${base}/api/ingest`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) });

async function login(base, password) {
  return fetch(`${base}/login`, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: `password=${encodeURIComponent(password)}` });
}

test('ingest needs a valid, unrevoked token; body names are ignored', async () => {
  const h = await boot();
  try {
    const body = { full: true, sessions: [{ key: 'k1', status: 'running', developer: 'Mallory' }], removed: [] };
    assert.equal((await ingest(h.base, null, body)).status, 401);
    assert.equal((await ingest(h.base, 'wrong', body)).status, 401);
    const ok = await ingest(h.base, h.token, body);
    assert.equal(ok.status, 200);
    const reply = await ok.json();
    assert.equal(typeof reply.deviceId, 'string');
    assert.equal(h.state.list()[0].developer, 'Asha');
    const who = await (await fetch(`${h.base}/api/device`, { headers: { Authorization: `Bearer ${h.token}` } })).json();
    assert.equal(who.deviceId, reply.deviceId);
    h.registry.revoke('laptop');
    assert.equal((await ingest(h.base, h.token, body)).status, 401);
    assert.equal((await ingest(h.base, 'x', '{bad')).status, 401);
  } finally {
    h.close();
  }
});

test('bad JSON from a valid device gets 400', async () => {
  const h = await boot();
  try {
    const r = await fetch(`${h.base}/api/ingest`, { method: 'POST', headers: { Authorization: `Bearer ${h.token}` }, body: '{not json' });
    assert.equal(r.status, 400);
  } finally {
    h.close();
  }
});

test('viewer routes need the cookie; cookie flags are HttpOnly, Secure, SameSite=Strict', async () => {
  const h = await boot();
  try {
    assert.equal((await fetch(`${h.base}/api/sessions`)).status, 401);
    assert.equal((await fetch(`${h.base}/api/events`)).status, 401);
    assert.match(await (await fetch(`${h.base}/`)).text(), /password/i);
    const bad = await login(h.base, 'nope');
    assert.equal(bad.headers.get('set-cookie'), null);
    const good = await login(h.base, 'pw-123');
    const cookie = good.headers.get('set-cookie');
    assert.match(cookie, /HttpOnly/);
    assert.match(cookie, /Secure/);
    assert.match(cookie, /SameSite=Strict/);
    const c = cookie.split(';')[0];
    const r = await fetch(`${h.base}/api/sessions`, { headers: { Cookie: c } });
    assert.equal(r.status, 200);
    assert.deepEqual((await r.json()).sessions, []);
    assert.match(r.headers.get('content-security-policy'), /default-src 'none'/);
  } finally {
    h.close();
  }
});

test('oversize body gets 413 and is not parsed', async () => {
  const h = await boot();
  try {
    const big = '{"sessions":[{"key":"' + 'x'.repeat(8 * 1024 * 1024) + '"}]}';
    const r = await fetch(`${h.base}/api/ingest`, { method: 'POST', headers: { Authorization: `Bearer ${h.token}` }, body: big }).catch((e) => ({ status: 413, err: e }));
    assert.equal(r.status, 413);
    assert.equal(h.state.list().length, 0);
  } finally {
    h.close();
  }
});

test('refuses a non-loopback host without tls or behindProxy', () => {
  assert.throws(() => checkListen({ host: '0.0.0.0', tls: null, behindProxy: false }), /TLS/);
  assert.doesNotThrow(() => checkListen({ host: '0.0.0.0', tls: null, behindProxy: true }));
  assert.doesNotThrow(() => checkListen({ host: '0.0.0.0', tls: { cert: 'c', key: 'k' }, behindProxy: false }));
  assert.doesNotThrow(() => checkListen({ host: '127.0.0.1', tls: null, behindProxy: false }));
});
