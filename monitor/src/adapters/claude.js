'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { SessionState, onToolStart, onToolResult, recordTest } = require('../session');
const { Tailer } = require('../tail');
const { claudeHit } = require('../limits');
const { classifyCommand } = require('../testparse');
const { parseProgress } = require('../progress');
const { clip, parseTs, shortPath, filetimeToMs, stripAnsi } = require('../util');

/**
 * Claude Code adapter.
 *   registry:    <claudeHome>/sessions/<pid>.json          (pid, sessionId, cwd, name, status, procStart…)
 *   transcript:  <claudeHome>/projects/<slug>/<sessionId>.jsonl
 *   subagents:   <claudeHome>/projects/<slug>/<sessionId>/subagents/agent-<agentId>.jsonl (+ .meta.json),
 *                and …/subagents/workflows/<runId>/agent-<agentId>.jsonl for workflow agents
 * Reads only. Sessions without a registry entry (e.g. headless runs) are still found through their
 * transcript's modification time. A subagent has no process or registry entry of its own: it runs
 * inside its parent session's process, and its .meta.json says when it has finished.
 */

// Bulky bookkeeping records that carry no monitoring signal; skipped before JSON.parse.
const SKIP_PREFIX = /^\{"type":"(?:api-request|api-request-blob|api-request-shape|data-flow-records|file-history-snapshot|atis-latch|last-prompt|derived-from)"/;

const SYSTEM_BLOCKS = /<(system-reminder|local-command-caveat|local-command-stdout|command-name|command-message|command-args|user-prompt-submit-hook)>[\s\S]*?<\/\1>/g;

function textOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((c) => (c && c.type === 'text' ? c.text : c && c.type === 'image' ? '[image]' : ''))
    .filter(Boolean)
    .join('\n');
}

function cleanPrompt(text) {
  const t = String(text || '').replace(SYSTEM_BLOCKS, '').replace(/<\/?pasted_content[^>]*>/g, '').trim();
  return t;
}

function summarizeTool(name, input, cwd) {
  const i = input || {};
  const first = (v) => String(v ?? '').split('\n')[0];
  switch (name) {
    case 'Bash':
    case 'PowerShell':
      return `$ ${first(i.command)}`;
    case 'Read':
    case 'Write':
    case 'Edit':
    case 'MultiEdit':
    case 'NotebookEdit':
      return `${name} ${shortPath(i.file_path || i.notebook_path, cwd)}`;
    case 'Glob':
      return `Glob ${i.pattern || ''}`;
    case 'Grep':
      return `Grep ${i.pattern || ''}`;
    case 'Task':
    case 'Agent':
      return `Subagent: ${i.description || i.subagent_type || ''}`;
    case 'WebFetch':
      return `Fetch ${i.url || ''}`;
    case 'WebSearch':
      return `Search ${i.query || ''}`;
    case 'TodoWrite':
      return 'Updating task list';
    case 'AskUserQuestion':
      return `Asking: ${(i.questions && i.questions[0] && i.questions[0].question) || 'a question'}`;
    case 'ExitPlanMode':
      return 'Presenting plan for approval';
    case 'Skill':
      return `Skill ${i.skill || ''}`;
    case 'SubagentHandback':
      return 'Handing the result back';
    case 'Monitor':
      return `Monitor ${i.description || first(i.command)}`;
    default:
      return name.startsWith('mcp__') ? `${name.replace(/^mcp__/, '').replace(/__/g, '.')}` : name;
  }
}

function commandOf(name, input) {
  if ((name === 'Bash' || name === 'PowerShell') && input && typeof input.command === 'string') return input.command;
  return null;
}

