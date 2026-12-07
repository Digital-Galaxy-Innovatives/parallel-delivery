'use strict';
const { EventEmitter } = require('node:events');

/**
 * The latest state of every device's shared sessions, in memory only. A restart empties it; each
 * device's next full snapshot (at most a minute away) fills it again. Who a device is comes from its
 * token record, never from what it sends. All timing uses the hub's own clock.
 * Emits 'session' (row), 'remove' ({ key }) and 'device' (device info).
 */
class HubState extends EventEmitter {
  constructor({ now = Date.now, historyMs = 24 * 3600000, offlineMs = 180000 } = {}) {
    super();
    this.now = now;
    this.historyMs = historyMs;
    this.offlineMs = offlineMs;
    this.devicesById = new Map(); // id -> { id, developer, device, lastSeenAt, online, sessions: Map<sessionKey, wire> }
  }

  ingest(dev, body) {
    const now = this.now();
    let d = this.devicesById.get(dev.id);
    const fresh = !d;
    if (!d) {
      d = { id: dev.id, developer: dev.developer, device: dev.device, lastSeenAt: now, online: true, sessions: new Map() };
      this.devicesById.set(dev.id, d);
    }
    const cameBack = !d.online;
    Object.assign(d, { developer: dev.developer, device: dev.device, lastSeenAt: now, online: true, sentAt: Number(body.sentAt) || null });
    if (fresh || cameBack) this.emit('device', this._deviceInfo(d));

    const incoming = Array.isArray(body.sessions) ? body.sessions.filter((s) => s && typeof s.key === 'string') : [];
    const removed = new Set(Array.isArray(body.removed) ? body.removed.filter((k) => typeof k === 'string') : []);
    if (body.full && !body.truncated) {
      const keep = new Set(incoming.map((s) => s.key));
      for (const k of d.sessions.keys()) if (!keep.has(k)) removed.add(k);
    }
    for (const k of removed) {
      if (d.sessions.delete(k)) this.emit('remove', { key: `${d.id}:${k}` });
    }
    for (const s of incoming) {
      d.sessions.set(s.key, s);
      this.emit('session', this._row(d, s));
    }
  }

  /** Mark devices offline after offlineMs of silence; drop devices silent for longer than historyMs. */
  sweep() {
    const now = this.now();
    for (const d of [...this.devicesById.values()]) {
      const age = now - d.lastSeenAt;
      if (age > this.historyMs) {
        for (const k of d.sessions.keys()) this.emit('remove', { key: `${d.id}:${k}` });
        this.devicesById.delete(d.id);
        continue;
      }
      const online = age < this.offlineMs;
      if (online !== d.online) {
        d.online = online;
        this.emit('device', this._deviceInfo(d));
      }
    }
  }

  list() {
    const rows = [];
    for (const d of this.devicesById.values()) for (const s of d.sessions.values()) rows.push(this._row(d, s));
    return rows;
  }

  devices() {
    return [...this.devicesById.values()].map((d) => this._deviceInfo(d));
  }

  _deviceInfo(d) {
    return { id: d.id, developer: d.developer, device: d.device, online: d.online, lastSeenAt: d.lastSeenAt, sessions: d.sessions.size };
  }

  _row(d, s) {
    return {
      ...s,
      project: typeof s.project === 'string' && s.project ? s.project : '(unknown project)',
      key: `${d.id}:${s.key}`,
      sessionKey: s.key,
      parentKey: s.parentKey ? `${d.id}:${s.parentKey}` : null,
      developer: d.developer,
      device: d.device,
      deviceId: d.id,
      deviceOnline: d.online,
      deviceLastSeenAt: d.lastSeenAt,
    };
  }
}

module.exports = { HubState };
