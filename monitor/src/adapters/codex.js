'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { SessionState, onToolStart, onToolResult, QUESTION_TOOLS } = require('../session');
const { Tailer } = require('../tail');
const { codexReading, codexHit } = require('../limits');
const { clip, parseTs, toPath, shortPath } = require('../util');

/**
 * Codex adapter.
 *   rollout: <codexHome>/sessions/YYYY/MM/DD/rollout-<local time>-<uuid>.jsonl
 * Codex records no PID, so a headless `codex exec` process is matched to its rollout by start
 * time and the result is labelled best-effort. The SQLite/WAL databases next to the rollouts are
 * never opened: they are live and not ours to lock.
 */

const SKIP = /"type":"(?:world_state|additional_tools|reasoning|turn_context)"/;
const UUID_RE = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i;

function commandText(command) {
  if (Array.isArray(command)) {
    const i = command.findIndex((c) => /^-(?:c|command|lc)$/i.test(String(c)));
    if (i >= 0 && command[i + 1] != null) return String(command[i + 1]);
    return command.join(' ');
  }
  return command ? String(command) : '';
}

function itemText(item) {
  const c = item && item.content;
  if (Array.isArray(c)) return c.map((p) => (p && (p.text || p.value)) || '').join('\n');
  return typeof c === 'string' ? c : '';
}

function errorMessage(err) {
  const raw = err && (err.message || err);
  if (!raw) return 'error';
  try {
    const j = JSON.parse(raw);
    return (j.error && j.error.message) || j.message || String(raw);
  } catch {
    return String(raw);
  }
}

function applyRecord(s, rec, now = Date.now()) {
  if (!rec || typeof rec !== 'object') return;
  const ts = parseTs(rec.timestamp);
  const p = rec.payload || {};
  const t = rec.type;
  s.touch(ts);
  if (p.rate_limits || rec.rate_limits) {
    const reading = codexReading(rec);
    if (reading) s.limitReading = reading;
  }
  let hit = null;
  if (t === 'error' || p.type === 'error' || (p.type === 'task_complete' && p.error)) {
    hit = codexHit(rec, new Date(now).getTimezoneOffset());
    if (hit) s.onLimitHit(hit, 'Rate limit hit');
  }

  if (t === 'session_meta') {
    if (p.cwd) s.cwd = toPath(p.cwd);
    if (p.cli_version) s.version = p.cli_version;
    s.entrypoint = p.originator || p.source || s.entrypoint;
    s.headless = p.originator === 'codex_exec' || p.source === 'exec';
    s.kind = s.headless ? 'headless' : 'interactive';
    if (p.git && p.git.branch && p.git.branch !== 'HEAD') s.logBranch = p.git.branch;
    const st = parseTs(p.timestamp);
    if (st) s.startedAt = st;
    s.metaTs = st || ts;
    s.milestone(s.startedAt || ts, 'session', `Session started (${s.entrypoint || 'codex'})`);
    return;
  }

  if (t === 'event_msg') return applyEvent(s, p, ts, hit);
  if (t === 'response_item') return applyResponse(s, p, ts);
}

