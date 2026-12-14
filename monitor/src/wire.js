'use strict';
const { redact, clip } = require('./util');

/**
 * What a session looks like when it goes to a team hub: an explicit allow-list built from the
 * session summary. A field that is not named here is not sent, so a field added to the summary
 * later stays on the machine until someone adds it here on purpose.
 */
const WIRE_KEYS = [
  'key', 'agent', 'name', 'task', 'status', 'statusReason', 'blocked', 'project', 'worktree', 'branch', 'detached',
  'model', 'kind', 'headless', 'subagent', 'parentKey', 'startedAt', 'lastActivityAt', 'activity', 'plan',
  'milestones', 'lastTest', 'blockers', 'tokens', 'background',
];
const CAPS = { planItems: 30, milestones: 6, blockers: 6, text: 240 };
const FINISHED = /^(completed|ended|failed|interrupted)$/;
const TOKEN_COUNTS = ['input', 'output', 'cacheRead', 'contextUsed', 'contextWindow'];
const CLAUDE_QUOTA_MESSAGE = /^you(?:['’]ve| have) hit your .*\blimit\b/i;

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const bool = (v) => !!v;

function toWire(sum, { scrub, hashKey, project }) {
  const t = (v) => (v == null ? null : clip(scrub(redact(String(v))), CAPS.text, { oneLine: true }));
  const plan = sum.plan || {};
  const act = sum.activity || {};
  const lt = sum.lastTest;
  const bg = sum.background || {};
  const tokens = {};
  for (const k of TOKEN_COUNTS) if (num(sum.tokens?.[k]) != null) tokens[k] = sum.tokens[k];
  return {
    key: hashKey(sum.key),
    agent: t(sum.agent),
    name: t(sum.name),
    task: t(sum.task),
    status: t(sum.status),
    statusReason: t(sum.statusReason),
    blocked: bool(sum.blocked),
    project,
    worktree: t(sum.worktree),
    branch: t(sum.branch),
    detached: bool(sum.detached),
    model: t(sum.model),
    kind: t(sum.kind),
    headless: bool(sum.headless),
    subagent: sum.subagent ? { type: t(sum.subagent.type), background: bool(sum.subagent.background), finished: bool(sum.subagent.finished) } : null,
    parentKey: sum.parentKey ? hashKey(sum.parentKey) : null,
    startedAt: num(sum.startedAt),
    lastActivityAt: num(sum.lastActivityAt),
    activity: {
      kind: t(act.kind),
      text: sum.agent === 'claude' && act.kind === 'message' && CLAUDE_QUOTA_MESSAGE.test(act.text) ? null : t(act.text),
      inFlight: num(act.inFlight) || 0,
    },
    plan: {
      total: num(plan.total) || 0,
      done: num(plan.done) || 0,
      active: t(plan.active),
      items: (plan.items || []).slice(0, CAPS.planItems).map((i) => ({ content: t(i.content), status: t(i.status) })),
    },
    milestones: (sum.milestones || []).slice(-CAPS.milestones).map((m) => ({ ts: num(m.ts), kind: t(m.kind), text: t(m.text) })),
    lastTest: lt
      ? { ts: num(lt.ts), kind: t(lt.kind), command: t(lt.command), status: t(lt.status), passed: num(lt.passed), failed: num(lt.failed), total: num(lt.total), summary: t(lt.summary) }
      : null,
    blockers: (sum.blockers || []).slice(-CAPS.blockers).map((b) => ({ ts: num(b.ts), kind: t(b.kind), severity: t(b.severity), text: t(b.text), open: bool(b.open) })),
    tokens,
    background: { running: num(bg.running) || 0, failed: num(bg.failed) || 0, recentFailed: num(bg.recentFailed) || 0, total: num(bg.total) || 0 },
  };
}

/**
 * Keep a snapshot under maxBytes of JSON: leave out the oldest finished sessions first, then the
 * oldest of the rest. `truncated` tells the hub not to treat what is missing as removed.
 */
function fitSnapshot(sessions, maxBytes) {
  const size = (s) => Buffer.byteLength(JSON.stringify(s)) + 1;
  let total = 2 + sessions.reduce((n, s) => n + size(s), 0);
  if (total <= maxBytes) return { sessions, truncated: false };
  const order = sessions
    .map((s, i) => ({ s, i }))
    .sort((a, b) => Number(FINISHED.test(b.s.status)) - Number(FINISHED.test(a.s.status)) || (a.s.lastActivityAt || 0) - (b.s.lastActivityAt || 0));
  const dropped = new Set();
  for (const { s, i } of order) {
    if (total <= maxBytes) break;
    dropped.add(i);
    total -= size(s);
  }
  return { sessions: sessions.filter((_, i) => !dropped.has(i)), truncated: true };
}

module.exports = { toWire, fitSnapshot, WIRE_KEYS, CAPS };