function applyRecord(s, rec, now = Date.now()) {
  if (!rec || typeof rec !== 'object') return;
  const ts = parseTs(rec.timestamp);
  const t = rec.type;

  if (t === 'custom-title' && rec.customTitle) {
    s.name = s.registryName || clip(rec.customTitle, 120, { oneLine: true });
    return;
  }
  if (t === 'agent-name' && rec.agentName) {
    if (!s.name) s.name = clip(rec.agentName, 120, { oneLine: true });
    return;
  }
  if (t === 'queue-operation') {
    // A notification queued while the agent was busy; the same text arrives again as a user record.
    if (rec.operation === 'enqueue' && typeof rec.content === 'string') applyNotifications(s, rec.content, ts);
    return;
  }

  // In a subagent's own transcript every record is a sidechain record; in the parent's transcript they
  // are subagent chatter that must not overwrite the main session's state.
  const foreign = rec.isSidechain && !s.subagent;
  if (rec.cwd && !foreign) s.cwd = rec.cwd;
  if (rec.gitBranch && rec.gitBranch !== 'HEAD') s.logBranch = rec.gitBranch;
  if (rec.version) s.version = rec.version;
  if (rec.entrypoint) s.entrypoint = rec.entrypoint;
  if (rec.permissionMode) s.permissionMode = rec.permissionMode;
  if (foreign) return;

  if (t === 'user' || t === 'assistant' || t === 'system' || t === 'attachment') s.touch(ts);

  if (t === 'user') return applyUser(s, rec, ts);
  if (t === 'assistant') return applyAssistant(s, rec, ts, now);
  if (t === 'system') {
    const sub = String(rec.subtype || '');
    if (/error/i.test(sub) || rec.level === 'error') {
      s.openBlocker(ts, 'api-error', 'warning', `${sub || 'system error'}: ${clip(rec.content || rec.error || rec.message || '', 160, { oneLine: true })}`);
      s.timelineAdd(ts, 'error', `System error ${sub}`);
    }
  }
}

