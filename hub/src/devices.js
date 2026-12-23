'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const sha = (t) => crypto.createHash('sha256').update(String(t)).digest('hex');

function isValidRecord(r) {
  if (!r || typeof r !== 'object' || Array.isArray(r)) return false;
  if (typeof r.id !== 'string' || !r.id) return false;
  if (typeof r.tokenHash !== 'string' || !r.tokenHash) return false;
  if (r.kind === 'progress') return typeof r.project === 'string' && r.project.length > 0;
  if (r.kind !== undefined && r.kind !== 'device') return false;
  return typeof r.developer === 'string' && r.developer.length > 0 && typeof r.device === 'string' && r.device.length > 0;
}

/**
 * The devices and project progress reporters allowed to post to this hub. Each record holds a
 * fixed random id, the names the hub shows, and a hash of its token. The token itself is shown
 * once, by add() or addProgress(), and never stored.
 */
class DeviceRegistry {
  constructor(file, opts = {}) {
    this.file = file;
    this._getuid = 'getuid' in opts ? opts.getuid : process.getuid;
    this._lstat = opts.lstat || fs.lstatSync;
    this._fchown = opts.fchown || fs.fchownSync;
    this.records = [];
    let raw;
    try {
      raw = fs.readFileSync(file, 'utf8');
    } catch (e) {
      if (e.code === 'ENOENT') return;
      throw new Error(`Cannot read ${file}: ${e.message}`);
    }
    let data;
    try {
      data = JSON.parse(raw);
    } catch (e) {
      throw new Error(`Cannot read ${file}: ${e.message}`);
    }
    if (!data || typeof data !== 'object' || Array.isArray(data) || !Array.isArray(data.devices)) {
      throw new Error(`Cannot read ${file}: expected an object with a "devices" array`);
    }
    if (!data.devices.every(isValidRecord)) {
      throw new Error(`Cannot read ${file}: invalid entry in "devices"`);
    }
    this.records = data.devices;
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
    const devName = String(device);
    const lower = devName.toLowerCase();
    if (this.records.some((r) => (r.kind === 'progress' ? r.project.toLowerCase() === lower : r.device === devName))) {
      throw new Error(`a device or progress token named ${devName} exists`);
    }
    const token = crypto.randomBytes(32).toString('base64url');
    this.records.push({ id: crypto.randomBytes(8).toString('hex'), developer: String(developer), device: devName, tokenHash: sha(token), createdAt: Date.now() });
    this._save();
    return token;
  }

  /** Register a project progress token; returns its token, which is not stored and cannot be shown again. */
  addProgress(project) {
    const name = typeof project === 'string' ? project.trim().toLowerCase() : '';
    if (!name) throw new Error('add-progress needs a project name');
    if (this.records.some((r) => (r.kind === 'progress' ? r.project.toLowerCase() === name : r.device.toLowerCase() === name))) {
      throw new Error(`a device or progress token named ${name} exists`);
    }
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
    const tmp = `${this.file}.${process.pid}.${crypto.randomBytes(8).toString('hex')}.tmp`;
    let fd = null;
    let created = false;
    try {
      fd = fs.openSync(tmp, 'wx', 0o600);
      created = true;
      fs.writeFileSync(fd, JSON.stringify({ devices: this.records }, null, 2));
      if (typeof this._getuid === 'function' && this._getuid() === 0) {
        let st;
        try {
          st = this._lstat(this.file);
          if (!st.isFile()) {
            throw new Error(`Cannot save ${this.file}: not a regular file`);
          }
        } catch (e) {
          if (e.code === 'ENOENT') st = this._lstat(path.dirname(this.file));
          else throw e;
        }
        try {
          this._fchown(fd, st.uid, st.gid);
        } catch (e) {
          throw new Error(`Cannot set owner of ${tmp}: ${e.message}`);
        }
      }
      fs.closeSync(fd);
      fd = null;
      fs.renameSync(tmp, this.file);
    } catch (e) {
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch {}
      }
      if (created) {
        try {
          fs.unlinkSync(tmp);
        } catch {}
      }
      throw e;
    }
  }
}

module.exports = { DeviceRegistry };
