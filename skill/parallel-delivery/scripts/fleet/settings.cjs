'use strict';
// delivery.yml, read as the shell scripts read it: the first "key: value" line at the start of a line.

const TEXT_KEYS = ['coordinator_agent', 'working_branch', 'release_branch', 'merge_working_branch_by', 'branch_pattern', 'deploy_command',
  'health_url', 'team_hub'];
// Every setting parse() reads; labels/x is the name x under labels:.
const KEYS = [...TEXT_KEYS, 'fleet', 'agents', 'fleet_max_attempts', 'fleet_max_review_rounds', 'fleet_card_days',
  'fleet_job_timeout_minutes', 'overlap_ignore', 'labels', 'labels/agent_ready', 'labels/needs_decision', 'labels/human_only'];

// The lines of delivery.yml without the byte order mark some Windows editors save: it would hide the key on the first line.
const linesOf = (text) => String(text ?? '').replace(/^\uFEFF/, '').split(/\r\n?|\n/);

// Names each line that has one of these keys in other letter case or with a space before the colon. A setting is read as
// "key:" exactly, so such a line would be passed over without a word. The same words and rules as in the shell scripts.
function misspelt(text, keys) {
  const right = new Map(keys.map((k) => [k.toLowerCase(), k]));
  const found = [];
  let inside = false;
  linesOf(text).forEach((line, i) => {
    if (/^[^ \t#]/.test(line)) inside = /^labels[ \t]*:/i.test(line);
    const under = /^[ \t]/.test(line) ? 'labels/' : '';
    const key = /^[ \t]*([A-Za-z0-9_.-]+[ \t]*):/.exec(line)?.[1];
    if (key === undefined || (under && !inside)) return;
    const want = right.get(under + key.trimEnd().toLowerCase());
    if (want === undefined || under + key === want) return;
    found.push(`delivery.yml line ${i + 1}: '${key}:' is not read. Write '${want.slice(under.length)}:', in this letter case and with no space before the colon.`);
  });
  return found;
}

function value(lines, key) {
  const line = lines.find((l) => l.startsWith(`${key}:`));
  if (line === undefined) return '';
  return line.slice(key.length + 1).trimStart().replace(/^#.*$/, '').replace(/\s+#.*$/, '').trimEnd();
}

// "tool" or "tool:model".
function agent(text) {
  const at = text.indexOf(':');
  return at < 0 ? { tool: text, model: null } : { tool: text.slice(0, at).trim(), model: text.slice(at + 1).trim() || null };
}

// The lines of a nested section, as preflight reads it: it ends at the next line that is neither indented nor a comment.
function section(lines, name) {
  const at = lines.findIndex((l) => l.startsWith(`${name}:`));
  if (at < 0) return [];
  const rest = lines.slice(at + 1);
  const end = rest.findIndex((l) => /^[^\s#]/.test(l));
  return rest.slice(0, end < 0 ? rest.length : end).map((l) => l.trimStart());
}

// The labels delivery.yml may rename, in lower case since GitHub ignores case. The default names that hold a story
// back always do so.
function labelNames(lines) {
  const nested = section(lines, 'labels');
  const name = (key, fallback) => (value(nested, key) || fallback).toLowerCase();
  const also = (key, fallback) => [...new Set([fallback, name(key, fallback)])];
  return { ready: name('agent_ready', 'agent-ready'), decision: also('needs_decision', 'needs-decision'), person: also('human_only', 'human-only') };
}

function parse(text) {
  const lines = linesOf(text);
  const get = (key) => value(lines, key);
  const number = (key, fallback) => (/^\d+$/.test(get(key)) ? Number(get(key)) : fallback);
  const cfg = Object.fromEntries(TEXT_KEYS.map((k) => [k, get(k)]));
  return {
    ...cfg,
    labels: labelNames(lines),
    fleet: get('fleet') || 'off',
    agents: get('agents').split(',').map((a) => a.trim()).filter(Boolean).map(agent),
    coordinator: cfg.coordinator_agent ? agent(cfg.coordinator_agent) : null,
    maxAttempts: number('fleet_max_attempts', 2),
    maxRounds: number('fleet_max_review_rounds', 2),
    cardDays: number('fleet_card_days', 14),
    jobTimeout: number('fleet_job_timeout_minutes', 120),
    overlapIgnore: (get('overlap_ignore') || 'CHANGELOG.md').split(/\s+/),
  };
}

module.exports = { KEYS, linesOf, misspelt, parse, value };