function applyUser(s, rec, ts) {
  const content = rec.message && rec.message.content;
  if (Array.isArray(content)) {
    let sawResult = false;
    for (const c of content) {
      if (c && c.type === 'tool_result') {
        sawResult = true;
        const output = textOf(c.content);
        if (!c.is_error) backgroundStarted(s, c.tool_use_id, output, ts);
        onToolResult(s, { id: c.tool_use_id, ts, output, failed: c.is_error === true });
      }
    }
    if (sawResult) return;
  }
  if (rec.isMeta) return;
  const text = textOf(content);
  if ((rec.origin && rec.origin.kind === 'task-notification') || /^\s*<task-notification>/.test(text)) {
    // Not a prompt from the person: Claude Code telling the agent a background task ended. The agent
    // answers it, so a turn opens, but it is not counted as a prompt or shown as one.
    applyNotifications(s, text, ts);
    s.turnOpen = true;
    s.turnEnd = null;
    s.finalMessage = null;
    return;
  }
  const raw = cleanPrompt(text);
  if (!raw) return;
  if (/^\[Request interrupted by user/.test(raw)) {
    s.turnOpen = false;
    s.turnEnd = 'aborted';
    s.timelineAdd(ts, 'abort', 'Interrupted by user');
    return;
  }
  s.turnOpen = true;
  s.turnEnd = null;
  s.counts.turns++;
  s.finalMessage = null;
  s.newTurn();
  s.lastPrompt = clip(raw, 400);
  if (!s.task) {
    s.task = clip(raw, 400);
    s.milestone(ts, 'start', `Task: ${clip(raw, 120, { oneLine: true })}`);
  }
  s.setActivity(ts, 'prompt', `Prompt: ${raw}`);
  s.timelineAdd(ts, 'prompt', raw);
}

function applyAssistant(s, rec, ts, now) {
  const msg = rec.message || {};
  if (msg.model && msg.model !== '<synthetic>') s.model = msg.model;
  const u = msg.usage;
  if (u) {
    const ctxUsed = (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0);
    if (ctxUsed) s.tokens.contextUsed = ctxUsed;
    // One API message is split over several transcript records that repeat the same usage: count it once.
    if (msg.id && msg.id !== s._lastMsgId) {
      s._outBase = (s._outBase || 0) + (s._lastOut || 0);
      s._lastOut = 0;
      s.tokens.input += ctxUsed - (u.cache_read_input_tokens || 0);
      s.tokens.cacheRead += u.cache_read_input_tokens || 0;
      s._lastMsgId = msg.id;
    }
    s._lastOut = Math.max(s._lastOut || 0, u.output_tokens || 0);
    s.tokens.output = (s._outBase || 0) + s._lastOut;
  }
  const blocks = Array.isArray(msg.content) ? msg.content : [];
  for (const b of blocks) {
    if (b?.type !== 'text') continue;
    const hit = claudeHit(b.text, ts, new Date(now).getTimezoneOffset());
    if (hit && hit.at <= now) return s.onLimitHit(hit, '5-hour limit hit');
  }
  let sawTool = false;
  let handback = null;
  for (const b of blocks) {
    if (!b) continue;
    if (b.type === 'thinking') {
      s.turnOpen = true;
      s.setActivity(ts, 'thinking', 'Thinking…');
    } else if (b.type === 'text' && b.text && b.text.trim()) {
      s.lastAssistantText = clip(b.text, 1200);
      s.setActivity(ts, 'message', b.text);
      s.timelineAdd(ts, 'message', b.text);
    } else if (b.type === 'tool_use') {
      sawTool = true;
      s.turnOpen = true;
      const name = b.name || 'tool';
      const input = b.input || {};
      if (name === 'SubagentHandback') handback = typeof input.message === 'string' ? input.message : '';
      if (name === 'TodoWrite') planDone(s, ts, s.plan.fromTodos(input.todos, ts));
      else if (/update_plan$/.test(name)) planDone(s, ts, s.plan.fromUpdatePlan(input, ts));
      const file = input.file_path || input.notebook_path;
      if (file && /^(Write|Edit|MultiEdit|NotebookEdit)$/.test(name)) s.addFile(String(file));
      const background = name === 'Monitor' || ((name === 'Bash' || name === 'PowerShell') && input.run_in_background === true);
      onToolStart(s, {
        id: b.id,
        ts,
        name,
        command: name === 'Monitor' ? null : commandOf(name, input),
        summary: summarizeTool(name, input, s.cwd),
        background,
        description: background ? input.description || null : null,
        bgCommand: background && typeof input.command === 'string' ? input.command : null,
      });
    }
  }
  // Text with no tool call is the end of a turn; stop_reason is not always present in the transcript.
  const textOnly = !sawTool && blocks.some((b) => b && b.type === 'text' && b.text && b.text.trim());
  if (handback != null) {
    // A background subagent ends by handing its result back to the session that started it.
    s.turnOpen = false;
    s.turnEnd = 'completed';
    s.finalMessage = clip(handback || s.lastAssistantText || '', 1200) || null;
    s.endedAt = ts;
    s.milestone(ts, 'step', 'Handed the result back');
  } else if (sawTool || msg.stop_reason === 'tool_use') {
    s.turnOpen = true;
    s.turnEnd = null;
  } else if (msg.stop_reason === 'end_turn' || (textOnly && s.pending.size === 0)) {
    s.turnOpen = false;
    s.turnEnd = 'completed';
    s.finalMessage = s.lastAssistantText;
    s.endedAt = ts;
  }
}

// ---- background commands -------------------------------------------------------------------

const BG_START = /Command running in background with ID: ([\w-]+)\.(?:\s*Output is being written to: (.+?\.output)\b)?/;
const MONITOR_START = /^Monitor started \(task ([\w-]+)/;
const NOTIFICATION = /<task-notification>([\s\S]*?)<\/task-notification>/g;
const ENTITIES = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'", '&apos;': "'" };
const unescapeXml = (t) => t.replace(/&(?:amp|lt|gt|quot|apos|#39);/g, (e) => ENTITIES[e]);
const tag = (body, name) => {
  const m = new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(body);
  return m ? unescapeXml(m[1].trim()) : null;
};
// What Claude Code writes as the last line of a background command's output file when it ends.
const EXIT_LINE = /^\[(?:exited with code (-?\d+)|killed)\]$/;

/**
 * Claude Code delivers a subagent's task notifications to the transcript of the session that started the
 * subagent, so a notification is routed to whichever session or subagent started that task id. One read
 * before its start (the parent's transcript is often read first) waits in `unclaimed` until the start is.
 */
const taskOwners = new Map(); // task id -> SessionState that started it
const unclaimed = new Map(); // task id -> [{ body, ts }] notifications whose start has not been read yet
function remember(map, k, v, cap = 5000) {
  map.delete(k);
  map.set(k, v);
  if (map.size > cap) map.delete(map.keys().next().value);
}

/**
 * The tool result of a backgrounded Bash/PowerShell call or a Monitor watch names the task id. The pending
 * entry's command is dropped first, so "Command running in background…" is not read as a test result or a
 * commit; the real result comes with the task's notification.
 */
function backgroundStarted(s, toolUseId, output, ts) {
  const p = s.pending.get(toolUseId);
  if (!p || !p.background) return;
  const m = BG_START.exec(output);
  const mon = !m && MONITOR_START.exec(output);
  if (!m && !mon) return;
  p.command = null;
  const id = m ? m[1] : mon[1];
  s.bgStart({
    id,
    kind: mon ? 'monitor' : 'command',
    command: p.bgCommand || null,
    description: p.description,
    ts: p.ts || ts,
    outputFile: m && m[2] ? m[2].replace(/\\\\/g, '\\') : null,
  });
  remember(taskOwners, id, s);
  const waiting = unclaimed.get(id);
  if (waiting) {
    unclaimed.delete(id);
    for (const w of waiting) applyNotification(s, id, w.body, w.ts);
  }
}

function applyNotifications(s, text, ts) {
  if (!text || text.indexOf('<task-notification>') < 0) return;
  for (const m of String(text).matchAll(NOTIFICATION)) {
    const body = m[1];
    const id = tag(body, 'task-id');
    if (!id) continue;
    const summary = tag(body, 'summary') || '';
    const owner = s.background.has(id) ? s : taskOwners.get(id);
    // An agent's notification ("Agent … finished") is not a background command; a known task id is one,
    // whatever the wording (e.g. "Background shell command didn't finish before the previous session ended").
    if (!owner && !/^(?:Background|Monitor) /.test(summary)) continue;
    if (owner) applyNotification(owner, id, body, ts);
    else {
      const list = unclaimed.get(id) || [];
      if (list.length < 20) list.push({ body, ts });
      remember(unclaimed, id, list);
    }
  }
}

function applyNotification(s, id, body, ts) {
  const summary = tag(body, 'summary') || '';
  const raw = (tag(body, 'status') || '').toLowerCase();
  const cmd = /^Background command "([\s\S]*)" (?:completed|failed)/.exec(summary);
  const mon = /^Monitor "([\s\S]*)" (stream ended|.*)$/.exec(summary);
  if (/^Monitor event/.test(summary)) {
    const t = s.background.get(id);
    const ev = summary.replace(/^Monitor event:\s*/, '').replace(/^"|"$/g, '');
    if (t && ev && ev !== t.description) {
      t.lastLine = clip(ev, 200, { oneLine: true });
      t.progress = parseProgress([ev]);
      if (ts != null) t.lastOutputAt = ts;
    }
    return;
  }
  const prev = s.background.get(id);
  if (prev && prev.status !== 'running' && prev.endedAt) return; // queued copy already applied
  const exit = /exit code (-?\d+)/.exec(summary);
  const status = raw === 'killed' || raw === 'stopped' ? 'stopped' : raw === 'failed' ? 'failed' : 'completed';
  const t = s.bgEnd({
    id,
    status,
    exitCode: exit ? Number(exit[1]) : null,
    ts,
    description: cmd ? cmd[1] : mon ? mon[1] : null,
    kind: mon ? 'monitor' : 'command',
    outputFile: tag(body, 'output-file'),
  });
  s.timelineAdd(ts, status === 'failed' ? 'error' : 'tool', `Background ${t.kind === 'monitor' ? 'watch' : 'command'} ${status}: ${t.description || t.command || id}`);
  backgroundTestResult(s, t, ts);
}

/** A background test/lint/build run reports its result only in its output file: read its end. */
function backgroundTestResult(s, t, ts) {
  if (t.kind !== 'command' || !t.command || !t.outputFile || t.status === 'stopped') return;
  if (!classifyCommand(t.command)) return;
  const out = readTail(t.outputFile, 64 * 1024);
  if (out == null) return;
  recordTest(s, { command: t.command, output: out, failed: t.status === 'failed', ts, durationMs: t.startedAt && ts ? ts - t.startedAt : null });
}

/** The last `bytes` of a file, read-only; null when it cannot be read. */
function readTail(file, bytes, stat = null) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const st = fs.fstatSync(fd);
    if (stat) stat.mtimeMs = st.mtimeMs;
    const size = st.size;
    const len = Math.min(size, bytes);
    const buf = Buffer.alloc(len);
    let got = 0;
    while (got < len) {
      const n = fs.readSync(fd, buf, got, len - got, size - len + got);
      if (!n) break;
      got += n;
    }
    return buf.subarray(0, got).toString('utf8');
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        /* ignore */
      }
    }
  }
}

