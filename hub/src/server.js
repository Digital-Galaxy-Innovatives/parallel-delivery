'use strict';
const http = require('node:http');
const https = require('node:https');
const fs = require('node:fs');
const path = require('node:path');
const { isLoopback } = require('./config');
const { DeviceRegistry } = require('./devices');
const { HubState } = require('./state');
const { checkPassword, ViewerSessions } = require('./auth');
const { loadState, StateSaver } = require('./persist');
const { validateProgress, MAX_PROGRESS_BODY } = require('./progress');

const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml' };
const OPEN_FILES = new Set(['login.html', 'style.css']); // what a signed-out browser may load
const MAX_BODY = 8 * 1024 * 1024;
const MAX_SSE_CLIENTS = 50;
const COOKIE = 'hub_session';

const SECURITY_HEADERS = {
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Resource-Policy': 'same-origin',
};

/** A non-loopback hub must have TLS, its own or a reverse proxy's: tokens and the password cross the network. */
function checkListen(cfg) {
  if (!isLoopback(cfg.host) && !cfg.tls && !cfg.behindProxy) {
    throw new Error(`Refusing to listen on ${cfg.host} without TLS: set tls.cert and tls.key in the config, or pass --behind-proxy if a reverse proxy terminates TLS.`);
  }
}

function cookieOf(req) {
  const m = new RegExp(`(?:^|;\\s*)${COOKIE}=([^;]+)`).exec(String(req.headers.cookie || ''));
  return m ? m[1] : null;
}

function bearerOf(req) {
  const m = /^Bearer\s+(\S+)$/i.exec(String(req.headers.authorization || ''));
  return m ? m[1] : null;
}