function applyEvent(s, p, ts, hit) {
  switch (p.type) {
    case 'task_started':
      s.turnOpen = true;
      s.turnEnd = null;
      s.counts.turns++;
      s.finalMessage = null;
      s.newTurn();
      s.setActivity(ts, 'thinking', 'Working…');
      break;
    case 'task_complete': {
      s.turnOpen = false;
      s.endedAt = ts;
      if (p.error) {
        s.turnEnd = 'failed';
        if (hit) break; // The local blocker holds the quota message and reset.
        const msg = errorMessage(p.error);
        s.openBlocker(ts, 'turn-error', 'blocking', msg);
        s.milestone(ts, 'failed', `Turn failed: ${msg}`);
        s.timelineAdd(ts, 'error', `Turn failed: ${msg}`);
        s.setActivity(ts, 'error', `Failed: ${msg}`);
      } else if (!p.last_agent_message && s.blockers.some((b) => b.open && b.limitUntil != null)) {
        s.turnEnd = 'failed';
      } else {
        s.turnEnd = 'completed';
        s.closeBlockers((b) => b.kind === 'turn-error' || b.limitUntil != null);
        if (p.last_agent_message) {
          s.finalMessage = clip(p.last_agent_message, 1500);
          s.lastAssistantText = s.finalMessage;
        }
        s.milestone(ts, 'complete', 'Turn completed');
        s.timelineAdd(ts, 'complete', 'Turn completed');
        s.setActivity(ts, 'idle', 'Turn completed');
      }
      break;
    }
    case 'turn_aborted':
      s.turnOpen = false;
      s.turnEnd = 'aborted';
      s.timelineAdd(ts, 'abort', 'Turn aborted');
      s.setActivity(ts, 'idle', 'Aborted');
      break;
    case 'thread_settings_applied': {
      const ts2 = p.thread_settings || {};
      if (ts2.model) s.model = ts2.model;
      if (ts2.approval_policy) s.permissionMode = ts2.approval_policy;
      break;
    }
    case 'token_count': {
      const info = p.info;
      if (info) {
        const tot = info.total_token_usage || {};
        const last = info.last_token_usage || {};
        s.tokens.input = tot.input_tokens ?? s.tokens.input;
        s.tokens.cacheRead = tot.cached_input_tokens ?? s.tokens.cacheRead;
        s.tokens.output = tot.output_tokens ?? s.tokens.output;
        if (last.input_tokens != null) s.tokens.contextUsed = last.input_tokens;
        if (info.model_context_window) s.tokens.contextWindow = info.model_context_window;
      }
      const prim = p.rate_limits && p.rate_limits.primary;
      if (prim && prim.used_percent != null) {
        s.tokens.rateUsedPct = prim.used_percent;
        s.rateUsedPctAt = ts;
      }
      break;
    }
    case 'plan_update':
    case 'turn_plan_updated':
      for (const d of s.plan.fromCodexPlan(p.plan, ts)) s.milestone(ts, 'step', `Completed: ${d}`);
      break;
    case 'item_completed':
      applyItem(s, p.item || {}, ts);
      break;
    default:
  }
}

function applyItem(s, item, ts) {
  switch (item.type) {
    case 'UserMessage': {
      const text = itemText(item).trim();
      if (!text) break;
      s.lastPrompt = clip(text, 400);
      if (!s.task) {
        s.task = clip(text, 400);
        s.milestone(ts, 'start', `Task: ${clip(text, 120, { oneLine: true })}`);
      }
      s.setActivity(ts, 'prompt', `Prompt: ${text}`);
      s.timelineAdd(ts, 'prompt', text);
      break;
    }
    case 'AgentMessage': {
      const text = itemText(item).trim();
      if (!text) break;
      s.lastAssistantText = clip(text, 1200);
      s.setActivity(ts, 'message', text);
      s.timelineAdd(ts, 'message', text);
      if (item.phase === 'final_answer') s.finalMessage = s.lastAssistantText;
      break;
    }
    case 'Reasoning':
      s.setActivity(ts, 'thinking', 'Thinking…');
      break;
    case 'CommandExecution': {
      const cmd = commandText(item.command);
      const failed = item.status === 'failed' || item.status === 'declined' || (item.exit_code != null && item.exit_code !== 0);
      const d = item.duration;
      const durationMs = d && typeof d === 'object' ? Math.round((d.secs || 0) * 1000 + (d.nanos || 0) / 1e6) : null;
      onToolStart(s, { id: item.id, ts, name: 'Command', command: cmd, summary: `$ ${cmd.split('\n')[0]}` });
      onToolResult(s, { id: item.id, ts, output: item.aggregated_output || '', failed, durationMs });
      break;
    }
    case 'FileChange': {
      const files = Object.keys(item.changes || {});
      for (const f of files) s.addFile(f);
      const label = files.length === 1 ? shortPath(files[0], s.cwd) : `${files.length} files`;
      s.counts.tools++;
      s.setActivity(ts, 'tool', `Edited ${label}`);
      s.timelineAdd(ts, 'tool', `Edited ${files.map((f) => shortPath(f, s.cwd)).join(', ')}`);
      break;
    }
    case 'McpToolCall': {
      const name = `${item.server || 'mcp'}.${item.tool || 'tool'}`;
      const title = item.arguments && item.arguments.title ? `: ${item.arguments.title}` : '';
      const failed = item.status === 'failed' || !!(item.result && item.result.isError) || !!item.error;
      onToolStart(s, { id: item.id, ts, name, summary: `${name}${title}` });
      onToolResult(s, { id: item.id, ts, output: failed ? JSON.stringify(item.error || item.result || '') : '', failed });
      break;
    }
    case 'Extension': {
      s.counts.tools++;
      const what = item.query || item.kind || 'extension';
      s.setActivity(ts, 'tool', `${item.kind || 'Extension'} ${what}`);
      s.timelineAdd(ts, 'tool', `${item.kind || 'Extension'} ${what}`);
      break;
    }
    default:
  }
}

