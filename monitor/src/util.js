'use strict';
const path = require('node:path');
const { fileURLToPath } = require('node:url');

// Transcripts contain whatever the agent saw: .env files, tokens, connection strings.
// Everything that leaves the parsers goes through redact() + clip().
const SECRET_RULES = [
  // key bodies have no hyphen runs, so branch names like feature/sk-24-matching-library survive
  [/\bsk-(?:ant-|proj-|live-|test-|svcacct-)?[A-Za-z0-9_]{20,}/g, '[redacted-key]'],
  [/\b[spr]k_(?:live|test)_[A-Za-z0-9]{16,}/g, '[redacted-key]'],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}/g, '[redacted-token]'],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}/g, '[redacted-token]'],
  [/\bAKIA[0-9A-Z]{16}\b/g, '[redacted-key]'],
  [/\bxox[baprs]-[A-Za-z0-9-]{10,}/g, '[redacted-token]'],
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, '[redacted-jwt]'],
  [/(\bBearer\s+)[A-Za-z0-9._~+/=-]{16,}/gi, '$1[redacted]'],
  [/\b((?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|amqps?):\/\/)[^\s:@/]+:[^\s@]+@/gi, '$1[redacted]@'],
  [
    /((?:password|passwd|pwd|secret|token|api[_-]?key|apikey|access[_-]?key|private[_-]?key|client[_-]?secret|auth)[A-Za-z0-9_]*["']?\s*[:=]\s*["']?)[^\s"',;)}\]]{4,}/gi,
    '$1[redacted]',
  ],
];

function redact(text) {
  let s = String(text ?? '');
  for (const [re, rep] of SECRET_RULES) s = s.replace(re, rep);
  return s;
}

/** Redact, collapse to a bounded length. Newlines are kept unless oneLine is set. */
function clip(text, max = 240, { oneLine = false } = {}) {
  let s = redact(text);
  if (oneLine) s = s.replace(/\s+/g, ' ').trim();
  else s = s.replace(/\r\n?/g, '\n').trim();
  return s.length > max ? s.slice(0, max - 1) + '…' : s;
}

const ANSI_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007]*\u0007/g;
function stripAnsi(s) {
  return String(s ?? '').replace(ANSI_RE, '');
}

/** FILETIME (100ns ticks since 1601) → epoch ms. Claude's registry stores procStart this way on Windows. */
function filetimeToMs(ft) {
  try {
    return Number(BigInt(ft) / 10000n) - 11644473600000;
  } catch {
    return null;
  }
}

/** Accepts plain paths and file:// URLs (Codex logs cwd as file:///C:/...). */
function toPath(p) {
  if (!p) return null;
  const s = String(p);
  if (s.startsWith('file://')) {
    try {
      return fileURLToPath(s);
    } catch {
      return s;
    }
  }
  return s;
}

function normPath(p) {
  const s = toPath(p);
  if (!s) return '';
  let n = path.resolve(s).replace(/\\/g, '/');
  if (process.platform === 'win32' || /^[A-Za-z]:\//.test(n)) n = n.toLowerCase();
  return n.replace(/\/+$/, '');
}

function shortPath(p, cwd) {
  const s = toPath(p);
  if (!s) return '';
  if (cwd) {
    const a = normPath(s);
    const b = normPath(cwd);
    if (a === b) return '.';
    if (a.startsWith(b + '/')) return String(s).slice(String(cwd).length).replace(/^[\\/]+/, '');
  }
  const parts = String(s).split(/[\\/]/).filter(Boolean);
  return parts.length > 3 ? '…/' + parts.slice(-3).join('/') : String(s);
}

function parseTs(v) {
  if (v == null) return null;
  if (typeof v === 'number') return v < 1e12 ? v * 1000 : v;
  const t = Date.parse(v);
  return Number.isNaN(t) ? null : t;
}

module.exports = { redact, clip, stripAnsi, filetimeToMs, toPath, normPath, shortPath, parseTs };
