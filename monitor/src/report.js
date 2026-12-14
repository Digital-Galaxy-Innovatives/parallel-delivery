'use strict';
const os = require('node:os');
const crypto = require('node:crypto');
const { isShared } = require('./share');
const { makeScrubber } = require('./scrub');
const { toWire, fitSnapshot } = require('./wire');

const MAX_SNAPSHOT = 4 * 1024 * 1024;
const DEFAULTS = { batchMs: 2000, fullMs: 60000, timeoutMs: 10000, minBackoffMs: 2000, maxBackoffMs: 300000 };
const VERSION = (() => {
  try {
    return require('../package.json').version;
  } catch {
    return null;
  }
})();

/**
 * Sends a summary of the sessions of shared projects to each configured team hub.
 * Every batch it works out, from the store's current summaries, which sessions may go to each hub
 * (see share.js), turns them into wire objects (wire.js, scrub.js) and posts what changed. A full
 * snapshot goes at start, after any failed send and every fullMs. Nothing is written to disk and
 * the store never waits on it: at most one request per hub is in flight.
 */
class Reporter {
  constructor(store, cfg, opts = {}) {
    this.store = store;
    this.cfg = cfg;
    this.o = { ...DEFAULTS, ...opts };
    this.fetch = opts.fetch || globalThis.fetch;
    this.now = opts.now || Date.now;
    this.home = opts.home || os.homedir();
    this.user = opts.user || safeUser();
    this.hubs = new Map(); // url -> per-hub state
    this.timer = null;
  }

  start() {
    this.timer = setInterval(() => this._tick(), this.o.batchMs);
    this.timer.unref?.();
    this._tick();
  }

  stop() {
    clearInterval(this.timer);
    this.timer = null;
  }

  status() {
    return this._hubList().map((h) => {
      const s = this._state(h);
      return { url: h.url, ok: s.ok, lastOkAt: s.lastOkAt, lastError: s.lastError, shared: s.sent.size, truncated: s.truncated, sharedKeys: [...s.sent.keys()] };
    });
  }

  _hubList() {
    return (this.cfg.report && this.cfg.report.hubs) || [];
  }

  _state(h) {
    let s = this.hubs.get(h.url);
    if (!s) {
      s = { busy: false, nextAt: 0, backoff: 0, deviceId: null, sent: new Map(), lastFullAt: 0, needFull: true, ok: false, lastOkAt: null, lastError: null, truncated: false };
      this.hubs.set(h.url, s);
    }
    return s;
  }

  _tick() {
    for (const h of this._hubList()) this._cycle(h, this._state(h));
  }

  /** Wire objects for the sessions that may go to this hub, keyed by local session key. */
  _collect(h, deviceId) {
    const hashKey = (k) => crypto.createHash('sha256').update(`${deviceId}:${k}`).digest('hex').slice(0, 24);
    const out = new Map();
    for (const sum of this.store.list({ includeLimits: false })) {
      const topKey = sum.parentKey || sum.key;
      const top = this.store.gitOf(topKey);
      if (!isShared(top, h)) continue;
      const own = sum.parentKey ? this.store.gitOf(sum.key) || {} : top;
      const elsewhere = own.remote !== top.remote; // a subagent working in another repository
      const scrub = makeScrubber({ roots: [top.root, top.repoRoot, own.root, own.repoRoot], home: this.home, user: this.user });
      const s = elsewhere ? { ...sum, worktree: null, branch: null } : sum;
      const wire = toWire(s, { scrub, hashKey, project: top.remote });
      out.set(sum.key, { wire, json: JSON.stringify(wire) });
    }
    return out;
  }

  async _cycle(h, s) {
    const now = this.now();
    if (s.busy || now < s.nextAt) return;
    s.busy = true;
    try {
      if (!s.deviceId) s.deviceId = (await this._req(h, 'GET', '/api/device')).deviceId;
      if (!s.deviceId) throw new Error('hub sent no device id');
      const current = this._collect(h, s.deviceId);
      const full = s.needFull || now - s.lastFullAt >= this.o.fullMs;
      const changed = [...current].filter(([k, v]) => !s.sent.has(k) || s.sent.get(k).json !== v.json).map(([, v]) => v.wire);
      const removed = [...s.sent].filter(([k]) => !current.has(k)).map(([, v]) => v.wire.key);
      if (!full && !changed.length && !removed.length) return;
      const fit = fitSnapshot(full ? [...current.values()].map((v) => v.wire) : changed, MAX_SNAPSHOT);
      const body = { monitorVersion: VERSION, sentAt: now, full, truncated: fit.truncated, sessions: fit.sessions, removed };
      const reply = await this._req(h, 'POST', '/api/ingest', body);
      if (reply && reply.deviceId) s.deviceId = reply.deviceId;
      s.sent = current;
      s.truncated = fit.truncated;
      if (full) {
        s.lastFullAt = now;
        s.needFull = false;
      }
      s.ok = true;
      s.lastOkAt = now;
      s.lastError = null;
      s.backoff = 0;
    } catch (e) {
      s.ok = false;
      const refused = e.status === 401 || e.status === 403;
      s.lastError = refused ? 'unauthorized' : e.name === 'TimeoutError' || e.name === 'AbortError' ? 'timeout' : String(e.message || e).slice(0, 200);
      if (refused) s.deviceId = null; // retry with the body-less device probe, not the sessions
      s.needFull = true;
      s.backoff = Math.min(Math.max(this.o.minBackoffMs, s.backoff * 2), this.o.maxBackoffMs);
      s.nextAt = this.now() + s.backoff;
    } finally {
      s.busy = false;
    }
  }

  async _req(h, method, p, body) {
    const res = await this.fetch(h.url + p, {
      method,
      headers: { Authorization: `Bearer ${h.token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(this.o.timeoutMs),
      redirect: 'error', // never follow the hub elsewhere: only the URL both sides named may get sessions
    });
    if (!res.ok) {
      const e = new Error(`hub answered ${res.status}`);
      e.status = res.status;
      throw e;
    }
    return res.json();
  }
}

function safeUser() {
  try {
    return os.userInfo().username;
  } catch {
    return '';
  }
}

module.exports = { Reporter };
