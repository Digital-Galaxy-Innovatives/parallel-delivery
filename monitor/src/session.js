'use strict';
const { PlanTracker } = require('./plan');
const { classifyCommand, parseTestOutput } = require('./testparse');
const { clip } = require('./util');

const CAPS = { timeline: 150, milestones: 100, tests: 30, blockers: 30, pending: 200, files: 200, background: 100 };

// Tools that finish instantly when allowed; if one stays unanswered it is most likely waiting for approval.
const QUICK_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'Read', 'Glob', 'Grep', 'NotebookEdit', 'LS']);
// Tools whose whole point is to wait for the human.
const QUESTION_TOOLS = /^(AskUserQuestion|ExitPlanMode|request_user_input\w*|ask_user\w*)$/i;

const PERMISSION_RE = /access is denied|permission denied|EACCES|EPERM|operation not permitted|doesn't want to proceed|user rejected|was denied|requires approval|not allowed to|blocked by (?:policy|hook)/i;
const RATE_LIMIT_RE = /rate.?limit|usage limit|quota exceeded|too many requests|overloaded|\b429\b/i;

class SessionState {
  constructor(agent, id) {
    this.agent = agent;
    this.id = id;
    this.key = `${agent}:${id}`;
    // identity
    this.pid = null;
    this.pidConfidence = null; // 'exact' | 'best-effort' | null
    this.alive = null; // true | false | null (unknown)
    this.name = null;
    this.task = null;
    this.lastPrompt = null;
    this.cwd = null;
    this.logBranch = null;
    this.model = null;
    this.version = null;
    this.kind = null; // interactive | headless | ...
    this.entrypoint = null;
    this.permissionMode = null;
    this.headless = false;
    this.file = null;
    this.subagent = null; // {parentId, agentId, workflow, type, background, finished, depth} for a Claude subagent
    this.parentKey = null;
    // timing
    this.startedAt = null;
    this.lastActivityAt = null;
    this.fileMtime = null;
    this.endedAt = null;
    // turn state
    this.turnOpen = false;
    this.turnEnd = null; // 'completed' | 'failed' | 'aborted'
    this.finalMessage = null;
    this.lastAssistantText = null;
    this.registryStatus = null;
    this.registryUpdatedAt = null;
    // derived
    this.activity = { text: '', kind: 'none', ts: null };
    this.plan = new PlanTracker();
    this.milestones = [];
    this.tests = [];
    this.blockers = [];
    this.limitReading = null;
    this.limitHits = [];
    this.timeline = [];
    this.files = new Set();
    this.counts = { tools: 0, errors: 0, turns: 0 };
    this.consecutiveErrors = 0;
    this.tokens = { input: 0, output: 0, cacheRead: 0, contextUsed: null, contextWindow: null, rateUsedPct: null };
    this.rateUsedPctAt = null;
    this.pending = new Map();
    this.background = new Map(); // task id -> background shell command or Monitor watch (see bgStart)
    this.skippedBytes = 0;
    this.ready = false;
  }

  timelineAdd(ts, kind, text) {
    this.timeline.push({ ts, kind, text: clip(text, 300, { oneLine: true }) });
    if (this.timeline.length > CAPS.timeline) this.timeline.splice(0, this.timeline.length - CAPS.timeline);
  }

  milestone(ts, kind, text) {
    const t = clip(text, 200, { oneLine: true });
    const last = this.milestones[this.milestones.length - 1];
    if (last && last.kind === kind && last.text === t) return;
    this.milestones.push({ ts, kind, text: t });
    if (this.milestones.length > CAPS.milestones) this.milestones.splice(0, this.milestones.length - CAPS.milestones);
  }

  setActivity(ts, kind, text) {
    this.activity = { ts, kind, text: clip(text, 200, { oneLine: true }) };
  }

  /**
   * After the head window of a huge transcript only identity (task, name, cwd, model…) is trusted: the
   * records in between were skipped, so any tool call, plan or blocker seen in the head may have been
   * resolved off-screen. Drop the dynamic state before applying the tail.
   */
  resetDynamic() {
    this.pending.clear();
    this.background = new Map();
    this.blockers = [];
    this.tests = [];
    this.milestones = this.milestones.filter((m) => m.kind === 'start' || m.kind === 'session');
    this.timeline = [];
    this.plan = new PlanTracker();
    this.files = new Set();
    this.counts = { tools: 0, errors: 0, turns: 0 };
    this.consecutiveErrors = 0;
    this.turnOpen = false;
    this.turnEnd = null;
    this.finalMessage = null;
    this.lastAssistantText = null;
    this.activity = { text: '', kind: 'none', ts: null };
  }