/**
 * Called on every tick for a session with running background commands: the last line each printed.
 * A command whose notification never reached this transcript (common inside subagents) still ends its
 * output file with "[exited with code N]" or "[killed]": that ends it here too.
 */
function refreshBackground(s) {
  for (const t of s.background.values()) {
    if (t.status !== 'running' || !t.outputFile) continue;
    const stat = {};
    const out = readTail(t.outputFile, 4096, stat);
    if (out == null) continue;
    const lines = stripAnsi(out).split(/\r?\n|\r/).map((l) => l.trim()).filter(Boolean);
    const last = lines[lines.length - 1];
    t.progress = parseProgress(lines);
    t.lastOutputAt = stat.mtimeMs || null;
    const end = last && EXIT_LINE.exec(last);
    if (end) {
      const code = end[1] != null ? Number(end[1]) : null;
      const before = lines[lines.length - 2];
      if (before) t.lastLine = clip(before, 200, { oneLine: true });
      s.bgEnd({ id: t.id, status: code == null ? 'stopped' : code === 0 ? 'completed' : 'failed', exitCode: code, ts: stat.mtimeMs || null });
      backgroundTestResult(s, t, stat.mtimeMs || null);
    } else if (last) t.lastLine = clip(last, 200, { oneLine: true });
  }
}

