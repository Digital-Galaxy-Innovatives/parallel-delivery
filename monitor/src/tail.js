'use strict';
const fs = require('node:fs');

/**
 * Incremental JSONL reader. Strictly read-only: opens with 'r', never writes, never locks.
 *
 *  - remembers a byte offset and keeps an unterminated last line (as bytes, so multibyte
 *    characters split across reads survive) for the next pass
 *  - first look at a huge file reads only a head window (for the first prompt / metadata)
 *    plus a tail window, instead of the whole transcript
 *  - detects truncation/rotation (size < offset) and starts over
 */
class Tailer {
  constructor(file, opts = {}) {
    this.file = file;
    // byte positions must be integers (a config of initialWindowMB: 0.5 is legitimate)
    const int = (v, d) => Math.max(1, Math.floor(Number.isFinite(v) ? v : d));
    this.initialWindow = int(opts.initialWindow, 8 * 1024 * 1024);
    this.headBytes = int(opts.headBytes, 256 * 1024);
    this.maxChunk = int(opts.maxChunk, 16 * 1024 * 1024);
    this.maxLine = int(opts.maxLine, 4 * 1024 * 1024);
    this.offset = 0;
    this.pending = Buffer.alloc(0);
    this.started = false;
    this.size = 0;
    this.mtimeMs = 0;
  }

  _read(start, end) {
    const len = end - start;
    if (len <= 0) return Buffer.alloc(0);
    const fd = fs.openSync(this.file, 'r');
    try {
      const buf = Buffer.allocUnsafe(len);
      let got = 0;
      while (got < len) {
        const n = fs.readSync(fd, buf, got, len - got, start + got);
        if (n <= 0) break;
        got += n;
      }
      return got === len ? buf : buf.subarray(0, got);
    } finally {
      fs.closeSync(fd);
    }
  }

  _split(buf, dropFirstPartial = false) {
    const lines = [];
    let from = 0;
    if (dropFirstPartial) {
      const nl = buf.indexOf(10);
      if (nl === -1) return { lines, rest: Buffer.alloc(0) };
      from = nl + 1;
    }
    for (;;) {
      const nl = buf.indexOf(10, from);
      if (nl === -1) break;
      if (nl - from <= this.maxLine) {
        const s = buf.toString('utf8', from, nl).replace(/\r$/, '');
        if (s) lines.push(s);
      }
      from = nl + 1;
    }
    return { lines, rest: buf.subarray(from) };
  }

  /** Search the skipped prefix backwards without replaying old records into session state. */
  findLast(end, parse) {
    const scanStart = Math.max(0, end - 4 * 1024 * 1024);
    let suffix = Buffer.alloc(0);
    let terminated = false;
    while (end > scanStart) {
      const start = Math.max(scanStart, end - this.headBytes);
      const chunk = this._read(start, end);
      const bytes = suffix.length ? Buffer.concat([chunk, suffix]) : chunk;
      let stop = bytes.length;
      for (;;) {
        const before = Math.min(stop, chunk.length) - 1;
        const newline = before < 0 ? -1 : bytes.lastIndexOf(10, before);
        if (newline < 0 && start > 0) {
          if (terminated) suffix = bytes.subarray(0, Math.min(stop, this.maxLine + 1));
          break;
        }
        const length = stop - newline - 1;
        if (terminated && length > 0 && length <= this.maxLine) {
          const value = parse(bytes.toString('utf8', newline + 1, stop));
          if (value) return value;
        }
        if (newline < 0) break;
        terminated = true;
        stop = newline;
      }
      end = start;
    }
    return null;
  }

  /**
   * @returns {{lines:string[], head:string[], reset:boolean, skippedBytes:number, historyEnd?:number, size:number, mtimeMs:number, missing:boolean}}
   */
  poll() {
    const out = { lines: [], head: [], reset: false, skippedBytes: 0, size: this.size, mtimeMs: this.mtimeMs, missing: false };
    let st;
    try {
      st = fs.statSync(this.file);
    } catch {
      out.missing = true;
      return out;
    }
    out.size = this.size = st.size;
    out.mtimeMs = this.mtimeMs = st.mtimeMs;

    if (!this.started) {
      this.started = true;
      // Head and tail windows must not overlap, or the overlap would be applied twice.
      if (st.size > this.initialWindow + this.headBytes) {
        const head = this._split(this._read(0, Math.min(this.headBytes, st.size)));
        out.head = head.lines;
        this.offset = st.size - this.initialWindow;
        out.skippedBytes = this.offset;
        // discard the (probably partial) first line of the tail window
        const chunk = this._read(this.offset, st.size);
        const newline = chunk.indexOf(10);
        out.historyEnd = this.offset + (newline < 0 ? chunk.length : newline + 1);
        const { lines, rest } = this._split(chunk, true);
        out.lines = lines;
        this.pending = Buffer.from(rest);
        this.offset = st.size;
        return out;
      }
    } else if (st.size < this.offset) {
      out.reset = true;
      this.offset = 0;
      this.pending = Buffer.alloc(0);
    }

    if (st.size === this.offset) return out;
    const end = Math.min(st.size, this.offset + this.maxChunk);
    const chunk = this._read(this.offset, end);
    this.offset += chunk.length;
    const buf = this.pending.length ? Buffer.concat([this.pending, chunk]) : chunk;
    const { lines, rest } = this._split(buf);
    out.lines = lines;
    this.pending = Buffer.from(rest.length > this.maxLine ? Buffer.alloc(0) : rest);
    return out;
  }
}

module.exports = { Tailer };
