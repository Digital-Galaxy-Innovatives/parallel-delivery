'use strict';
const fs = require('node:fs');
const crypto = require('node:crypto');

const sha = (t) => crypto.createHash('sha256').update(String(t)).digest('hex');

/**
 * The devices and project progress reporters allowed to post to this hub. Each record holds a
 * fixed random id, the names the hub shows, and a hash of its token. The token itself is shown
 * once, by add() or addProgress(), and never stored.
 */
class DeviceRegistry {
  constructor(file) {
    this.file = file;
    this.records = [];
    try {
      this.records = JSON.parse(fs.readFileSync(file, 'utf8')).devices || [];
    } catch (e) {
      if (e.code !== 'ENOENT') throw new Error(`Cannot read ${file}: ${e.message}`);
    }
  }

  list() {
    return this.records.map((r) =>
      r.kind === 'progress'
        ? { id: r.id, kind: 'progress', project: r.project, createdAt: r.createdAt }
        : { id: r.id, kind: 'device', developer: r.developer, device: r.device, createdAt: r.createdAt },
    );
  }

  /** Register a device; returns its token, which is not stored and cannot be shown again. */
  add(developer, device) {
    if (!developer || !device) throw new Error('add-device needs a developer and a device name');
    if (this.records.some((r) => (r.kind === 'progress' ? r.project === device : r.device === device))) throw new Error(`a device named ${device} exists`);
    const token = crypto.randomBytes(32).toString('base64url');
    this.records.push({ id: crypto.randomBytes(8).toString('hex'), developer: String(developer), device: String(device), tokenHash: sha(token), createdAt: Date.now() });
    this._save();
    return token;
  }

  /** Register a project progress token; returns its token, which is not stored and cannot be shown again. */
  addProgress(project) {
    const name = typeof project === 'string' ? project.trim().toLowerCase() : '';
    if (!name) throw new Error('add-progress needs a project name');
    if (this.records.some((r) => (r.kind === 'progress' ? r.project.toLowerCase() === name : r.device === name))) throw new Error(`a device or progress token named ${name} exists`);
    const token = crypto.randomBytes(32).toString('base64url');
    this.records.push({ id: crypto.randomBytes(8).toString('hex'), kind: 'progress', project: name, tokenHash: sha(token), createdAt: Date.now() });
    this._save();
    return token;
  }

  revoke(name) {
    const n = this.records.length;
    const lower = typeof name === 'string' ? name.toLowerCase() : '';
    this.records = this.records.filter((r) => (r.kind === 'progress' ? r.project.toLowerCase() !== lower : r.device !== name));
    if (this.records.length === n) return false;
    this._save();
    return true;
  }

  /** The device or progress record a token belongs to, or null. Compared in constant time. */
  verify(token) {
    if (!token) return null;
    const h = Buffer.from(sha(token), 'hex');
    for (const r of this.records) {
      if (typeof r.tokenHash !== 'string') continue;
      const want = Buffer.from(r.tokenHash, 'hex');
      if (want.length === h.length && crypto.timingSafeEqual(want, h)) {
        if (r.kind === 'progress') return { id: r.id, kind: 'progress', project: r.project };
        return { id: r.id, kind: 'device', developer: r.developer, device: r.device };
      }
    }
    return null;
  }

  _save() {
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ devices: this.records }, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }
}

module.exports = { DeviceRegistry };
