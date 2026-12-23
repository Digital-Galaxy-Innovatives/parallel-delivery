'use strict';

const MAX_PROGRESS_BODY = 4096;
const MAX_COUNT = 1000000;
const COUNT_FIELDS = ['ready', 'inProgress', 'inReview', 'overlapping', 'needsDecision', 'needsAttention', 'done'];
const TIME_FIELDS = ['lastMergeAt', 'lastDeployAt'];
const ALL_FIELDS = [...COUNT_FIELDS, 'workingBranchGreen', ...TIME_FIELDS];
const FIELD_SET = new Set(ALL_FIELDS);

function isCount(v) {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= MAX_COUNT;
}

function isTimestampOrNull(v) {
  return v === null || (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0);
}

/** Validate an exact progress payload. Returns { ok: true, value } or { ok: false, error }. */
function validateProgress(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, error: 'progress body must be a JSON object' };
  }
  const keys = Object.keys(body);
  for (const k of keys) {
    if (!FIELD_SET.has(k)) return { ok: false, error: `unexpected field ${k}` };
  }
  for (const f of ALL_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(body, f)) return { ok: false, error: `missing field ${f}` };
  }
  const value = {};
  for (const f of COUNT_FIELDS) {
    if (!isCount(body[f])) return { ok: false, error: `${f} must be a whole number from 0 to ${MAX_COUNT}` };
    value[f] = body[f];
  }
  const g = body.workingBranchGreen;
  if (g !== true && g !== false && g !== null) {
    return { ok: false, error: 'workingBranchGreen must be true, false, or null' };
  }
  value.workingBranchGreen = g;
  for (const f of TIME_FIELDS) {
    if (!isTimestampOrNull(body[f])) return { ok: false, error: `${f} must be milliseconds since 1970 or null` };
    value[f] = body[f];
  }
  return { ok: true, value };
}

module.exports = { MAX_PROGRESS_BODY, MAX_COUNT, COUNT_FIELDS, TIME_FIELDS, ALL_FIELDS, validateProgress };