  /** A new prompt starts a fresh attempt: earlier transient problems no longer describe the session. */
  newTurn() {
    this.closeBlockers((b) => b.kind === 'error' || b.kind === 'permission' || b.kind === 'rate-limit' || b.kind === 'api-error' || b.kind === 'turn-error');
  }

  touch(ts) {
    if (ts && (!this.lastActivityAt || ts > this.lastActivityAt)) this.lastActivityAt = ts;
    if (ts && (!this.startedAt || ts < this.startedAt)) this.startedAt = ts;
  }

  openBlocker(ts, kind, severity, text, tool = null) {
    const t = clip(text, 240, { oneLine: true });
    const dup = this.blockers.find((b) => b.open && b.kind === kind && b.text === t && b.limitUntil == null);
    if (dup) return dup;
    const b = { ts, kind, severity, text: t, tool, open: true };
    this.blockers.push(b);
    if (this.blockers.length > CAPS.blockers) this.blockers.splice(0, this.blockers.length - CAPS.blockers);
    return b;
  }

  closeBlockers(pred) {
    for (const b of this.blockers) if (b.open && pred(b)) b.open = false;
  }

  onLimitHit(hit, text) {
    this.limitHits.push(hit);
    this.blockers.push({ ts: hit.at, kind: 'rate-limit', severity: 'blocking', text,
      tool: null, open: true, resetsAt: hit.resetsAt, limitUntil: hit.until });
    if (this.blockers.length > CAPS.blockers) this.blockers.shift();
    this.timelineAdd(hit.at, 'error', text);
  }

  addFile(p) {
    if (this.files.size < CAPS.files) this.files.add(p);
  }

  /** A shell command (or Monitor watch) the agent started in the background. */
  bgStart({ id, kind = 'command', command = null, description = null, ts = null, outputFile = null }) {
    const prev = this.background.get(id);
    const t = { id, kind, command: command ? clip(command, 300) : null, description: description ? clip(description, 160, { oneLine: true }) : null, startedAt: ts, endedAt: null, status: 'running', exitCode: null, outputFile, lastLine: null, progress: null, lastOutputAt: null, ...(prev || {}) };
    if (prev && prev.status !== 'running') return prev; // already finished: its notification was read first
    this.background.set(id, { ...t, status: 'running' });
    if (this.background.size > CAPS.background) {
      // Drop the oldest finished one, so a server started early in a busy session is not forgotten.
      const old = [...this.background.values()].find((x) => x.status !== 'running') || this.background.values().next().value;
      this.background.delete(old.id);
    }
    return this.background.get(id);
  }

  /** Its <task-notification>: completed, failed, killed or stopped. */
  bgEnd({ id, status, exitCode = null, ts = null, description = null, kind = 'command', outputFile = null }) {
    let t = this.background.get(id);
    if (!t) t = this.bgStart({ id, kind, description, outputFile }); // started before the part of the transcript we read
    t.status = status;
    if (exitCode != null) t.exitCode = exitCode;
    if (!t.description && description) t.description = clip(description, 160, { oneLine: true });
    if (!t.outputFile && outputFile) t.outputFile = outputFile;
    t.endedAt = ts;
    return t;
  }

  pendingSet(id, entry) {
    this.pending.set(id, entry);
    if (this.pending.size > CAPS.pending) this.pending.delete(this.pending.keys().next().value);
  }
}

// ---- tool lifecycle (shared by both agents) -------------------------------------------------

function onToolStart(s, { id, ts, name, command, summary, track = true, background = false, description = null, bgCommand = null }) {
  if (track) s.counts.tools++;
  s.pendingSet(id, { name, ts, command: command || null, summary: summary || name, track, background, description, bgCommand });
  if (QUESTION_TOOLS.test(name)) {
    s.openBlocker(ts, 'question', 'blocking', `Waiting for your answer: ${summary || name}`, name);
  }
  s.setActivity(ts, 'tool', summary || name);
  s.timelineAdd(ts, 'tool', summary || name);
}