/** Read a request body up to `limit` bytes; resolves null (and drains the rest) when it is larger. */
function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let over = false;
    req.on('data', (c) => {
      if (over) return;
      size += c.length;
      if (size > limit) {
        over = true;
        chunks.length = 0;
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(over ? null : Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function createHubServer({ cfg, registry, state, viewers, publicDir = PUBLIC_DIR }) {
  const clients = new Set();
  const send = (res, code, body, type = 'application/json; charset=utf-8', extra = {}) => {
    if (res.headersSent) return res.end();
    res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store', ...SECURITY_HEADERS, ...extra });
    res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
  };
  const sse = (res, event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  const fanout = (event) => (data) => clients.forEach((c) => sse(c, event, data));
  const onSession = fanout('session');
  const onRemove = fanout('remove');
  const onDevice = fanout('device');
  const onProgress = fanout('progress');
  const onProgressRemove = fanout('progress-remove');
  state.on('session', onSession);
  state.on('remove', onRemove);
  state.on('device', onDevice);
  state.on('progress', onProgress);
  state.on('progress-remove', onProgressRemove);
  const beat = setInterval(() => clients.forEach((c) => c.write(': ping\n\n')), 15000);
  beat.unref?.();

  const serveFile = (res, rel) => {
    const file = path.join(publicDir, rel);
    if (!file.startsWith(publicDir + path.sep) || !TYPES[path.extname(file)]) return send(res, 404, { error: 'not found' });
    fs.readFile(file, (err, buf) => (err ? send(res, 404, { error: 'not found' }) : send(res, 200, buf, TYPES[path.extname(file)])));
  };

  const handler = async (req, res) => {
    const url = new URL(req.url, 'http://hub.invalid');
    const p = url.pathname;
    const m = req.method;

    if (p === '/api/health' && m === 'GET') return send(res, 200, { ok: true });

    // ---- devices ----
    if (p === '/api/device' || p === '/api/ingest') {
      const dev = registry.verify(bearerOf(req));
      if (!dev) {
        req.resume();
        return send(res, 401, { error: 'unknown or revoked device token' });
      }
      if (dev.kind === 'progress') {
        req.resume();
        return send(res, 403, { error: 'device token required' });
      }
      if (p === '/api/device' && m === 'GET') return send(res, 200, { deviceId: dev.id });
      if (p === '/api/ingest' && m === 'POST') {
        const raw = await readBody(req, MAX_BODY);
        if (raw == null) return send(res, 413, { error: 'body too large' }, undefined, { Connection: 'close' });
        let body;
        try {
          body = JSON.parse(raw);
        } catch {
          return send(res, 400, { error: 'bad JSON' });
        }
        if (!body || typeof body !== 'object') return send(res, 400, { error: 'bad body' });
        state.ingest(dev, body);
        return send(res, 200, { ok: true, deviceId: dev.id });
      }
      return send(res, 405, { error: 'method not allowed' });
    }

    // ---- project progress ----
    if (p === '/api/progress') {
      const tok = registry.verify(bearerOf(req));
      if (!tok) {
        req.resume();
        return send(res, 401, { error: 'unknown or revoked token' });
      }
      if (tok.kind !== 'progress') {
        req.resume();
        return send(res, 403, { error: 'progress token required' });
      }
      if (m !== 'POST') return send(res, 405, { error: 'method not allowed' });
      const raw = await readBody(req, MAX_PROGRESS_BODY);
      if (raw == null) return send(res, 413, { error: 'body too large' }, undefined, { Connection: 'close' });
      let body;
      try {
        body = JSON.parse(raw);
      } catch {
        return send(res, 400, { error: 'bad JSON' });
      }
      const checked = validateProgress(body);
      if (!checked.ok) return send(res, 400, { error: checked.error });
      const entry = state.setProgress(tok.project, checked.value);
      return send(res, 200, { ok: true, project: entry.project, receivedAt: entry.receivedAt });
    }

    // ---- viewers ----
    if (p === '/login' && m === 'POST') {
      const raw = (await readBody(req, 4096)) || '';
      const pw = new URLSearchParams(raw).get('password') || '';
      if (cfg.passwordHash && checkPassword(pw, cfg.passwordHash)) {
        const id = viewers.create();
        return send(res, 303, '', 'text/plain', { Location: '/', 'Set-Cookie': `${COOKIE}=${id}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=${Math.round(viewers.ttlMs / 1000)}` });
      }
      await new Promise((r) => setTimeout(r, 500));
      return send(res, 303, '', 'text/plain', { Location: '/?wrong=1' });
    }
    const signedIn = viewers.valid(cookieOf(req));
    if (p === '/logout' && m === 'POST') {
      viewers.end(cookieOf(req));
      return send(res, 303, '', 'text/plain', { Location: '/', 'Set-Cookie': `${COOKIE}=; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=0` });
    }
    if (m !== 'GET' && m !== 'HEAD') return send(res, 405, { error: 'method not allowed' });

    if (p.startsWith('/api/')) {
      if (!signedIn) return send(res, 401, { error: 'sign in first' });
      if (p === '/api/sessions') return send(res, 200, { sessions: state.list(), devices: state.devices(), progress: state.progress() });
      if (p === '/api/events') {
        if (clients.size >= MAX_SSE_CLIENTS) return send(res, 503, { error: 'too many listeners' });
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no', ...SECURITY_HEADERS });
        res.write('retry: 2000\n\n');
        sse(res, 'snapshot', { sessions: state.list(), devices: state.devices(), progress: state.progress() });
        clients.add(res);
        req.on('close', () => clients.delete(res));
        return;
      }
      return send(res, 404, { error: 'not found' });
    }

    const rel = p === '/' ? (signedIn ? 'index.html' : 'login.html') : p.replace(/^\/+/, '');
    if (!signedIn && !OPEN_FILES.has(rel)) return send(res, 303, '', 'text/plain', { Location: '/' });
    return serveFile(res, rel);
  };

  const listener = (req, res) => {
    handler(req, res).catch(() => send(res, 500, { error: 'internal error' }));
  };
  const server = cfg.tls ? https.createServer({ cert: fs.readFileSync(cfg.tls.cert), key: fs.readFileSync(cfg.tls.key) }, listener) : http.createServer(listener);
  server.closeAll = () => {
    clearInterval(beat);
    state.off('session', onSession);
    state.off('remove', onRemove);
    state.off('device', onDevice);
    state.off('progress', onProgress);
    state.off('progress-remove', onProgressRemove);
    for (const c of clients) c.end();
    clients.clear();
    server.closeAllConnections?.();
  };
  return server;
}

const allowedProjectsOf = (registry) =>
  new Set(registry.list().filter((r) => r.kind === 'progress').map((r) => r.project));

/**
 * Re-read the device registry from disk and drop progress rows for any project without a token.
 * Leaves both the registry and state untouched when the registry file cannot be read.
 */
function reloadRegistry({ registry, state, devicesFile, saver, onError = (e) => console.error(e.message) }) {
  let next;
  let allowedProjects;
  try {
    next = new DeviceRegistry(devicesFile);
    allowedProjects = allowedProjectsOf(next);
  } catch (e) {
    onError(e);
    return false;
  }
  registry.records = next.records;
  const dropped = state.pruneProgress(allowedProjects);
  if (dropped > 0 && saver) saver.markDirty();
  return true;
}

function serve(cfg, { reloadIntervalMs = 5000, proc = process } = {}) {
  checkListen(cfg);
  if (!cfg.passwordHash) console.warn('No passwordHash in the config: nobody can sign in to view. Run `hash-password` and add it.');
  const registry = new DeviceRegistry(cfg.devicesFile);
  const state = new HubState({ historyMs: cfg.historyMs });
  const allowedDeviceIds = new Set(registry.list().filter((r) => r.kind !== 'progress').map((r) => r.id));
  const allowedProjects = allowedProjectsOf(registry);
  const saved = loadState(cfg.stateFile);
  const dropped = saved ? state.restore(saved, { allowedDeviceIds, allowedProjects }) : 0;
  const saver = new StateSaver({ file: cfg.stateFile, state });
  saver.start();
  if (dropped > 0) saver.markDirty();
  const server = createHubServer({ cfg, registry, state, viewers: new ViewerSessions() });
  const sweep = setInterval(() => state.sweep(), 15000);
  sweep.unref?.();
  // Re-read the registry so add-device / add-progress / revoke-device take effect without a restart.
  const reload = setInterval(() => {
    reloadRegistry({ registry, state, devicesFile: cfg.devicesFile, saver });
  }, reloadIntervalMs);
  reload.unref?.();
  server.on('error', (e) => {
    console.error(e.code === 'EADDRINUSE' ? `Port ${cfg.port} is in use. Try --port <n>.` : e.message);
    proc.exit(1);
  });
  server.listen(cfg.port, cfg.host, () => {
    const scheme = cfg.tls ? 'https' : 'http';
    console.log(`Agent hub (view-only) on ${scheme}://${cfg.host}:${server.address().port} · ${registry.list().length} entry(ies) · devices file ${cfg.devicesFile} · state file ${cfg.stateFile}`);
  });
  let closing = false;
  const shutdown = () => new Promise((resolve) => {
    if (closing) return resolve();
    closing = true;
    proc.off('SIGINT', bye);
    proc.off('SIGTERM', bye);
    clearInterval(sweep);
    clearInterval(reload);
    saver.stop();
    server.closeAll();
    server.close(() => resolve());
  });
  const bye = () => {
    const force = setTimeout(() => proc.exit(0), 500);
    force.unref?.();
    shutdown().then(() => {
      clearTimeout(force);
      proc.exit(0);
    });
  };
  proc.on('SIGINT', bye);
  proc.on('SIGTERM', bye);
  server.shutdown = shutdown;
  return server;
}

module.exports = { createHubServer, checkListen, reloadRegistry, serve };
