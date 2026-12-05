'use strict';
/* Agent Monitor UI. All data is rendered through textContent / text nodes — never innerHTML —
   because transcripts can contain arbitrary markup. */
(() => {
  const $ = (s) => document.querySelector(s);

  function h(tag, props, ...kids) {
    const e = document.createElement(tag);
    if (props) {
      for (const [k, v] of Object.entries(props)) {
        if (v == null || v === false) continue;
        if (k === 'class') e.className = v;
        else if (k === 'text') e.textContent = v;
        else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
        else e.setAttribute(k, v === true ? '' : v);
      }
    }
    for (const kid of kids.flat(Infinity)) {
      if (kid == null || kid === false) continue;
      e.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
    }
    return e;
  }

  const STATUS = {
    waiting: { label: 'Needs you', glyph: '?', rank: 0 },
    failed: { label: 'Failed', glyph: '✕', rank: 1 },
    interrupted: { label: 'Interrupted', glyph: '!', rank: 1 },
    stalled: { label: 'Stalled', glyph: '⏸', rank: 2 },
    running: { label: 'Running', glyph: '▶', rank: 3 },
    idle: { label: 'Idle', glyph: '●', rank: 4 },
    completed: { label: 'Completed', glyph: '✓', rank: 5 },
    ended: { label: 'Ended', glyph: '–', rank: 6 },
  };
  const ATTENTION = new Set(['waiting', 'failed', 'interrupted', 'stalled']);
  const FINISHED = new Set(['completed', 'ended', 'failed', 'interrupted']);
  const AGENT_NAME = { claude: 'Claude Code', codex: 'Codex' };

  const NO_REPO = '(no git repository)';
  const projectOf = (s) => s.project || NO_REPO;
  function loadPref(k) {
    try { return localStorage.getItem('amd.' + k) || ''; } catch { return ''; }
  }
  function savePref(k, v) {
    try { v ? localStorage.setItem('amd.' + k, v) : localStorage.removeItem('amd.' + k); } catch { /* storage unavailable */ }
  }

  const state = {
    sessions: new Map(),
    raw: new Map(), // key -> raw JSON string, used as a cheap change signature
    meta: null,
    tab: 'active',
    q: '',
    agent: '',
    project: loadPref('project'),
    group: 'project',
    selected: null,
    detail: null,
    connected: false,
  };

  // ---- formatting ----
  const ago = (ts, now = Date.now()) => {
    if (!ts) return '—';
    const s = Math.max(0, Math.round((now - ts) / 1000));
    if (s < 5) return 'just now';
    if (s < 60) return `${s}s ago`;
    const m = Math.floor(s / 60);
    if (m < 60) return `${m}m ago`;
    const hr = Math.floor(m / 60);
    if (hr < 48) return `${hr}h ${m % 60}m ago`;
    return `${Math.floor(hr / 24)}d ago`;
  };
  const clock = (ts) => (ts ? new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '');
  const kfmt = (n) => (n == null ? '—' : n >= 1e6 ? (n / 1e6).toFixed(1) + 'M' : n >= 1e3 ? (n / 1e3).toFixed(n >= 1e4 ? 0 : 1) + 'k' : String(n));
  const timeEl = (ts, cls) => h('time', { class: 'ago ' + (cls || ''), 'data-ts': ts || '', text: ago(ts) });
  const title = (s) => (s.name || (s.task || '').split('\n')[0] || s.id.slice(0, 8)).slice(0, 160);

  // ---- filtering ----
  function visible() {
    const q = state.q.trim().toLowerCase();
    return [...state.sessions.values()].filter((s) => {
      if (state.agent && s.agent !== state.agent) return false;
      if (state.project && projectOf(s) !== state.project) return false;
      if (state.tab === 'active' && FINISHED.has(s.status) && !s.blocked) return false;
      if (state.tab === 'attention' && !(ATTENTION.has(s.status) || s.blocked)) return false;
      if (state.tab === 'finished' && !FINISHED.has(s.status)) return false;
      if (q) {
        const hay = [s.name, s.task, s.branch, s.project, s.worktree, s.cwd, s.id, s.pid, s.model, s.activity && s.activity.text].join(' ').toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }
  const urgency = (s) => (s.blocked && !FINISHED.has(s.status) ? -1 : STATUS[s.status] ? STATUS[s.status].rank : 9);
  const byUrgency = (a, b) => urgency(a) - urgency(b) || (b.lastActivityAt || 0) - (a.lastActivityAt || 0);

  // ---- rendering ----
  let raf = 0;
  const schedule = () => {
    if (!raf) raf = requestAnimationFrame(() => { raf = 0; render(); });
  };

  function renderTabs() {
    const all = [...state.sessions.values()].filter((s) => (!state.agent || s.agent === state.agent) && (!state.project || projectOf(s) === state.project));
    const count = {
      active: all.filter((s) => !FINISHED.has(s.status) || s.blocked).length,
      attention: all.filter((s) => ATTENTION.has(s.status) || s.blocked).length,
      finished: all.filter((s) => FINISHED.has(s.status)).length,
      all: all.length,
    };
    const defs = [['active', 'Active'], ['attention', 'Needs attention'], ['finished', 'Finished'], ['all', 'All']];
    const box = $('#tabs');
    box.replaceChildren(
      ...defs.map(([id, label]) =>
        h('button', { class: 'tab' + (id === 'attention' && count.attention ? ' attn' : ''), role: 'tab', 'aria-selected': String(state.tab === id), onclick: () => { state.tab = id; render(); } }, label, h('b', { text: count[id] })),
      ),
    );
  }

  // Options are rebuilt only when the set of projects (or counts) changes, so an open dropdown is not disturbed.
  function renderProjects() {
    const counts = new Map();
    for (const s of state.sessions.values()) {
      if (state.agent && s.agent !== state.agent) continue;
      counts.set(projectOf(s), (counts.get(projectOf(s)) || 0) + 1);
    }
    if (state.project && !counts.has(state.project) && state.sessions.size) {
      state.project = '';
      savePref('project', '');
    }
    const names = [...counts.keys()].sort((a, b) => a.localeCompare(b));
    const sig = names.map((n) => n + ':' + counts.get(n)).join('|') + '#' + state.project;
    const sel = $('#project');
    if (sel.dataset.sig === sig) return;
    sel.dataset.sig = sig;
    sel.replaceChildren(h('option', { value: '', text: 'All projects' }), ...names.map((n) => h('option', { value: n, text: `${n} (${counts.get(n)})` })));
    sel.value = state.project;
  }

  function planBlock(s) {
    if (!s.plan.total) return null;
    const pct = Math.round((s.plan.done / s.plan.total) * 100);
    const bar = h('div', { class: 'bar', role: 'progressbar', 'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-valuenow': String(pct), 'aria-label': 'Plan progress' }, h('i'));
    bar.firstChild.style.width = pct + '%';
    return h('div', { class: 'plan' }, bar, h('div', { class: 'txt' }, h('b', { text: `${s.plan.done}/${s.plan.total}` }), s.plan.active ? ` · ${s.plan.active}` : ' steps done'));
  }

  function testChip(t) {
    if (!t) return null;
    const ok = t.status === 'passed';
    const bad = t.status === 'failed';
    return h('span', { class: 'chip ' + (bad ? 'warn' : ok ? 'ok' : ''), title: `${t.kind}: ${t.summary}\n${t.command}` }, `${bad ? '✕' : ok ? '✓' : '·'} ${t.kind} ${t.summary}`.slice(0, 60));
  }

  function card(s) {
    const st = STATUS[s.status] || STATUS.ended;
    const act = s.activity || {};
    const pidLabel = s.pid ? `${s.pidConfidence === 'best-effort' ? '~' : ''}pid ${s.pid}` : null;
    const live = s.status === 'running' || s.status === 'waiting' || s.status === 'stalled';
    const el = h(
      'article',
      { class: `card s-${s.status}${s.blocked ? ' blocked' : ''}${state.selected === s.key ? ' sel' : ''}`, tabindex: '0', role: 'button', 'data-key': s.key, 'aria-label': `${AGENT_NAME[s.agent] || s.agent} session ${title(s)}, ${st.label}`, onclick: () => openDrawer(s.key), onkeydown: (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openDrawer(s.key); } } },
      h('div', { class: 'row' },
        h('span', { class: 'agent ' + s.agent, text: AGENT_NAME[s.agent] || s.agent }),
        s.headless ? h('span', { class: 'chip', text: 'headless' }) : null,
        h('span', { class: 'spacer' }),
        h('span', { class: 'pill' }, h('span', { class: 'g', 'aria-hidden': 'true', text: st.glyph }), st.label),
      ),
      h('div', { class: 'title', text: title(s) }),
      h('div', { class: 'chips' },
        s.branch ? h('span', { class: 'chip br', title: 'Git branch (read from .git/HEAD)', text: (s.detached ? '⌖ ' : '⎇ ') + s.branch }) : null,
        s.worktree ? h('span', { class: 'chip', title: s.cwd || '', text: 'wt ' + s.worktree }) : null,
        pidLabel ? h('span', { class: 'chip', title: s.pidConfidence === 'best-effort' ? 'PID matched by start time — best effort' : 'PID from the agent’s own registry', text: pidLabel }) : null,
        s.model ? h('span', { class: 'chip', text: s.model }) : null,
      ),
      s.statusReason && (live || s.status === 'failed' || s.status === 'interrupted') ? h('div', { class: 'reason' + (s.status === 'failed' || s.status === 'interrupted' ? ' bad' : ''), text: s.statusReason }) : null,
      act.text ? h('div', { class: 'activity', title: act.text }, h('span', { class: 'k', text: act.inFlight && live ? '▸ ' : '' }), act.text) : null,
      planBlock(s),
      s.blockers.length ? h('div', { class: 'bl', title: s.blockers.map((b) => b.text).join('\n'), text: `⚠ ${s.blockers[s.blockers.length - 1].text}` }) : null,
      h('div', { class: 'foot' },
        testChip(s.lastTest),
        s.counts.tools ? h('span', { text: `${s.counts.tools} tool calls` }) : null,
        s.tokens && s.tokens.contextUsed ? h('span', { title: 'Context used by the last request', text: `ctx ${kfmt(s.tokens.contextUsed)}` + (s.tokens.contextWindow ? ` (${Math.round((s.tokens.contextUsed / s.tokens.contextWindow) * 100)}%)` : '') }) : null,
        h('span', { class: 'spacer' }),
        timeEl(s.lastActivityAt),
      ),
    );
    return el;
  }

  // Incremental rendering: a card node is rebuilt only when its data (or selection) changed, and a
  // container is touched only when its child order changed. Sessions update every second or so; a
  // full rebuild would drop clicks and focus mid-interaction.
  const cardCache = new Map(); // key -> {sig, node}
  const groupCache = new Map(); // name -> {section, head, grid}

  function cardFor(s) {
    const sig = state.raw.get(s.key) + (state.selected === s.key ? '|sel' : '');
    const hit = cardCache.get(s.key);
    if (hit && hit.sig === sig) return hit.node;
    const node = card(s);
    cardCache.set(s.key, { sig, node });
    return node;
  }

  function syncChildren(parent, desired) {
    const cur = parent.children;
    if (cur.length === desired.length && desired.every((n, i) => cur[i] === n)) return;
    parent.replaceChildren(...desired);
  }

  function render() {
    renderProjects();
    renderTabs();
    const list = visible().sort(byUrgency);
    const main = $('#main');
    for (const k of [...cardCache.keys()]) if (!state.sessions.has(k)) cardCache.delete(k);

    if (!list.length) {
      main.replaceChildren(
        h('div', { class: 'empty' },
          h('strong', { text: state.sessions.size ? 'No sessions match this filter' : state.connected ? 'No sessions found yet' : 'Waiting for the monitor…' }),
          state.sessions.size ? 'Try another tab or clear the search.' : 'Start a Claude Code or Codex session and it will appear here automatically.',
        ),
      );
      groupCache.clear();
    } else if (state.group === 'none') {
      let grid = main.firstElementChild && main.firstElementChild.classList.contains('flat') ? main.firstElementChild : null;
      if (!grid) {
        grid = h('div', { class: 'grid flat' });
        main.replaceChildren(grid);
      }
      syncChildren(grid, list.map(cardFor));
      groupCache.clear();
    } else {
      const groups = new Map();
      for (const s of list) {
        const k = s.project || '(no git repository)';
        if (!groups.has(k)) groups.set(k, []);
        groups.get(k).push(s);
      }
      const ordered = [...groups.entries()].sort((a, b) => byUrgency(a[1][0], b[1][0]) || a[0].localeCompare(b[0]));
      const sections = ordered.map(([name, items]) => {
        let g = groupCache.get(name);
        if (!g) {
          g = { section: h('section', { class: 'group' }), head: h('h2'), grid: h('div', { class: 'grid' }) };
          g.section.append(g.head, g.grid);
          groupCache.set(name, g);
        }
        const branches = new Set(items.map((i) => i.branch).filter(Boolean)).size;
        const label = `${items.length} session${items.length === 1 ? '' : 's'} · ${branches} branch${branches === 1 ? '' : 'es'}`;
        if (g.head.dataset.sig !== name + label) {
          g.head.replaceChildren(name, h('span', { class: 'n', text: label }));
          g.head.dataset.sig = name + label;
        }
        syncChildren(g.grid, items.map(cardFor));
        return g.section;
      });
      for (const k of [...groupCache.keys()]) if (!groups.has(k)) groupCache.delete(k);
      if (main.firstElementChild && main.firstElementChild.classList.contains('flat')) main.replaceChildren();
      if (main.querySelector(':scope > .empty')) main.replaceChildren();
      syncChildren(main, sections);
    }
    renderBanner();
  }

  function renderBanner() {
    const b = $('#banner');
    const m = state.meta;
    if (m && m.processScan && !m.processScan.ok && m.processScan.error) {
      b.hidden = false;
      b.textContent = 'Process scan unavailable — liveness is being inferred from log activity only. ' + (m.processScan.error || '');
    } else b.hidden = true;
  }

  // ---- drawer ----
  let lastFocus = null;
  function openDrawer(key) {
    lastFocus = document.activeElement;
    state.selected = key;
    state.detail = null;
    $('#drawer').hidden = false;
    $('#scrim').hidden = false;
    renderDrawer();
    fetchDetail();
    render();
    $('#drawer').querySelector('.x')?.focus();
  }
  function closeDrawer() {
    state.selected = null;
    state.detail = null;
    $('#drawer').hidden = true;
    $('#scrim').hidden = true;
    render();
    if (lastFocus && document.contains(lastFocus)) lastFocus.focus();
  }
  async function fetchDetail() {
    const key = state.selected;
    if (!key) return;
    try {
      const r = await fetch('/api/sessions/' + encodeURIComponent(key), { cache: 'no-store' });
      if (!r.ok) throw new Error(String(r.status));
      const d = await r.json();
      if (state.selected === key) {
        state.detail = d;
        renderDrawer();
      }
    } catch {
      /* the next update retries */
    }
  }
  let detailTimer = 0;
  const refreshDetailSoon = () => {
    if (!state.selected || detailTimer) return;
    detailTimer = setTimeout(() => { detailTimer = 0; fetchDetail(); }, 1200);
  };

  function iconFor(status) {
    return status === 'completed' ? h('span', { class: 'ic done', text: '✓' }) : status === 'in_progress' ? h('span', { class: 'ic act', text: '▶' }) : status === 'cancelled' ? h('span', { class: 'ic pend', text: '–' }) : h('span', { class: 'ic pend', text: '○' });
  }

  function renderDrawer() {
    const body = $('#drawer-body');
    const s = state.detail || state.sessions.get(state.selected);
    if (!s) return;
    const st = STATUS[s.status] || STATUS.ended;
    const section = (name, content, note) => (content ? h('section', { class: 'sec' }, h('h3', { text: name }), content, note ? h('div', { class: 'note', text: note }) : null) : null);
    const detail = !!state.detail;

    const plan = s.plan.items.length ? h('ul', { class: 'list' }, s.plan.items.map((i) => h('li', null, iconFor(i.status), h('span', { class: 'tx', text: i.content }), h('span')))) : null;
    const ms = s.milestones && s.milestones.length ? h('ul', { class: 'list' }, [...s.milestones].reverse().map((m) => h('li', null, h('span', { class: 'ic done', text: '◆' }), h('span', { class: 'tx', text: m.text }), h('span', { class: 't', text: clock(m.ts) })))) : null;
    const tests = s.tests && s.tests.length ? h('ul', { class: 'list' }, [...s.tests].reverse().map((t) => h('li', { title: t.command }, h('span', { class: 'ic ' + (t.status === 'passed' ? 'done' : t.status === 'failed' ? 'bad' : 'pend'), text: t.status === 'passed' ? '✓' : t.status === 'failed' ? '✕' : '·' }), h('span', { class: 'tx', text: `${t.kind}: ${t.summary}${t.durationMs ? ` · ${(t.durationMs / 1000).toFixed(1)}s` : ''}` }), h('span', { class: 't', text: clock(t.ts) })))) : null;
    const blk = s.blockers && s.blockers.length ? h('ul', { class: 'list' }, [...s.blockers].reverse().map((b) => h('li', null, h('span', { class: 'ic ' + (b.open ? (b.severity === 'blocking' ? 'bad' : 'warn') : 'pend'), text: b.open ? '⚠' : '✓' }), h('span', { class: 'tx', text: `${b.kind}: ${b.text}${b.open ? '' : ' (resolved)'}` }), h('span', { class: 't', text: clock(b.ts) })))) : null;
    const tl = s.timeline && s.timeline.length ? h('ul', { class: 'list tl' }, [...s.timeline].reverse().slice(0, 80).map((e) => h('li', null, h('span', { class: 'k ' + e.kind, text: e.kind }), h('span', { class: 'tx', text: `${clock(e.ts)}  ${e.text}` })))) : null;
    const files = s.files && s.files.length ? h('ul', { class: 'list' }, s.files.slice(0, 40).map((f) => h('li', null, h('span', { class: 'ic pend', text: '✎' }), h('span', { class: 'tx', text: f }), h('span')))) : null;

    const kv = (pairs) => h('dl', { class: 'kv' }, pairs.filter((p) => p[1] != null && p[1] !== '').map(([k, v]) => [h('dt', { text: k }), h('dd', { text: String(v) })]));

    const parts = [
      h('div', { class: 'dh' },
        h('div', { class: 'row' },
          h('span', { class: 'agent ' + s.agent, text: AGENT_NAME[s.agent] || s.agent }),
          h('span', { class: 'spacer' }),
          h('span', { class: `pill s-${s.status}` }, h('span', { class: 'g', 'aria-hidden': 'true', text: st.glyph }), st.label),
          h('button', { class: 'x', onclick: closeDrawer, 'aria-label': 'Close details' }, 'Close ✕'),
        ),
        h('h2', { text: title(s) }),
        s.statusReason ? h('div', { class: 'reason' + (s.status === 'failed' ? ' bad' : ''), text: s.statusReason }) : null,
      ),
      s.task ? h('section', { class: 'sec' }, h('h3', { text: 'Task' }), h('div', { class: 'task', text: s.task })) : null,
      s.finalMessage ? h('section', { class: 'sec' }, h('h3', { text: 'Final message' }), h('div', { class: 'task', text: s.finalMessage })) : null,
      section(`Plan · ${s.plan.done}/${s.plan.total}`, plan),
      section('Blockers', blk, s.unresolvedAtEnd ? `${s.unresolvedAtEnd} issue(s) were still open when this session ended.` : null),
      section('Tests & checks', tests),
      section('Milestones', ms),
      section('Files changed', files, s.counts.files > 40 ? `Showing 40 of ${s.counts.files}` : null),
      section('Where', kv([
        ['Project', s.project], ['Worktree', s.worktree], ['Branch', s.branch ? s.branch + (s.detached ? ' (detached)' : '') : null], ['Directory', s.cwd],
        ['PID', s.pid ? `${s.pid}${s.pidConfidence === 'best-effort' ? ' (best effort, matched by start time)' : ''}` : 'unknown'],
        ['Process', s.alive === true ? 'running' : s.alive === false ? 'not running' : 'unknown'],
      ])),
      section('Session', kv([
        ['Session ID', s.id], ['Mode', [s.kind, s.entrypoint].filter(Boolean).join(' · ')], ['Model', s.model], ['Version', s.version], ['Permissions', s.permissionMode],
        ['Started', s.startedAt ? new Date(s.startedAt).toLocaleString() : null], ['Last activity', s.lastActivityAt ? new Date(s.lastActivityAt).toLocaleString() : null],
        ['Tool calls', `${s.counts.tools} (${s.counts.errors} failed)`], ['Turns', s.counts.turns],
        ['Tokens', s.tokens ? `in ${kfmt(s.tokens.input)} · cached ${kfmt(s.tokens.cacheRead)} · out ${kfmt(s.tokens.output)}` : null],
        ['Rate limit used', s.tokens && s.tokens.rateUsedPct != null ? s.tokens.rateUsedPct + '%' : null],
        ['Log file', s.source],
      ]), s.historyTruncated ? 'This transcript is very large; only its beginning and most recent part were read.' : null),
      detail ? section('Recent activity', tl) : h('section', { class: 'sec' }, h('div', { class: 'note', text: 'Loading timeline…' })),
      h('div', { class: 'sec' }, h('div', { class: 'note', text: 'Read-only view. Nothing here can send input to or stop this session.' })),
    ];
    body.replaceChildren(...parts.filter(Boolean)); // replaceChildren would print a literal "null"
  }

  // ---- live connection ----
  function setConn(kind, text) {
    const c = $('#conn');
    c.className = 'conn ' + kind;
    $('#conn-text').textContent = text;
  }

  function connect() {
    const es = new EventSource('/api/events');
    es.onopen = () => { state.connected = true; setConn('live', 'Live'); };
    es.onerror = () => { state.connected = false; setConn('down', 'Reconnecting…'); };
    es.addEventListener('snapshot', (e) => {
      const d = JSON.parse(e.data);
      state.sessions = new Map(d.sessions.map((s) => [s.key, s]));
      state.raw = new Map(d.sessions.map((s) => [s.key, JSON.stringify(s)]));
      state.meta = d.meta;
      schedule();
      if (state.selected) refreshDetailSoon();
    });
    es.addEventListener('session', (e) => {
      const s = JSON.parse(e.data);
      state.sessions.set(s.key, s);
      state.raw.set(s.key, e.data);
      schedule();
      if (state.selected === s.key) refreshDetailSoon();
    });
    es.addEventListener('remove', (e) => {
      const k = JSON.parse(e.data).key;
      state.sessions.delete(k);
      state.raw.delete(k);
      schedule();
    });
    es.addEventListener('meta', (e) => { state.meta = JSON.parse(e.data); renderBanner(); });
  }

  // ---- wiring ----
  $('#q').addEventListener('input', (e) => { state.q = e.target.value; schedule(); });
  $('#project').addEventListener('change', (e) => { state.project = e.target.value; savePref('project', state.project); schedule(); });
  $('#agent').addEventListener('change', (e) => { state.agent = e.target.value; schedule(); });
  $('#group').addEventListener('change', (e) => { state.group = e.target.value; schedule(); });
  $('#scrim').addEventListener('click', closeDrawer);
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && state.selected) closeDrawer(); });
  // keep "5s ago" labels moving without re-rendering the whole page
  setInterval(() => {
    const now = Date.now();
    for (const t of document.querySelectorAll('time.ago')) t.textContent = ago(Number(t.dataset.ts) || 0, now);
  }, 1000);

  render();
  connect();
})();
