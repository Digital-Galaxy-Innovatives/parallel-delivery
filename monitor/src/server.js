'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { isLoopback } = require('./config');

const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml' };
const MAX_SSE_CLIENTS = 20;

const SECURITY_HEADERS = {
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Resource-Policy': 'same-origin',
};

function createServer(store, cfg) {
  const clients = new Set();

  const send = (res, code, body, type = 'application/json; charset=utf-8', extra = {}) => {
    res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store', ...SECURITY_HEADERS, ...extra });
    res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
  };

  // DNS-rebinding guard: a hostile web page must not be able to read this API through a name that
  // resolves to 127.0.0.1. Only honour Host headers that name a loopback address.
  const hostOk = (req) => {
    if (cfg.allowRemote && !isLoopback(cfg.host)) return true;
    const h = String(req.headers.host || '').replace(/:\d+$/, '').toLowerCase();
    return h === 'localhost' || h === '127.0.0.1' || h === '[::1]' || h === '::1';
  };

  const sse = (res, event, data) => {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };

  const onUpsert = (summary) => clients.forEach((c) => sse(c, 'session', summary));
  const onRemove = (r) => clients.forEach((c) => sse(c, 'remove', r));
  const onLimits = (limits) => clients.forEach((c) => sse(c, 'limits', limits));
  store.on('upsert', onUpsert);
  store.on('remove', onRemove);
  store.on('limits', onLimits);
  const beat = setInterval(() => {
    for (const c of clients) {
      c.write(': ping\n\n');
    }
  }, 15000);
  beat.unref?.();
  const metaTimer = setInterval(() => clients.forEach((c) => sse(c, 'meta', store.meta())), 5000);
  metaTimer.unref?.();

  const server = http.createServer((req, res) => {
    try {
      if (!hostOk(req)) return send(res, 403, { error: 'forbidden host' });
      if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, { error: 'read-only' }, undefined, { Allow: 'GET, HEAD' });
      const url = new URL(req.url, 'http://localhost');
      const p = url.pathname;

      if (p === '/api/sessions') return send(res, 200, { sessions: store.list(), meta: store.meta() });
      if (p === '/api/health') return send(res, 200, { ok: true, meta: store.meta() });
      if (p.startsWith('/api/sessions/')) {
        let key;
        try {
          key = decodeURIComponent(p.slice('/api/sessions/'.length));
        } catch {
          return send(res, 400, { error: 'bad key' });
        }
        const d = store.detail(key);
        return d ? send(res, 200, d) : send(res, 404, { error: 'unknown session' });
      }
      if (p === '/api/events') {
        if (clients.size >= MAX_SSE_CLIENTS) return send(res, 503, { error: 'too many listeners' });
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no', ...SECURITY_HEADERS });
        res.write('retry: 2000\n\n');
        sse(res, 'snapshot', { sessions: store.list(), meta: store.meta() });
        sse(res, 'limits', store.limits());
        clients.add(res);
        req.on('close', () => clients.delete(res));
        return;
      }

      // static files (whitelisted to the public dir)
      const rel = p === '/' ? 'index.html' : p.replace(/^\/+/, '');
      const file = path.join(PUBLIC_DIR, rel);
      if (!file.startsWith(PUBLIC_DIR + path.sep) || !TYPES[path.extname(file)]) return send(res, 404, { error: 'not found' });
      fs.readFile(file, (err, buf) => {
        if (err) return send(res, 404, { error: 'not found' });
        send(res, 200, buf, TYPES[path.extname(file)]);
      });
    } catch (e) {
      send(res, 500, { error: 'internal error' });
    }
  });

  server.closeAll = () => {
    clearInterval(beat);
    clearInterval(metaTimer);
    store.off('upsert', onUpsert);
    store.off('remove', onRemove);
    store.off('limits', onLimits);
    for (const c of clients) c.end();
    clients.clear();
  };
  return server;
}

module.exports = { createServer };