/** @param {{id:string, ts:number, output?:string, failed?:boolean}} r */
const JUNK_LINE = /^(?:script (?:error|failed)|wall time|output)\s*:?\s*\S{0,12}$/i;

function onToolResult(s, { id, ts, output = '', failed = false, durationMs = null }) {
  const p = s.pending.get(id);
  s.pending.delete(id);
  const name = (p && p.name) || 'tool';
  const text = String(output || '');

  if (QUESTION_TOOLS.test(name)) s.closeBlockers((b) => b.kind === 'question');

  if (failed) {
    s.counts.errors++;
    s.consecutiveErrors++;
    const msg = clip(text.split('\n').find((l) => l.trim() && !JUNK_LINE.test(l.trim())) || 'failed', 200, { oneLine: true });
    if (PERMISSION_RE.test(text)) s.openBlocker(ts, 'permission', 'blocking', `${name}: ${msg}`, name);
    else if (RATE_LIMIT_RE.test(text)) s.openBlocker(ts, 'rate-limit', 'blocking', `${name}: ${msg}`, name);
    else s.openBlocker(ts, 'error', s.consecutiveErrors >= 3 ? 'blocking' : 'warning', `${name}: ${msg}`, name);
    s.timelineAdd(ts, 'error', `${name} failed: ${msg}`);
  } else if (p) {
    s.consecutiveErrors = 0;
    // Any later success means the agent got past it (retried, took another route, or was unblocked).
    s.closeBlockers((b) => b.kind === 'error' || b.kind === 'permission' || b.kind === 'rate-limit' || b.kind === 'api-error');
  }

  if (!p || !p.command) return;
  const cmd = p.command;

  recordTest(s, { command: cmd, output: text, failed, ts, durationMs: durationMs != null ? durationMs : p.ts ? Math.max(0, ts - p.ts) : null });

  if (failed) return;
  if (/\bgit\s+commit\b/.test(cmd)) {
    const m = /^\[([^\]\n]+?)\s+([0-9a-f]{7,40})\]\s+(.+)$/m.exec(text);
    s.milestone(ts, 'commit', m ? `${m[3]} (${m[2].slice(0, 7)})` : 'Committed changes');
  } else if (/\bgit\s+push\b/.test(cmd)) {
    s.milestone(ts, 'push', 'Pushed to remote');
  } else if (/\bgh\s+pr\s+create\b/.test(cmd)) {
    const m = /https:\/\/\S+\/pull\/\d+/.exec(text);
    s.milestone(ts, 'pr', m ? `Opened PR ${m[0]}` : 'Opened a pull request');
  } else if (/\bgh\s+pr\s+merge\b/.test(cmd)) {
    s.milestone(ts, 'merge', 'Merged pull request');
  }
}

/** A test, lint or build command's result, from its output (a tool result, or a background command's output file). */
function recordTest(s, { command, output = '', failed = false, ts, durationMs = null }) {
  const kind = classifyCommand(command);
  if (!kind) return;
  const text = String(output || '');
  const r = parseTestOutput(text, !!failed);
  if (failed && r.status === 'failed' && !r.failed && r.total != null) r.summary += ' (command exited non-zero)';
  const prev = [...s.tests].reverse().find((t) => t.kind === kind);
  s.tests.push({ ts, kind, command: clip(command, 160, { oneLine: true }), status: r.status, passed: r.passed, failed: r.failed, total: r.total, skipped: r.skipped, summary: r.summary, durationMs });
  if (s.tests.length > CAPS.tests) s.tests.splice(0, s.tests.length - CAPS.tests);
  s.timelineAdd(ts, 'test', `${kind} ${r.status}: ${r.summary}`);
  if (!prev || prev.status !== r.status) s.milestone(ts, r.status === 'passed' ? 'tests-passed' : r.status === 'failed' ? 'tests-failed' : 'tests-run', `${kind} ${r.status}: ${r.summary}`);
  if (r.status === 'failed') s.openBlocker(ts, 'test-failure', 'warning', `${kind} failed: ${r.summary}`, kind);
  else if (r.status === 'passed') s.closeBlockers((b) => b.kind === 'test-failure' && b.tool === kind);
}

