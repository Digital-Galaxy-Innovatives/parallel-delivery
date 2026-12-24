'use strict';
// Pure view logic for the monitor page. Loads as window.AMView in the browser
// and through module.exports in Node (unit-tested in test/view.test.js).
(function () {
  const NO_PROJECT = '(no git repository)';
  const FALLBACK = 'No details yet';
  const URGENCY = { need: 0, fail: 1, stuck: 2, run: 3, idle: 4, done: 5 };
  const FILTER_STATES = { need: ['need'], run: ['run'], fail: ['fail', 'stuck'], idle: ['idle'], done: ['done'] };
  const LABELS = { need: 'Needs you', run: 'Working', stuck: 'Stuck', fail: 'Failed', idle: 'Idle', done: 'Done' };

  const str = (v) => (typeof v === 'string' ? v : '');
  const finite = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

  function stateOf(s) {
    const st = s.status;
    if (st === 'failed' || st === 'interrupted') return 'fail';
    if (st === 'completed' || st === 'ended') return 'done';
    if (st === 'waiting') return 'need';
    if ((s.blockers || []).some((b) => b && b.open && b.severity === 'blocking')) return 'need';
    if (st === 'running') return 'run';
    if (st === 'stalled') return 'stuck';
    return 'idle';
  }

  function stateLabel(s) {
    if (s.status === 'interrupted') return 'Stopped';
    return LABELS[stateOf(s)];
  }

  // ---- markdown: only [text](https://…) links; everything else is plain text ----
  const LINK = /\[([^\]]*)\]\(((?:[^()\s]|\([^()\s]*\))*)\)/g;
  const plain = (t) => t.replace(/\*\*([^*]+)\*\*/g, '$1').replace(/`([^`]+)`/g, '$1');

  function mdSegments(input) {
    const src = str(input);
    const out = [];
    const push = (text, href) => {
      if (!text) return;
      out.push(href ? { text, href } : { text });
    };
    let last = 0;
    let m;
    LINK.lastIndex = 0;
    while ((m = LINK.exec(src))) {
      push(plain(src.slice(last, m.index)));
      const https = /^https:\/\/[^\s]+$/i.test(m[2]);
      push(plain(m[1]) || (https ? m[2] : ''), https ? m[2] : undefined);
      last = m.index + m[0].length;
    }
    push(plain(src.slice(last)));
    return out;
  }

  const mdToText = (input) => mdSegments(input).map((x) => x.text).join('');

  function shortModel(model, agent) {
    const m = str(model).toLowerCase();
    if (agent === 'codex' || /codex/.test(m)) return 'Codex';
    const hit = /(opus|sonnet|haiku)/.exec(m);
    if (hit) return hit[1][0].toUpperCase() + hit[1].slice(1);
    return m ? str(model) : null;
  }

  function ago(ts, now = Date.now()) {
    if (!ts) return '';
    const sec = Math.max(0, Math.floor((now - ts) / 1000));
    if (sec < 10) return 'just now';
    if (sec < 60) return `${sec} s ago`;
    const min = Math.floor(sec / 60);
    if (min < 60) return `${min} min ago`;
    const hr = Math.floor(min / 60);
    if (hr < 48) return `${hr} h ago`;
    return `${Math.floor(hr / 24)} d ago`;
  }

  const title = (s) => (s.name || str(s.task).split('\n')[0] || str(s.id).slice(0, 8)).slice(0, 160);

  // ---- bubble ----
  function clip(text) {
    const t = mdToText(text).replace(/\s+/g, ' ').trim();
    return t.length > 160 ? t.slice(0, 159) + '…' : t;
  }
  const firstSentence = (t) => {
    const flat = mdToText(t).replace(/\s+/g, ' ').trim();
    const m = /^.*?[.!?](?=\s|$)/.exec(flat);
    return m ? m[0] : flat;
  };
  const stripQuestion = (t) => str(t).replace(/^Waiting for your answer:\s*/, '').replace(/^Asking:\s*/, '');

  function lastOf(arr, pred) {
    const a = arr || [];
    for (let i = a.length - 1; i >= 0; i--) if (pred(a[i])) return a[i];
    return undefined;
  }

  function bubbleFor(s, now = Date.now()) {
    const make = (heading, text, tone) => {
      const c = clip(text || '');
      return { heading, text: c || FALLBACK, tone };
    };
    const state = stateOf(s);
    const reason = str(s.statusReason);
    if (state === 'need' || state === 'fail') {
      const limited = lastOf(s.blockers, (b) => hasBlockerReset(b, now));
      if (limited) return { heading: 'Rate limited', text: `${clip(limited.text) || 'Limit hit'} · ${resetLabel(limited.resetsAt, now)}`, tone: 'err' };
    }
    if (state === 'need') {
      const b = lastOf(s.blockers, (x) => x && x.open && x.severity === 'blocking');
      if (b && b.kind === 'question') return make('Asking you', stripQuestion(b.text), 'ask');
      if (s.status === 'waiting') return make('Waiting for approval', reason, 'ask');
      return make('Blocked', b && b.text ? b.text : reason, 'ask');
    }
    if (state === 'fail') {
      const ob = lastOf(s.blockers, (x) => x && x.open && str(x.text).trim());
      if (ob) return make('What went wrong', stripQuestion(ob.text), 'err');
      const t = s.lastTest;
      if (t && t.status === 'failed') return make('What went wrong', `${t.kind || 'test'}: ${str(t.summary) || 'failed'}`.trim(), 'err');
      const bg = ((s.background && s.background.items) || []).find((i) => i && i.status === 'failed');
      if (bg) {
        const code = bg.exitCode != null ? ` (exit ${bg.exitCode})` : '';
        return make('What went wrong', `${str(bg.description) || str(bg.command) || 'Background task'} failed${code}`, 'err');
      }
      return make('What went wrong', reason || (s.status === 'interrupted' ? 'Stopped before finishing' : ''), 'err');
    }
    if (state === 'stuck') return make('Stuck', reason, 'err');
    if (state === 'run') {
      const bgRun = ((s.background && s.background.items) || []).find((i) => i && i.status === 'running');
      const text = (s.plan && s.plan.active)
        || (bgRun && (bgRun.description || bgRun.command))
        || (s.activity && s.activity.text)
        || str(s.task).split('\n')[0];
      return make('Doing now', text, 'now');
    }
    const fm = firstSentence(s.finalMessage);
    if (fm) return make('Last message', fm, 'quiet');
    return make('Task', str(s.task).split('\n')[0], 'quiet');
  }

  let resetTime;
  let resetDayAndTime;

  function resetLabel(resetsAt, now) {
    if (finite(resetsAt) == null || resetsAt <= now) return '';
    const reset = new Date(resetsAt);
    const formatter = reset.toDateString() === new Date(now).toDateString()
      ? (resetTime ??= new Intl.DateTimeFormat([], { hour: 'numeric', minute: '2-digit' }))
      : (resetDayAndTime ??= new Intl.DateTimeFormat([], { weekday: 'short', hour: 'numeric', minute: '2-digit' }));
    return `resets ${formatter.format(reset)}`;
  }

  function hasBlockerReset(blocker, now) {
    return blocker?.open && blocker.kind === 'rate-limit' && finite(blocker.resetsAt) != null && blocker.resetsAt > now;
  }

  function blockerReset(blocker, now = Date.now()) {
    return hasBlockerReset(blocker, now) ? resetLabel(blocker.resetsAt, now) : '';
  }

  function countdownText(until, now) {
    if (finite(until) == null || until <= now) return '';
    return `in ${dur(Math.ceil((until - now) / 1000) * 1000)}`;
  }

  function usageWindow(window, label, spokenLabel, threshold, now) {
    const used = finite(window?.used);
    const status = used != null && used >= threshold ? 'over limit' : used >= 75 ? 'near limit' : '';
    const reset = resetLabel(window?.resetsAt, now);
    const value = used == null ? 'unknown' : `${used}%`;
    const speech = [spokenLabel, used == null ? 'usage unknown' : `${value} used`, reset, status].filter(Boolean).join(', ');
    return { label, value, ratio: used == null ? null : Math.min(1, used / 100), reset, status, speech };
  }

  function limitsRows(data, now) {
    if (!data) return [];
    const rows = [];
    for (const [agent, label] of [['codex', 'Codex'], ['claude', 'Claude']]) {
      const record = data[agent];
      if (!record && !(agent === 'claude' && data.claudeEnabled && data.codex)) continue;
      const readingAt = record?.readingAt ?? null;
      const hit = record?.hit;
      const reset = resetLabel(hit?.resetsAt, now);
      let message = '';
      if (hit) message = [agent === 'claude' ? '5-hour limit hit' : 'Rate limit hit', reset].filter(Boolean).join(' · ');
      else if (readingAt == null) message = 'No limit hit';
      const windows = readingAt == null ? [] : [
        usageWindow(record.short, '5h', '5-hour window', data.threshold, now),
        usageWindow(record.long, 'week', 'weekly window', data.threshold, now),
      ];
      rows.push({
        agent, label, readingAt, windows, message, setup: agent === 'claude' && readingAt == null,
        countdownAt: hit?.until ?? null,
        countdownPrefix: hit && hit.resetsAt == null ? 'clears ' : '',
      });
    }
    for (const label of data.otherTools || []) {
      rows.push({ label, message: 'not tracked', explanation: 'keeps no local usage record; it is switched away from only when it reports a limit error' });
    }
    return rows;
  }

  // ---- background commands: what one running item's line shows ----
  const pad2 = (n) => String(n).padStart(2, '0');
  /** Elapsed time: '45 s', '3m 12s', '1h 05m'. null for a missing, non-finite or negative span. */
  function dur(ms) {
    if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return null;
    const sec = Math.floor(ms / 1000);
    if (sec < 60) return `${sec} s`;
    const m = Math.floor(sec / 60);
    return m < 60 ? `${m}m ${pad2(sec % 60)}s` : `${Math.floor(m / 60)}h ${pad2(m % 60)}m`;
  }

  /** 'no output for 12 min' once `lastOutputAt` is `stallMs` or more behind `now`; else null. */
  function quietText(lastOutputAt, now, stallMs) {
    const lo = finite(lastOutputAt);
    const limit = finite(stallMs) != null && stallMs > 0 ? stallMs : 600000;
    if (lo == null || now - lo < limit) return null;
    return `no output for ${Math.floor((now - lo) / 60000)} min`;
  }

  /** True when a line built as quiet (`wasQuiet`) or not no longer matches the clock. */
  const quietFlipped = (lastOutputAt, wasQuiet, now, stallMs) => !!quietText(lastOutputAt, now, stallMs) !== !!wasQuiet;

  function bgLine(item, now, stallMs) {
    const it = item && typeof item === 'object' ? item : {};
    const flat = (t) => mdToText(t).replace(/\s+/g, ' ').trim();
    const raw = flat(it.description) || flat(str(it.command).split('\n')[0]) || 'Background command';
    const name = raw.length > 60 ? raw.slice(0, 59) + '…' : raw;
    const started = finite(it.startedAt);
    const elapsed = started != null && started <= now ? dur(now - started) : null;
    let progress = null;
    const p = it.progress && typeof it.progress === 'object' ? it.progress : null;
    if (p) {
      const done = finite(p.done);
      const total = finite(p.total);
      const pct = finite(p.pct);
      if (done != null && total != null && total > 0 && done >= 0) {
        progress = { ratio: Math.min(1, done / total), text: `${done}/${total}` };
      } else if (pct != null && pct >= 0) {
        progress = { ratio: Math.min(1, pct / 100), text: `${Math.round(Math.min(100, pct))}%` };
      }
    }
    const quiet = it.kind === 'monitor' ? null : quietText(it.lastOutputAt, now, stallMs);
    const line = !progress && !quiet ? clip(str(it.lastLine)) || null : null;
    return { name, elapsed, progress, quiet, line };
  }

  /** What a running line shows, as a change signature: never the elapsed time, but the newest `lastOutputAt`. */
  function bgLineSig(item, now, stallMs) {
    const l = bgLine(item, now, stallMs);
    const it = item && typeof item === 'object' ? item : {};
    // data-lo / data-quiet on the built line come from lastOutputAt, so a new value must rebuild the line.
    const lo = it.kind === 'monitor' ? null : finite(it.lastOutputAt);
    return [it.id, l.name, l.progress ? l.progress.text : '', !!l.quiet, l.line || '', lo == null ? '' : lo].join(':');
  }

  /** A span in words for screen readers: '45 seconds', '3 minutes', '1 hour 5 minutes'. null when unknown. */
  function spokenDur(ms) {
    if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return null;
    const sec = Math.floor(ms / 1000);
    const unit = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
    if (sec < 60) return unit(sec, 'second');
    const m = Math.floor(sec / 60);
    if (m < 60) return unit(m, 'minute');
    const h = Math.floor(m / 60);
    return m % 60 ? `${unit(h, 'hour')} ${unit(m % 60, 'minute')}` : unit(h, 'hour');
  }

  /** One running line as a sentence for assistive technology: 'npm test, 45 of 120, running 3 minutes'. */
  function bgSpeech(item, now, stallMs) {
    const l = bgLine(item, now, stallMs);
    const parts = [l.name];
    if (l.progress) parts.push(l.progress.text.replace('/', ' of ').replace('%', ' percent'));
    const lo = item && item.kind !== 'monitor' ? finite(item.lastOutputAt) : null;
    if (l.quiet && lo != null) parts.push(`no output for ${spokenDur(now - lo)}`);
    else {
      if (l.line) parts.push(`latest output ${l.line}`);
      const e = item && finite(item.startedAt) != null && item.startedAt <= now ? spokenDur(now - item.startedAt) : null;
      if (e) parts.push(`running ${e}`);
    }
    return parts.join(', ');
  }

  // ---- ordering and grouping ----
  const urgencyOf = (e) => URGENCY[e.state || stateOf(e)];
  const sessionOf = (e) => e.s || e;
  const byUrgency = (a, b) =>
    urgencyOf(a) - urgencyOf(b) || (sessionOf(b).lastActivityAt || 0) - (sessionOf(a).lastActivityAt || 0);

  function foldFamilies(list) {
    const byKey = new Map(list.map((s) => [s.key, s]));
    const isHelper = (s) => !!(s.subagent && s.parentKey);
    // Topmost reachable ancestor of a helper, or null on a cycle.
    const rootOf = (s) => {
      const seen = new Set([s.key]);
      let cur = s;
      while (isHelper(cur) && byKey.has(cur.parentKey)) {
        cur = byKey.get(cur.parentKey);
        if (seen.has(cur.key)) return null;
        seen.add(cur.key);
      }
      return cur;
    };
    const entries = new Map();
    const entryFor = (s, orphan) => {
      if (!entries.has(s.key)) entries.set(s.key, { s, state: stateOf(s), helpers: [], orphan });
      return entries.get(s.key);
    };
    for (const s of list) {
      const root = isHelper(s) ? rootOf(s) : s;
      if (root === s || !root) entryFor(s, !!s.subagent);
    }
    for (const s of list) {
      if (entries.has(s.key)) continue;
      const root = rootOf(s);
      entryFor(root, !!root.subagent).helpers.push({ s, state: stateOf(s) });
    }
    return [...entries.values()].sort(byUrgency);
  }

  function helperNote(helpers) {
    if (!helpers || !helpers.length) return null;
    const n = {};
    for (const h of helpers) n[h.state] = (n[h.state] || 0) + 1;
    const words = [['need', 'needs you', 'need you'], ['fail', 'failed'], ['stuck', 'stuck'], ['run', 'working'], ['idle', 'idle'], ['done', 'finished']];
    const parts = [];
    for (const [k, one, many] of words) {
      if (n[k]) parts.push(`${n[k]} helper${n[k] > 1 ? 's' : ''} ${n[k] > 1 ? many || one : one}`);
    }
    return parts.join(', ');
  }

  function counts(entries) {
    const c = { need: 0, run: 0, fail: 0, idle: 0, done: 0 };
    for (const e of entries) c[e.state === 'stuck' ? 'fail' : e.state]++;
    return c;
  }

  function groupRooms(entries) {
    const rooms = new Map();
    for (const e of entries) {
      const project = e.s.project || NO_PROJECT;
      if (!rooms.has(project)) rooms.set(project, { project, active: [], shelf: [], all: [] });
      const r = rooms.get(project);
      r.all.push(e);
      (e.state === 'idle' || e.state === 'done' ? r.shelf : r.active).push(e);
    }
    const stat = (r) => ({
      urgency: Math.min(...r.all.map(urgencyOf)),
      last: Math.max(...r.all.map((e) => e.s.lastActivityAt || 0)),
    });
    return [...rooms.values()]
      .map((r) => ({ r, k: stat(r) }))
      .sort((a, b) => a.k.urgency - b.k.urgency || b.k.last - a.k.last)
      .map(({ r }) => ({ project: r.project, active: r.active, shelf: r.shelf, counts: counts(r.all) }));
  }

  function roomLine(c) {
    return [['need', 'needs you'], ['run', 'working'], ['fail', 'failed'], ['idle', 'idle'], ['done', 'finished']]
      .filter(([k]) => c[k])
      .map(([k, w]) => `${c[k]} ${w}`)
      .join(' · ');
  }

  const api = {
    dur, quietText, quietFlipped, bgLine, bgLineSig, bgSpeech, spokenDur, stateOf, stateLabel, bubbleFor, mdSegments, mdToText, shortModel, ago, title,
    limitsRows, resetLabel, blockerReset, countdownText,
    URGENCY, byUrgency, foldFamilies, helperNote, counts, FILTER_STATES, groupRooms, roomLine,
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else globalThis.AMView = api;
})();
