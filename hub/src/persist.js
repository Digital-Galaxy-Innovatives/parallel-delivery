'use strict';
const fs = require('node:fs');

const STATE_VERSION = 1;
const SAVE_INTERVAL_MS = 5000;

/**
 * Write JSON atomically to a sibling temp file with mode 0600, then rename over `file`.
 * Unlinks the temp file on failure so partial writes are never left behind.
 */
function writeStateAtomic(file, data) {
  const tmp = `${file}.${process.pid}.${process.hrtime.bigint()}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(data), { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (e) {
    try {
      fs.unlinkSync(tmp);
    } catch {}
    throw e;
  }
}

/**
 * Read a saved hub state file. Missing returns null silently.
 * Corrupt JSON or another version warns once, renames it to `<file>.bad`, and returns null.
 */
function loadState(file, { warn = (msg) => console.error(msg) } = {}) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    warn(`Cannot read state file ${file}: ${e.message}`);
    try {
      fs.renameSync(file, `${file}.bad`);
    } catch {}
    return null;
  }
  let data;
  try {
    data = JSON.parse(raw);
  } catch (e) {
    warn(`Corrupt state file ${file}; keeping as ${file}.bad and starting empty: ${e.message}`);
    try {
      fs.renameSync(file, `${file}.bad`);
    } catch {}
    return null;
  }
  const valid =
    data !== null &&
    typeof data === 'object' &&
    !Array.isArray(data) &&
    data.version === STATE_VERSION &&
    Array.isArray(data.devices) &&
    Array.isArray(data.progress);
  if (!valid) {
    const why = data && typeof data === 'object' && data.version !== STATE_VERSION ? `unsupported version ${data.version}` : 'unexpected shape';
    warn(`Unusable state file ${file} (${why}); keeping as ${file}.bad and starting empty.`);
    try {
      fs.renameSync(file, `${file}.bad`);
    } catch {}
    return null;
  }
  return data;
}

/**
 * Writes hub state on change, at most once every `intervalMs`, and once more on stop().
 * A failed write is reported once on stderr and the hub carries on.
 */
class StateSaver {
  constructor({ file, state, intervalMs = SAVE_INTERVAL_MS, now = () => performance.now(), warn = (msg) => console.error(msg), write = writeStateAtomic }) {
    this.file = file;
    this.state = state;
    this.intervalMs = intervalMs;
    this.now = now;
    this.warn = warn;
    this.write = write;
    this.lastWriteAt = null;
    this.dirty = false;
    this.timer = null;
    this.warned = false;
    this.listening = false;
    this.stopped = false;
    this._onChange = () => this.markDirty();
  }

  start() {
    if (this.listening) return;
    this.stopped = false;
    this.listening = true;
    for (const ev of ['session', 'remove', 'device', 'progress']) this.state.on(ev, this._onChange);
  }

  markDirty() {
    this.dirty = true;
    if (this.timer) return;
    const elapsed = this.lastWriteAt === null ? Infinity : this.now() - this.lastWriteAt;
    if (elapsed >= this.intervalMs) {
      this._write();
      return;
    }
    this._schedule(this.intervalMs - elapsed);
  }

  flush({ force = false, retry = true } = {}) {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (!this.dirty && !force) return false;
    return this._write({ retry });
  }

  stop() {
    this.stopped = true;
    if (this.listening) {
      this.listening = false;
      for (const ev of ['session', 'remove', 'device', 'progress']) this.state.off(ev, this._onChange);
    }
    this.flush({ force: true, retry: false });
  }

  _schedule(delay) {
    if (this.timer || !this.dirty || this.stopped) return;
    const ms = Math.min(this.intervalMs, Math.max(0, delay));
    this.timer = setTimeout(() => {
      this.timer = null;
      if (this.dirty) this._write();
    }, ms);
    this.timer.unref?.();
  }

  _write({ retry = true } = {}) {
    try {
      this.write(this.file, this.state.snapshot());
      this.dirty = false;
      this.warned = false;
      this.lastWriteAt = this.now();
      return true;
    } catch (e) {
      this.lastWriteAt = this.now();
      if (!this.warned) {
        this.warned = true;
        this.warn(`Cannot write state file ${this.file}: ${e.message}`);
      }
      if (retry && !this.stopped) this._schedule(this.intervalMs);
      return false;
    }
  }
}

module.exports = { STATE_VERSION, SAVE_INTERVAL_MS, writeStateAtomic, loadState, StateSaver };