function planDone(s, ts, done) {
  for (const d of done || []) s.milestone(ts, 'step', `Completed: ${d}`);
}

// ---- discovery -------------------------------------------------------------------------------

function readJson(p) {
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch {
    return null;
  }
}

const metaCache = new Map(); // meta path -> {mtimeMs, json}; a meta file is rewritten when its agent finishes

function readMeta(p) {
  let st;
  try {
    st = fs.statSync(p);
  } catch {
    metaCache.delete(p);
    return null;
  }
  const hit = metaCache.get(p);
  if (hit && hit.mtimeMs === st.mtimeMs) return hit;
  const entry = { mtimeMs: st.mtimeMs, json: readJson(p) };
  metaCache.set(p, entry);
  return entry;
}

function listDir(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

/**
 * Subagent transcripts of one parent session, changed since `sinceMs`. Ids are `<parentId>/<agentId>`,
 * so a subagent's key can never collide with a session's.
 */
function indexSubagents(sessionDir, parentId, sinceMs) {
  const out = [];
  const root = path.join(sessionDir, 'subagents');
  const dirs = [{ dir: root, workflow: null }];
  for (const e of listDir(path.join(root, 'workflows'))) {
    if (e.isDirectory()) dirs.push({ dir: path.join(root, 'workflows', e.name), workflow: e.name });
  }
  for (const { dir, workflow } of dirs) {
    for (const f of listDir(dir)) {
      const m = /^agent-([\w-]+)\.jsonl$/.exec(f.name);
      if (!f.isFile() || !m) continue;
      const file = path.join(dir, f.name);
      let st;
      try {
        st = fs.statSync(file);
      } catch {
        continue;
      }
      if (st.mtimeMs < sinceMs) continue;
      const meta = readMeta(path.join(dir, `agent-${m[1]}.meta.json`));
      out.push({ id: `${parentId}/${m[1]}`, file, mtimeMs: st.mtimeMs, agentId: m[1], workflow, meta: (meta && meta.json) || {}, metaMtimeMs: meta ? meta.mtimeMs : null });
    }
  }
  return out;
}

function indexTranscripts(projectsDir, sinceMs, keepIds = new Set()) {
  const byId = new Map();
  let dirs;
  try {
    dirs = fs.readdirSync(projectsDir, { withFileTypes: true });
  } catch {
    return byId;
  }
  for (const d of dirs) {
    if (!d.isDirectory()) continue;
    const dir = path.join(projectsDir, d.name);
    let files;
    try {
      files = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const f of files) {
      if (!f.isFile() || !f.name.endsWith('.jsonl')) continue;
      const file = path.join(dir, f.name);
      let st;
      try {
        st = fs.statSync(file);
      } catch {
        continue;
      }
      const id = f.name.slice(0, -6);
      if (st.mtimeMs < sinceMs && !keepIds.has(id)) continue;
      const prev = byId.get(id);
      if (!prev || st.mtimeMs > prev.mtimeMs) byId.set(id, { file, mtimeMs: st.mtimeMs, size: st.size });
    }
  }
  return byId;
}

function readRegistry(sessionsDir) {
  const out = [];
  let names;
  try {
    names = fs.readdirSync(sessionsDir);
  } catch {
    return out;
  }
  for (const n of names) {
    if (!n.endsWith('.json')) continue;
    const j = readJson(path.join(sessionsDir, n));
    if (j && j.sessionId) out.push(j);
  }
  return out;
}

function discover(cfg, now, procs) {
  const since = now - cfg.historyMs;
  const registry = readRegistry(path.join(cfg.claudeHome, 'sessions'));
  const regById = new Map();
  for (const r of registry) {
    const prev = regById.get(r.sessionId);
    if (!prev || (r.updatedAt || 0) > (prev.updatedAt || 0)) regById.set(r.sessionId, r);
  }
  // A session that is still running stays tracked however long ago its transcript last moved.
  const keep = new Set();
  for (const [id, r] of regById) {
    const alive = procs ? procs.isAlive(r.pid, r.procStart ? filetimeToMs(r.procStart) : null) : null;
    if (alive !== false) keep.add(id);
  }
  const transcripts = indexTranscripts(path.join(cfg.claudeHome, 'projects'), since, keep);
  const found = [];
  for (const [id, t] of transcripts) {
    const registry = regById.get(id) || null;
    found.push({ agent: 'claude', id, file: t.file, mtimeMs: t.mtimeMs, registry });
    if (cfg.claudeSubagents === false) continue;
    // Only subagents of a tracked session are shown: their parent's card is where they came from.
    for (const a of indexSubagents(t.file.slice(0, -6), id, since)) {
      found.push({ agent: 'claude', id: a.id, file: a.file, mtimeMs: a.mtimeMs, registry: null, subagent: { parentId: id, agentId: a.agentId, workflow: a.workflow, meta: a.meta, metaMtimeMs: a.metaMtimeMs, mtimeMs: a.mtimeMs, parentRegistry: registry } });
    }
  }
  return found;
}

function create(desc, cfg) {
  const s = new SessionState('claude', desc.id);
  s.file = desc.file;
  s.tailer = new Tailer(desc.file, { initialWindow: cfg.initialWindowMB * 1024 * 1024 });
  if (desc.subagent) {
    const { parentId, agentId, workflow } = desc.subagent;
    s.subagent = { parentId, agentId, workflow, type: null, background: false, finished: false };
    s.parentKey = `claude:${parentId}`;
    s.kind = 'subagent';
  }
  return s;
}

/**
 * Called every scan: refresh identity/liveness from the registry and process table.
 * Claude removes a session's registry file when it exits, so a vanished entry is itself evidence: keep
 * the last known PID and ask the process table whether it is still there.
 */
function refreshIdentity(s, desc, procs) {
  if (desc.subagent) return refreshSubagent(s, desc.subagent, procs);
  const r = desc.registry;
  if (r) {
    s.pid = r.pid || null;
    s.pidConfidence = r.pid ? 'exact' : null;
    s.procStart = r.procStart ? filetimeToMs(r.procStart) : null;
    s.kind = r.kind || s.kind;
    s.entrypoint = r.entrypoint || s.entrypoint;
    s.version = r.version || s.version;
    s.registryStatus = r.status || null;
    s.registryUpdatedAt = r.updatedAt || null;
    s.registryName = r.name ? clip(r.name, 120, { oneLine: true }) : null;
    if (s.registryName) s.name = s.registryName;
    if (r.cwd && !s.cwd) s.cwd = r.cwd;
    if (r.startedAt && !s.startedAt) s.startedAt = r.startedAt;
    s.headless = !!(r.kind && !/interactive/i.test(r.kind));
    let alive = procs.isAlive(r.pid, s.procStart);
    if (alive == null && r.pid) alive = pidProbe(r.pid); // process table unavailable
    s.alive = alive;
    return;
  }

  s.registryStatus = null; // the entry is gone; its last busy/idle value no longer means anything
  if (s.pid) {
    // Registered earlier in this run and now unregistered: the process most likely exited.
    let alive = procs.isAlive(s.pid, s.procStart);
    if (alive == null) alive = pidProbe(s.pid);
    s.alive = alive;
    return;
  }
  // Never registered (e.g. a headless run): look for a process whose command line names this session.
  const hit = procs.ok && s.id.length >= 16 ? procs.list.find((p) => p.cmd && p.cmd.includes(s.id)) : null;
  if (hit) {
    s.pid = hit.pid;
    s.procStart = hit.start;
    s.pidConfidence = 'exact';
    s.alive = true;
  } else {
    s.alive = null; // unknown: inferred from how recently the transcript moved
  }
  s.kind = s.kind || 'unregistered';
}

/**
 * A subagent lives inside its parent's process. It is finished once its meta file says so; before
 * that it is alive exactly as long as the parent process is. The PID shown is the parent's.
 */
const RESUME_SLACK_MS = 30000; // the last records of a finished subagent can land a little after its meta file

function refreshSubagent(s, sub, procs) {
  const meta = sub.meta || {};
  s.subagent.type = meta.agentType || null;
  s.subagent.background = meta.requestShape === 'background';
  // A finished subagent can be resumed (sent a follow-up): its transcript then moves on past its meta file.
  const resumed = sub.metaMtimeMs != null && sub.mtimeMs != null && sub.mtimeMs - sub.metaMtimeMs > RESUME_SLACK_MS;
  s.subagent.finished = meta.finished === true && !resumed;
  s.subagent.depth = meta.spawnDepth || 1;
  if (meta.description) s.name = clip(meta.description, 120, { oneLine: true });
  if (meta.worktreePath && !s.cwd) s.cwd = meta.worktreePath;
  if (meta.model && !s.model) s.model = meta.model;
  const r = sub.parentRegistry;
  if (r && r.pid) {
    s.pid = r.pid;
    s.procStart = r.procStart ? filetimeToMs(r.procStart) : null;
    s.pidConfidence = 'parent';
  }
  if (s.subagent.finished) {
    s.alive = false;
    return;
  }
  if (s.pid) {
    // The parent's registry entry may be gone (it exited): the last PID we saw still answers that.
    let alive = procs.isAlive(s.pid, s.procStart);
    if (alive == null) alive = pidProbe(s.pid);
    s.alive = alive;
    return;
  }
  s.alive = null; // parent never registered (headless): inferred from how recently the transcript moved
}

function pidProbe(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

module.exports = {
  name: 'claude',
  discover,
  create,
  refreshIdentity,
  parseLine(line) {
    if (SKIP_PREFIX.test(line)) return null;
    try {
      return JSON.parse(line);
    } catch {
      return null;
    }
  },
  applyRecord,
  refreshBackground,
  // exported for tests
  _cleanPrompt: cleanPrompt,
};
