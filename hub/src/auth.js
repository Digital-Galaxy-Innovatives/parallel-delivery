'use strict';
const crypto = require('node:crypto');

/** The team's one viewer password, kept in the hub config as `scrypt$<salt>$<hash>`. */
function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  return `scrypt$${salt.toString('hex')}$${crypto.scryptSync(String(pw), salt, 32).toString('hex')}`;
}

function checkPassword(pw, stored) {
  const m = /^scrypt\$([0-9a-f]+)\$([0-9a-f]+)$/.exec(String(stored || ''));
  if (!m) return false;
  const want = Buffer.from(m[2], 'hex');
  const got = crypto.scryptSync(String(pw), Buffer.from(m[1], 'hex'), want.length);
  return crypto.timingSafeEqual(want, got);
}

/** Signed-in viewers: random cookie ids in memory, each with an expiry. A restart signs everyone out. */
class ViewerSessions {
  constructor({ now = Date.now, ttlMs = 12 * 3600000 } = {}) {
    this.now = now;
    this.ttlMs = ttlMs;
    this.map = new Map();
  }

  create() {
    const id = crypto.randomBytes(24).toString('base64url');
    this.map.set(id, this.now() + this.ttlMs);
    return id;
  }

  valid(id) {
    const exp = id && this.map.get(id);
    if (!exp) return false;
    if (exp < this.now()) {
      this.map.delete(id);
      return false;
    }
    return true;
  }

  end(id) {
    this.map.delete(id);
  }
}

module.exports = { hashPassword, checkPassword, ViewerSessions };