// ---- status derivation -----------------------------------------------------------------------

/**
 * Combines three weak signals — what the agent's own state file says, whether the process is
 * alive, and how recently the transcript moved — because each one alone lies sometimes
 * (registry "busy" can be stale for hours; a quiet transcript can be one long test run).
 */
function deriveStatus(s, now, cfg) {
  const last = Math.max(s.lastActivityAt || 0, s.fileMtime || 0) || null;
  const age = last ? now - last : Infinity;

  const open = s.blockers.find((b) => b.open && b.kind === 'question');
  if (open && s.alive !== false) return { status: 'waiting', reason: open.text };

  let hint = null;
  for (const p of s.pending.values()) {
    if (QUICK_TOOLS.has(p.name) && now - p.ts > cfg.approvalHintSeconds * 1000 && s.alive !== false && age < cfg.stallMs) {
      hint = `${p.summary} has been pending ${Math.round((now - p.ts) / 1000)}s — probably waiting for approval`;
      break;
    }
  }
  if (hint) return { status: 'waiting', reason: hint };

  // Stopping a subagent is routine for the session that started it, not a failure that needs you.
  if (s.subagent && s.turnEnd === 'aborted' && !s.turnOpen) return { status: 'ended', reason: 'Stopped before it finished' };

  const unknownButQuiet = s.alive == null && age > 5 * 60000;
  const dead = s.alive === false || unknownButQuiet;
  if (dead) {
    if (s.turnEnd === 'completed') return { status: 'completed', reason: 'Finished its last turn' };
    if (s.turnEnd === 'failed') return { status: 'failed', reason: 'Last turn ended with an error' };
    if (s.turnEnd === 'aborted') return { status: 'failed', reason: 'Last turn was aborted' };
    if (s.turnOpen && s.alive === false && s.subagent) {
      return { status: 'interrupted', reason: s.subagent.finished ? 'Subagent stopped before handing back a result' : 'Its parent session exited while it was working' };
    }
    if (s.turnOpen && s.alive === false) return { status: 'interrupted', reason: 'Process exited in the middle of a turn' };
    return { status: 'ended', reason: s.alive === false ? 'Process is no longer running' : 'No recent activity' };
  }

  const busy = s.turnOpen || s.registryStatus === 'busy';
  if ((s.headless || s.subagent) && !busy && s.turnEnd) {
    const what = s.subagent ? 'Subagent' : 'Headless run';
    return s.turnEnd === 'completed' ? { status: 'completed', reason: `${what} finished` } : { status: 'failed', reason: `${what} ended with an error` };
  }
  if (busy) {
    if (age > cfg.stallMs) return { status: 'stalled', reason: `No transcript activity for ${Math.round(age / 60000)} min while marked busy` };
    return { status: 'running', reason: null };
  }
  return { status: 'idle', reason: 'Waiting for the next prompt' };
}

// ---- serialisation ---------------------------------------------------------------------------

function localBlockers(s, now) {
  const latest = s.blockers.findLast((b) => b.limitUntil != null && b.ts <= now);
  return s.blockers.filter((b) => b.limitUntil == null || b.ts <= now)
    .map((b) => {
      const { limitUntil, ...local } = b;
      if (limitUntil != null) local.open = b.open && b === latest && limitUntil > now;
      return local;
    });
}

