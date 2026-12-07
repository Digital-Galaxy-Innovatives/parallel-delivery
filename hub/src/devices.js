'use strict';
const fs = require('node:fs');
const crypto = require('node:crypto');

const sha = (t) => crypto.createHash('sha256').update(String(t)).digest('hex');

/**
 * The devices allowed to report to this hub. Each record: a fixed random id, the developer and
 * device names the hub shows, and a hash of the device's token. The token itself is shown once,
 * by add(), and never stored. This file is the only one the hub writes.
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
    return this.records.map(({ id, developer, device, createdAt }) => ({ id, developer, device, createdAt }));
  }

  /** Register a device; returns its token, which is not stored and cannot be shown again. */
  add(developer, device) {
    if (!developer || !device) throw new Error('add-device needs a developer and a device name');
    if (this.records.some((r) => r.device === device)) throw new Error(`a device named ${device} exists`);
    const token = crypto.randomBytes(32).toString('base64url');
    this.records.push({ id: crypto.randomBytes(8).toString('hex'), developer: String(developer), device: String(device), tokenHash: sha(token), createdAt: Date.now() });
    this._save();
    return token;
  }

  revoke(device) {
    const n = this.records.length;
    this.records = this.records.filter((r) => r.device !== device);
    if (this.records.length === n) return false;
    this._save();
    return true;
  }

  /** The device a token belongs to, or null. Compared in constant time. */
  verify(token) {
    if (!token) return null;
    const h = Buffer.from(sha(token), 'hex');
    for (const r of this.records) {
      const want = Buffer.from(r.tokenHash, 'hex');
      if (want.length === h.length && crypto.timingSafeEqual(want, h)) return { id: r.id, developer: r.developer, device: r.device };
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