/** Raw model-level calls. Command results arrive as items; these give in-flight state and plans. */
function applyResponse(s, p, ts) {
  if (p.type === 'function_call' || p.type === 'custom_tool_call') {
    const name = p.name || 'tool';
    const id = p.call_id || p.id;
    let args = null;
    if (typeof p.arguments === 'string') {
      try {
        args = JSON.parse(p.arguments);
      } catch {
        /* leave null */
      }
    }
    if (name === 'update_plan' && args) {
      for (const d of s.plan.fromCodexPlan(args.plan, ts)) s.milestone(ts, 'step', `Completed: ${d}`);
      return;
    }
    const input = typeof p.input === 'string' ? p.input : '';
    if (/update_plan\s*\(/.test(input)) {
      // Plans issued from inside a code-mode script: recover the step/status pairs, best effort.
      const re = /step\s*:\s*(["'`])((?:\\.|(?!\1).)*)\1\s*,\s*status\s*:\s*(["'`])(\w+)\3/g;
      const plan = [];
      let m;
      while ((m = re.exec(input))) plan.push({ step: m[2], status: m[4] });
      if (plan.length) for (const d of s.plan.fromCodexPlan(plan, ts)) s.milestone(ts, 'step', `Completed: ${d}`);
    }
    if (QUESTION_TOOLS.test(name)) {
      onToolStart(s, { id, ts, name, summary: `Asking: ${(args && (args.question || args.prompt)) || name}` });
      return;
    }
    if (name === 'exec' || name === 'js') {
      // Structured CommandExecution items carry the result; here we only record that something is running.
      const m = /cmd\s*:\s*(["'`])((?:\\.|(?!\1).)*)\1/.exec(input);
      const label = m ? `$ ${m[2].replace(/\\n/g, ' ').slice(0, 160)}` : 'Running script';
      s.pendingSet(id, { name, ts, command: null, summary: label, track: false });
      s.setActivity(ts, 'tool', label);
    } else {
      s.pendingSet(id, { name, ts, command: null, summary: name, track: false });
    }
    return;
  }
  if (p.type === 'function_call_output' || p.type === 'custom_tool_call_output') {
    const id = p.call_id;
    const pend = s.pending.get(id);
    if (!pend) return;
    const out = Array.isArray(p.output) ? p.output.map((o) => o.text || '').join('\n') : String(p.output ?? '');
    const failed = /^\s*Script failed/.test(out);
    if (QUESTION_TOOLS.test(pend.name)) return onToolResult(s, { id, ts, output: out, failed: false });
    if (failed) {
      pend.track = true;
      return onToolResult(s, { id, ts, output: out.replace(/^Script failed\s*/, '').replace(/Wall time[^\n]*\n?/, '').replace(/^Output:\s*/m, ''), failed: true });
    }
    onToolResult(s, { id, ts, output: out, failed: false }); // success: lets earlier blockers on this tool clear
  }
}

// ---- discovery -------------------------------------------------------------------------------

const LOOKBACK_DAYS = 120;

function listDirs(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
  } catch {
    return [];
  }
}

/**
 * Rollouts live in the folder of the day the thread was *created*, but a resumed thread keeps appending
 * to it, so every recent day folder is walked and the filter is the file's modification time.
 */
function listRollouts(sessionsDir, sinceMs, now) {
  const out = [];
  const oldest = now - LOOKBACK_DAYS * 86400000;
  for (const y of listDirs(sessionsDir)) {
    for (const m of listDirs(path.join(sessionsDir, y))) {
      for (const d of listDirs(path.join(sessionsDir, y, m))) {
        const dayEnd = new Date(Number(y), Number(m) - 1, Number(d), 23, 59, 59).getTime();
        if (Number.isFinite(dayEnd) && dayEnd < oldest) continue;
        const dir = path.join(sessionsDir, y, m, d);
        let names;
        try {
          names = fs.readdirSync(dir);
        } catch {
          continue;
        }
        for (const n of names) {
          if (!n.startsWith('rollout-') || !n.endsWith('.jsonl')) continue;
          const file = path.join(dir, n);
          let st;
          try {
            st = fs.statSync(file);
          } catch {
            continue;
          }
          if (st.mtimeMs < sinceMs) continue;
          const mm = UUID_RE.exec(n);
          out.push({ agent: 'codex', id: mm ? mm[1] : n, file, mtimeMs: st.mtimeMs });
        }
      }
    }
  }
  return out;
}

function discover(cfg, now) {
  return listRollouts(path.join(cfg.codexHome, 'sessions'), now - cfg.historyMs, now);
}

function create(desc, cfg) {
  const s = new SessionState('codex', desc.id);
  s.file = desc.file;
  s.tailer = new Tailer(desc.file, { initialWindow: cfg.initialWindowMB * 1024 * 1024 });
  return s;
}

function findLimitReading(s, end) {
  return s.tailer.findLast(end, (line) => {
    if (!line.includes('"rate_limits"')) return null;
    try {
      return codexReading(JSON.parse(line));
    } catch {
      return null;
    }
  });
}

// `codex [-c k=v]… exec …` is a headless run; `app-server`, `exec-server`, `sandbox` are helpers.
const HEADLESS_CMD = /codex(?:\.exe)?"?\s+(?:(?:-c|--config)\s+(?:"[^"]*"|\S+)\s+)*exec(?:\s|$)/i;

/**
 * Match running headless `codex exec` processes to rollouts. A process starts a few seconds before
 * its rollout is created, so pair each rollout with the nearest unclaimed process in that window.
 * Everything not matched stays "unknown" (desktop/app-server threads share one long-lived process).
 */
function bindProcesses(sessions, procs, now) {
  for (const s of sessions) {
    if (s.pidConfidence === 'best-effort' && procs.byPid.has(s.pid)) s.alive = true;
  }
  if (!procs.ok) {
    for (const s of sessions) if (s.headless) s.alive = null;
    return;
  }
  const cands = procs.list.filter((p) => /codex/i.test(p.name) && HEADLESS_CMD.test(p.cmd || ''));
  const claimed = new Set();
  const heads = sessions.filter((s) => s.headless).sort((a, b) => (a.metaTs || 0) - (b.metaTs || 0));
  for (const s of heads) {
    if (s.pid && procs.byPid.has(s.pid)) {
      claimed.add(s.pid);
      s.alive = true;
      continue;
    }
    s.pid = null;
    s.pidConfidence = null;
    // A command line that names the thread (e.g. `codex exec resume <id>`) is a certain match.
    const named = s.id.length >= 16 ? cands.find((p) => !claimed.has(p.pid) && p.cmd.includes(s.id)) : null;
    if (named) {
      claimed.add(named.pid);
      s.pid = named.pid;
      s.pidConfidence = 'exact';
      s.alive = true;
      continue;
    }
    if (!s.metaTs) continue;
    let best = null;
    for (const p of cands) {
      if (claimed.has(p.pid) || !p.start) continue;
      const lead = s.metaTs - p.start; // process starts before the rollout
      if (lead < -2000 || lead > 45000) continue;
      if (!best || Math.abs(lead) < Math.abs(s.metaTs - best.start)) best = p;
    }
    if (best) {
      claimed.add(best.pid);
      s.pid = best.pid;
      s.pidConfidence = 'best-effort';
      s.alive = true;
    } else if (now - s.metaTs < 20000 || now - (s.fileMtime || 0) < 60000) {
      // Too fresh to say (the process table may not have caught up), or the rollout is still being written —
      // e.g. a resumed thread whose original start time matches no process. Do not call it dead.
      s.alive = null;
    } else {
      s.alive = false; // headless run, nothing matching, rollout quiet: it has exited
    }
  }
  for (const s of sessions) if (!s.headless) s.alive = null;
}

module.exports = {
  name: 'codex',
  discover,
  create,
  bindProcesses,
  findLimitReading,
  parseLine(line) {
    if (SKIP.test(line.slice(0, 200)) && !line.includes('"rate_limits"')) return null;
    try {
      return JSON.parse(line);
    } catch {
      return null;
    }
  },
  applyRecord,
};