function toSummary(s, ctx) {
  const { now, cfg, git, includeLimits = true } = ctx;
  const blockers = includeLimits ? localBlockers(s, now) : s.blockers.filter((b) => b.limitUntil == null);
  const hit = includeLimits && blockers.findLast((b) => b.open && Object.hasOwn(b, 'resetsAt'));
  const st = deriveStatus(hit ? { ...s, turnOpen: false, turnEnd: 'failed' } : s, now, cfg);
  const activity = hit && hit.ts >= (s.activity.ts ?? 0) ? { ts: hit.ts, kind: 'error', text: hit.text } : s.activity;
  const planSum = s.plan.summary();
  // Leftover blockers on a finished session are history, not a current problem: keep them in the
  // detail view, but do not flag the card as blocked.
  const finished = st.status === 'completed' || st.status === 'ended';
  const allOpen = blockers.filter((b) => b.open);
  const openBlockers = finished ? [] : allOpen;
  const blocked = openBlockers.some((b) => b.severity === 'blocking') || st.status === 'failed' || st.status === 'interrupted';
  const lastTest = s.tests[s.tests.length - 1] || null;
  const branch = (git && git.branch) || s.logBranch || null;
  const inFlight = [...s.pending.values()].filter((p) => p.track !== false).length;
  return {
    key: s.key,
    agent: s.agent,
    id: s.id,
    name: s.name,
    task: s.task,
    lastPrompt: s.lastPrompt && s.lastPrompt !== s.task ? s.lastPrompt : null,
    status: st.status,
    statusReason: st.reason,
    blocked,
    pid: s.pid,
    pidConfidence: s.pidConfidence,
    alive: s.alive,
    kind: s.kind,
    headless: s.headless,
    parentKey: s.parentKey,
    subagent: s.subagent ? { ...s.subagent } : null,
    entrypoint: s.entrypoint,
    permissionMode: s.permissionMode,
    model: s.model,
    version: s.version,
    cwd: s.cwd,
    project: (git && git.repoName) || null,
    repoRoot: (git && git.repoRoot) || null,
    worktree: (git && git.worktreeName) || null,
    isWorktree: !!(git && git.isWorktree),
    cwdExists: git ? git.exists : null,
    branch,
    detached: !!(git && git.detached),
    startedAt: s.startedAt,
    lastActivityAt: Math.max(s.lastActivityAt || 0, 0) || null,
    activity: { ...activity, inFlight },
    plan: { total: planSum.total, done: planSum.done, active: planSum.active, items: planSum.items },
    milestones: s.milestones.slice(-12),
    tests: s.tests.slice(-6),
    lastTest,
    blockers: openBlockers.slice(-6),
    unresolvedAtEnd: finished ? allOpen.length : 0,
    counts: { ...s.counts, files: s.files.size },
    tokens: { ...s.tokens, rateUsedPct: includeLimits && s.rateUsedPctAt <= now ? s.tokens.rateUsedPct : null },
    finalMessage: s.finalMessage,
    background: backgroundSummary(s, 6, isGone(s, st.status), now),
    historyTruncated: s.skippedBytes > 0,
  };
}

const FINISHED = /^(completed|ended|failed|interrupted)$/;

/** No one is left to report on its background commands: its process is gone, or it has finished. */
function isGone(s, status) {
  return s.alive === false || ((s.alive !== true || !!s.subagent) && FINISHED.test(status));
}

/**
 * Running ones first, then the most recently finished. A command still marked running in a session
 * whose process is gone has no one left to report on it: show it as ended.
 */
function backgroundSummary(s, limit, gone, now = Date.now()) {
  const all = [...s.background.values()].map((t) => (t.status === 'running' && gone ? { ...t, status: 'ended' } : { ...t }));
  const running = all.filter((t) => t.status === 'running').sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0));
  const done = all.filter((t) => t.status !== 'running').sort((a, b) => (b.endedAt || b.startedAt || 0) - (a.endedAt || a.startedAt || 0));
  const items = [...running, ...done].slice(0, limit).map(({ outputFile, ...t }) => t);
  const failed = done.filter((t) => t.status === 'failed');
  const recentFailed = failed.filter((t) => (t.endedAt || 0) > now - 3600000).length;
  return { running: running.length, failed: failed.length, recentFailed, total: all.length, items };
}

function toDetail(s, ctx) {
  const sum = toSummary(s, ctx);
  return {
    ...sum,
    milestones: s.milestones.slice(),
    tests: s.tests.slice(),
    blockers: localBlockers(s, ctx.now).slice(-30),
    timeline: s.timeline.filter((e) => e.ts <= ctx.now),
    files: [...s.files].slice(0, 100),
    background: backgroundSummary(s, 100, isGone(s, sum.status), ctx.now),
    source: s.file,
    lastAssistantText: s.lastAssistantText,
  };
}

module.exports = { SessionState, onToolStart, onToolResult, recordTest, deriveStatus, toSummary, toDetail, QUICK_TOOLS, QUESTION_TOOLS };
