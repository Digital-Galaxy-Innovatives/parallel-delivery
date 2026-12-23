'use strict';
const { EventEmitter } = require('node:events');
const { STATE_VERSION } = require('./persist');
const { validateProgress } = require('./progress');

/**
 * The latest state of every device's shared sessions and each project's story progress.
 * Saved to the state file on change (throttled) and restored at start with devices offline until
 * heard from. Who a device or project is comes from its token record, never from what it sends.
 * All timing uses the hub's own clock.
 * Emits 'session' (row), 'remove' ({ key }), 'device' (device info), 'progress' (entry), and 'progress-remove' ({ project }).
 */
class HubState extends EventEmitter {
  constructor({ now = Date.now, historyMs = 24 * 3600000, offlineMs = 180000 } = {}) {
    super();
    this.now = now;
    this.historyMs = historyMs;
    this.offlineMs = offlineMs;
    this.devicesById = new Map(); // id -> { id, developer, device, lastSeenAt, online, awaitingContact, sessions: Map<sessionKey, wire> }
    this.progressByProject = new Map(); // project -> { project, ...counts, workingBranchGreen, lastMergeAt, lastDeployAt, receivedAt }
  }

  ingest(dev, body) {
    const now = this.now();
    let d = this.devicesById.get(dev.id);
    const fresh = !d;
    if (!d) {
      d = { id: dev.id, developer: dev.developer, device: dev.device, lastSeenAt: now, online: true, awaitingContact: false, sessions: new Map() };
      this.devicesById.set(dev.id, d);
    }
    const cameBack = !d.online;
    Object.assign(d, { developer: dev.developer, device: dev.device, lastSeenAt: now, online: true, awaitingContact: false, sentAt: Number(body.sentAt) || null });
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
      // Restored devices stay offline until they report again, however recent lastSeenAt is.
      if (d.awaitingContact) continue;
      const online = age < this.offlineMs;
      if (online !== d.online) {
        d.online = online;
        this.emit('device', this._deviceInfo(d));
      }
    }
  }

  setProgress(project, data) {
    const entry = { project, ...data, receivedAt: this.now() };
    this.progressByProject.set(project, entry);
    this.emit('progress', { ...entry });
    return entry;
  }

  progress() {
    return [...this.progressByProject.values()].map((p) => ({ ...p }));
  }

  /** Drop progress rows for projects not in `allowedProjects`; emits 'progress-remove' for each and returns how many were dropped. */
  pruneProgress(allowedProjects) {
    let dropped = 0;
    for (const project of [...this.progressByProject.keys()]) {
      if (!allowedProjects.has(project)) {
        this.progressByProject.delete(project);
        this.emit('progress-remove', { project });
        dropped++;
      }
    }
    return dropped;
  }

  snapshot() {
    return {
      version: STATE_VERSION,
      devices: [...this.devicesById.values()].map((d) => ({
        id: d.id,
        developer: d.developer,
        device: d.device,
        lastSeenAt: d.lastSeenAt,
        sessions: [...d.sessions.values()],
      })),
      progress: this.progress(),
    };
  }

  restore(data, { allowedDeviceIds, allowedProjects } = {}) {
    if (!data || typeof data !== 'object' || data.version !== STATE_VERSION) return 0;
    const now = this.now();
    let dropped = 0;
    if (Array.isArray(data.devices)) {
      for (const rec of data.devices) {
        if (!rec || typeof rec.id !== 'string' || !rec.id) { dropped++; continue; }
        if (allowedDeviceIds && !allowedDeviceIds.has(rec.id)) { dropped++; continue; }
        if (typeof rec.lastSeenAt !== 'number' || !Number.isFinite(rec.lastSeenAt)) { dropped++; continue; }
        if (now - rec.lastSeenAt > this.historyMs) { dropped++; continue; }
        const sessions = new Map();
        if (Array.isArray(rec.sessions)) {
          for (const s of rec.sessions) {
            if (s && typeof s.key === 'string') sessions.set(s.key, s);
            else dropped++;
          }
        }
        this.devicesById.set(rec.id, {
          id: rec.id,
          developer: String(rec.developer || ''),
          device: String(rec.device || ''),
          lastSeenAt: rec.lastSeenAt,
          online: false,
          awaitingContact: true,
          sessions,
        });
      }
    }
    if (Array.isArray(data.progress)) {
      for (const p of data.progress) {
        if (!p || typeof p.project !== 'string' || !p.project) { dropped++; continue; }
        if (allowedProjects && !allowedProjects.has(p.project)) { dropped++; continue; }
        if (typeof p.receivedAt !== 'number' || !Number.isFinite(p.receivedAt)) { dropped++; continue; }
        const { project, receivedAt, ...rest } = p;
        const checked = validateProgress(rest);
        if (!checked.ok) { dropped++; continue; }
        this.progressByProject.set(project, { project, ...checked.value, receivedAt });
      }
    }
    return dropped;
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
