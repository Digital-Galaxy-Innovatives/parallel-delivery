'use strict';
const path = require('node:path');
const { fileURLToPath } = require('node:url');

// Transcripts contain whatever the agent saw: .env files, tokens, connection strings.
// Everything that leaves the parsers goes through redact() + clip().
// Best effort: common key formats and the usual ways a secret is passed. Rules run in order and each
// skips text an earlier rule already replaced, so redact() can run twice on the same text.
const SECRET_NAME =
  'password|passwd|pwd|secret|token|api[_-]?key|apikey|access[_-]?key|private[_-]?key|client[_-]?secret|auth';
// As a flag name, a bare "auth" would also catch --author.
const FLAG_NAME = SECRET_NAME.replace(/\|auth$/, '|auth[_-]?token');
// A value already replaced, alone or after its Authorization scheme, is not replaced again.
const DONE = '(?!\\[redacted|(?:Basic|Bearer|Token|Digest|Negotiate)\\s+\\[redacted)';
const SECRET_RULES = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, '[redacted-private-key]'],
  // these keys' bodies contain hyphens (sk-ant-api03-…, sk-proj-…): with a digit, so most branch names survive
  [/\bsk-(?:ant|proj|svcacct|admin|or-v1)-(?=[A-Za-z0-9_-]*[0-9])[A-Za-z0-9_-]{20,}/g, '[redacted-key]'],
  // other sk- keys have no hyphen in their body, so branch names like feature/sk-24-matching-library survive
  [/\bsk-(?:live-|test-)?[A-Za-z0-9_]{20,}/g, '[redacted-key]'],
  [/\b[spr]k_(?:live|test)_[A-Za-z0-9]{16,}/g, '[redacted-key]'],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}/g, '[redacted-token]'],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}/g, '[redacted-token]'],
  [/\bglpat-[A-Za-z0-9_-]{20,}/g, '[redacted-token]'],
  [/\bnpm_[A-Za-z0-9]{36}\b/g, '[redacted-token]'],
  [/\bhf_[A-Za-z0-9]{30,}/g, '[redacted-token]'],
  [/\bAIza[0-9A-Za-z_-]{35}/g, '[redacted-key]'],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, '[redacted-key]'],
  [/\bxox[abeprs]-[A-Za-z0-9-]{10,}/g, '[redacted-token]'],
  [/\bhttps:\/\/hooks\.slack\.com\/(?:services|workflows|triggers)\/[A-Za-z0-9/_-]+/g, '[redacted-webhook]'],
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, '[redacted-jwt]'],
  // Authorization: Basic <b64> / Bearer <token> / <token>: the scheme stays, the credential goes
  [
    /(\bAuthorization["']?\s*[:=]\s*["']?(?:(?:Basic|Bearer|Token|Digest|Negotiate)\s+)?)(?!\[redacted)[^\s"',;]+/gi,
    '$1[redacted]',
  ],
  [/(\bBearer\s+)(?!\[redacted)[A-Za-z0-9._~+/=-]{16,}/gi, '$1[redacted]'],
  // user:password@ in any URL (postgres://, https://, redis://, …)
  [/\b([a-z][a-z0-9+.-]*:\/\/)[^\s:@/]+:[^\s@]+@/gi, '$1[redacted]@'],
  // curl -u user:password, --user user:password
  [/(\s(?:-u|--user)[\s=]*["']?)(?!\[redacted)[^\s"':]+:[^\s"']+/g, '$1[redacted]'],
  // mysql -pPASSWORD (the password is glued to the flag)
  [/(\bmysql(?:dump|admin)?\b[^\n|;&]*?\s-p)(?!\[redacted)[^\s-][^\s]*/g, '$1[redacted]'],
  // a secret passed as a flag value: --password hunter2, --api-key=…, --with-token X
  [
    new RegExp(`(\\s--?(?:with-)?(?:${FLAG_NAME})[A-Za-z0-9_-]*(?:\\s+|=)["']?)(?!\\[redacted)[^\\s"']+`, 'gi'),
    '$1[redacted]',
  ],
  // NAME=value, "name": "value", name: value
  [
    new RegExp(`((?:${SECRET_NAME})[A-Za-z0-9_]*["']?\\s*[:=]\\s*["']?)${DONE}[^\\s"',;)}\\]]{4,}`, 'gi'),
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
