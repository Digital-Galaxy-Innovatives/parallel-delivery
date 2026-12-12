'use strict';
/* Agent Monitor page. All data is rendered through textContent / text nodes — never innerHTML —
   because transcripts can contain arbitrary markup. View logic lives in shared/view.js (AMView),
   the robot in shared/robot.js (AMRobot) and the small DOM builders in ui.js (AMUI). */
(() => {
  const V = globalThis.AMView;
  const UI = globalThis.AMUI;
  const { h } = UI;
  const $ = (s) => document.querySelector(s);

  const STATUS = {
    waiting: { label: 'Needs you', glyph: '?' },
    failed: { label: 'Failed', glyph: '✕' },
    interrupted: { label: 'Interrupted', glyph: '!' },
    stalled: { label: 'Stalled', glyph: '⏸' },
    running: { label: 'Running', glyph: '▶' },
    idle: { label: 'Idle', glyph: '●' },
    completed: { label: 'Completed', glyph: '✓' },
    ended: { label: 'Ended', glyph: '–' },
  };
  const LIVE = new Set(['running', 'waiting', 'stalled']);
  const AGENT_NAME = { claude: 'Claude Code', codex: 'Codex' };
  const NO_REPO = '(no git repository)'; // the same name AMView.groupRooms gives
  const projectOf = (s) => s.project || NO_REPO;

  function loadPref(k) {
    try { return localStorage.getItem('amd.' + k) || ''; } catch { return ''; }
  }
  function savePref(k, v) {
    try { v ? localStorage.setItem('amd.' + k, v) : localStorage.removeItem('amd.' + k); } catch { /* storage unavailable */ }
  }
  const oneOf = (v, allowed) => (allowed.includes(v) ? v : '');

  const VIEWS = ['floor', 'cards'];
  const FILTERS = Object.keys(V.FILTER_STATES); // need, run, fail, idle, done
  const state = {
    sessions: new Map(),
    raw: new Map(), // key -> raw JSON string, used as a cheap change signature
    meta: null,
    q: '',
    agent: oneOf(loadPref('agent'), Object.keys(AGENT_NAME)),
    project: loadPref('project'),
    view: oneOf(loadPref('view'), VIEWS) || 'floor',
    filter: oneOf(loadPref('filter'), FILTERS),
    expanded: new Set(), // projects whose shelf is shown as desks
    children: new Map(), // parentKey -> [subagent summaries], rebuilt on every render
    selected: null,
    detail: null,
    connected: false,
  };

  // ---- formatting ----
  const clock = (ts) => (ts ? new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '');
  const kfmt = (n) => (n == null ? '—' : n >= 1e6 ? (n / 1e6).toFixed(1) + 'M' : n >= 1e3 ? (n / 1e3).toFixed(n >= 1e4 ? 0 : 1) + 'k' : String(n));
  const agoText = (ts, now) => V.ago(ts, now) || '—';
  const timeEl = (ts, cls) => h('time', { class: 'ago ' + (cls || ''), 'data-ts': ts || '', text: agoText(ts) });
  const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

  // ---- filtering: search, project and agent (the summary filter comes after folding) ----
  function scoped() {
    const q = state.q.trim().toLowerCase();
    return [...state.sessions.values()].filter((s) => {
      if (state.agent && s.agent !== state.agent) return false;
      if (state.project && projectOf(s) !== state.project) return false;
      if (q) {
        const hay = [s.name, s.task, s.branch, s.project, s.worktree, s.cwd, s.id, s.pid, s.model, s.activity && s.activity.text].join(' ').toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }

  function indexChildren() {
    state.children = new Map();
    for (const s of state.sessions.values()) {
      if (!s.parentKey) continue;
      if (!state.children.has(s.parentKey)) state.children.set(s.parentKey, []);
      state.children.get(s.parentKey).push(s);
    }
  }

  // ---- background commands (Bash/PowerShell run_in_background, Monitor watches) ----
  const BG = {
    running: { glyph: '▶', cls: 'act', label: 'running' },
    completed: { glyph: '✓', cls: 'done', label: 'completed' },
    failed: { glyph: '✕', cls: 'bad', label: 'failed' },
    stopped: { glyph: '■', cls: 'pend', label: 'stopped' },
    ended: { glyph: '–', cls: 'pend', label: 'no longer running' },
  };
  const bgName = (t) => t.description || (t.command || '').split('\n')[0] || t.id;
  const dur = (ms) => {
    if (ms == null || ms < 0) return null;
    const sec = Math.round(ms / 1000);
    if (sec < 60) return `${sec}s`;
    const m = Math.floor(sec / 60);
    return m < 60 ? `${m}m ${sec % 60}s` : `${Math.floor(m / 60)}h ${m % 60}m`;
  };

  /** Team hubs this session is being sent to (from the reporter's status in meta). */
  function sharedTo(key) {
    const r = state.meta && state.meta.report;
    return r ? r.filter((x) => (x.sharedKeys || []).includes(key)).map((x) => x.url) : [];
  }

  // ---- rendering ----
  let raf = 0;
  const schedule = () => {
    if (!raf) raf = requestAnimationFrame(() => { raf = 0; render(); });
  };

  // Incremental rendering: each session keeps its node, only the parts whose text changed are
  // updated, and a container is touched only when its child order changed. Sessions update every
  // second or so (a pending approval's reason counts up each second); rebuilding the nodes would
  // drop clicks and focus mid-interaction.
  const cardCache = new Map(); // key -> row: the view's items
  const needCache = new Map(); // key -> row: the needs-you banner's rows

  function rowFor(cache, key, create) {
    let row = cache.get(key);
    if (!row) cache.set(key, (row = create()));
    return row;
  }
  const setText = (el, text) => { if (el.textContent !== text) el.textContent = text; };
  /** Replaces a slot's content only when its signature changed. */
  function fill(slot, sig, build) {
    if (slot.dataset.sig === sig) return;
    slot.dataset.sig = sig;
    slot.replaceChildren(build());
  }
  const pose = (e) => `${e.s.agent}|${e.state}`;

  /**
   * Puts `desired` in `parent` in that order, moving only the nodes that are out of place. The node
   * holding focus is never moved (moving a node detaches it, which sends focus to <body>): the
   * others are arranged around it.
   */
  function syncChildren(parent, desired) {
    const cur = parent.children;
    if (cur.length === desired.length && desired.every((n, i) => cur[i] === n)) return;
    const want = new Set(desired);
    for (const c of [...cur]) if (!want.has(c)) c.remove();
    const active = document.activeElement;
    const at = desired.findIndex((n) => n.parentNode === parent && n.contains(active));
    const anchor = at < 0 ? null : desired[at];
    // Before the anchor (or everything, without one): walk backwards, each node right before the next.
    let next = anchor;
    for (let i = (at < 0 ? desired.length : at) - 1; i >= 0; i--) {
      const n = desired[i];
      if (n.parentNode !== parent || n.nextSibling !== next) parent.insertBefore(n, next);
      next = n;
    }
    // After the anchor: walk forwards, each node right after the previous one.
    let prev = anchor;
    for (let i = at + 1; at >= 0 && i < desired.length; i++) {
      const n = desired[i];
      if (n.parentNode !== parent || prev.nextSibling !== n) prev.after(n);
      prev = n;
    }
  }

  function setFilter(f) {
    state.filter = oneOf(f, FILTERS);
    savePref('filter', state.filter);
    render();
  }

  function setView(v) {
    state.view = oneOf(v, VIEWS) || 'floor';
    savePref('view', state.view === 'floor' ? '' : state.view);
    render();
  }

  function clearFilters() {
    state.q = '';
    $('#q').value = '';
    state.project = '';
    savePref('project', '');
    state.agent = '';
    $('#agent').value = '';
    savePref('agent', '');
    setFilter('');
  }

  // Options are rebuilt only when the set of projects (or counts) changes, so an open dropdown is not disturbed.
  function renderProjects() {
    // Count what is shown: entries after folding helpers into their parents, under the agent filter.
    const counts = new Map();
    const pool = [...state.sessions.values()].filter((s) => !state.agent || s.agent === state.agent);
    for (const e of V.foldFamilies(pool)) counts.set(projectOf(e.s), (counts.get(projectOf(e.s)) || 0) + 1);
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

  function renderTopBar() {
    const n = (state.project ? 1 : 0) + (state.agent ? 1 : 0);
    const badge = $('#filters-n');
    const text = n ? String(n) : '';
    if (badge.textContent !== text) badge.textContent = text;
    badge.hidden = !n;
    $('#filters > summary').setAttribute('aria-label', n ? `Filters, ${n} on` : 'Filters');
    for (const b of document.querySelectorAll('.switch [data-view]')) b.setAttribute('aria-pressed', String(b.dataset.view === state.view));
  }

  // ---- summary row: five counts that double as filters ----
  const SUMMARY = [
    { k: 'need', label: 'Needs you', agent: 'claude', tip: 'Show only the sessions that need you' },
    { k: 'run', label: 'Working', agent: 'claude', tip: 'Show only the working sessions' },
    { k: 'fail', label: 'Failed', agent: 'codex', tip: 'Show only the failed, stopped and stuck sessions' },
    { k: 'idle', label: 'Idle', agent: 'claude', tip: 'Show only the idle sessions' },
    { k: 'done', label: 'Finished', agent: 'codex', tip: 'Show only the finished sessions' },
  ];
  const statEls = new Map(); // built once, then only counts and pressed state change

  function buildSummary() {
    $('#summary').replaceChildren(...SUMMARY.map(({ k, label, agent, tip }) => {
      const n = h('b', { class: 'n', text: '0' });
      const btn = h('button', { type: 'button', class: `stat s-${k}`, 'aria-pressed': 'false', title: tip, onclick: () => setFilter(state.filter === k ? '' : k) },
        globalThis.AMRobot.make(document, { agent, state: k, size: 'sm' }),
        h('span', { class: 'stat-txt' }, n, h('span', { class: 'lbl', text: label })));
      statEls.set(k, { btn, n });
      return btn;
    }));
  }

  function renderSummary(c) {
    for (const [k, { btn, n }] of statEls) {
      const v = String(c[k]);
      if (n.textContent !== v) n.textContent = v;
      btn.setAttribute('aria-pressed', String(state.filter === k));
      btn.classList.toggle('hot', k === 'need' && c[k] > 0);
    }
  }

  // ---- needs-you banner: up to three, then "and N more" ----
  const moreBtn = h('button', { type: 'button', class: 'more', onclick: () => setFilter('need') });

  function needRow(key) {
    const robot = h('span', { class: 'slot' });
    const title = h('b', { class: 'q-title' });
    const head = h('small');
    const text = h('span', { class: 'q-text' });
    const btn = h('button', { type: 'button', class: 'btn', onclick: () => globalThis.AMPanel.open(key) }, 'Open session');
    const node = h('div', { class: 'need-row', 'data-key': key }, robot, h('div', { class: 'q' }, title, h('span', { class: 'q-say' }, head, text)), btn);
    return {
      node,
      update(e) {
        const b = V.bubbleFor(e.s);
        const t = V.title(e.s);
        fill(robot, pose(e), () => UI.robot(e, 'md'));
        setText(title, `${t} · ${projectOf(e.s)}`);
        setText(head, b.heading);
        setText(text, `“${b.text}”`);
        if (btn.getAttribute('aria-label') !== `Open session ${t}`) btn.setAttribute('aria-label', `Open session ${t}`);
      },
    };
  }

  function renderNeeds(entries) {
    const box = $('#needs');
    const need = entries.filter((e) => e.state === 'need');
    box.hidden = !need.length;
    const top = need.slice(0, 3);
    const rows = top.map((e) => {
      const row = rowFor(needCache, e.s.key, () => needRow(e.s.key));
      row.update(e);
      return row.node;
    });
    for (const k of [...needCache.keys()]) if (!top.some((e) => e.s.key === k)) needCache.delete(k);
    if (need.length > 3) {
      setText(moreBtn, `and ${need.length - 3} more`);
      rows.push(moreBtn);
    }
    syncChildren(box, rows);
  }

  // ---- the view: a plain list of titles until the Floor and Cards views land ----
  const listEl = h('ul', { class: 'plain', 'aria-label': 'Sessions' });
  const noteText = h('span');
  const noteEl = h('div', { class: 'filter-note' }, noteText, h('button', { type: 'button', class: 'lnk', onclick: () => setFilter('') }, 'Show all'));
  let emptyEl = null;
  let emptySig = '';

  function item(key) {
    const robot = h('span', { class: 'slot' });
    const btn = h('button', { type: 'button', class: 'lnk', onclick: () => globalThis.AMPanel.open(key) });
    const word = h('span', { class: 'slot' });
    const meta = h('span', { class: 'meta' });
    const time = timeEl(null);
    const node = h('li', { class: 'item', 'data-key': key }, robot, btn, word, meta, time);
    return {
      node,
      update(e) {
        const s = e.s;
        fill(robot, pose(e), () => UI.robot(e, 'xs'));
        setText(btn, V.title(s));
        fill(word, `${e.state}|${V.stateLabel(s)}`, () => UI.stateWord(e));
        setText(meta, [projectOf(s), e.orphan ? 'helper' : null, e.helpers.length ? plural(e.helpers.length, 'helper') : null].filter(Boolean).join(' · '));
        const ts = String(s.lastActivityAt || '');
        if (time.dataset.ts !== ts) { time.dataset.ts = ts; time.textContent = agoText(s.lastActivityAt); }
      },
    };
  }

  function emptyState() {
    const any = state.sessions.size > 0;
    const head = any ? 'No sessions match' : state.connected ? 'No sessions found yet' : 'Waiting for the monitor…';
    const sig = head + '|' + any;
    if (emptyEl && emptySig === sig) return emptyEl;
    emptySig = sig;
    emptyEl = h('div', { class: 'empty' },
      h('strong', { text: head }),
      any
        ? h('button', { type: 'button', class: 'btn ghost', onclick: clearFilters }, 'Clear filters')
        : 'Start a Claude Code or Codex session and it will appear here automatically.');
    return emptyEl;
  }

  function renderView(shown) {
    const main = $('#main');
    main.dataset.view = state.view;
    for (const k of [...cardCache.keys()]) if (!state.sessions.has(k)) cardCache.delete(k);
    const kids = [];
    if (state.filter) {
      const label = SUMMARY.find((x) => x.k === state.filter).label;
      setText(noteText, `Showing only: ${label} (${shown.length})`);
      kids.push(noteEl);
    }
    if (!shown.length) kids.push(emptyState());
    else {
      syncChildren(listEl, shown.map((e) => {
        const row = rowFor(cardCache, e.s.key, () => item(e.s.key));
        row.update(e);
        return row.node;
      }));
      kids.push(listEl);
    }
    syncChildren(main, kids);
  }

  function render() {
    indexChildren();
    renderProjects();
    renderTopBar();
    const entries = V.foldFamilies(scoped());
    renderSummary(V.counts(entries));
    renderNeeds(entries);
    const allowed = state.filter ? V.FILTER_STATES[state.filter] : null;
    renderView(allowed ? entries.filter((e) => allowed.includes(e.state)) : entries);
    renderBanner();
  }

  function renderBanner() {
    const b = $('#banner');
    const m = state.meta;
    if (m && m.processScan && !m.processScan.ok && m.processScan.error) {
      b.hidden = false;
      b.textContent = 'Process scan unavailable — liveness is being inferred from log activity only. ' + (m.processScan.error || '');
    } else {
      const bad = ((m && m.report) || []).filter((x) => !x.ok && x.lastError);
      b.hidden = !bad.length;
      if (bad.length) b.textContent = bad.map((x) => `Team hub ${x.url}: ${x.lastError}`).join(' · ');
    }
  }

  // ---- drawer (shown through AMPanel until the panel has its own module) ----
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
    const bgItems = s.background && s.background.items.length ? h('ul', { class: 'list' }, s.background.items.map((t) => {
      const b = BG[t.status] || BG.ended;
      const took = dur(t.endedAt && t.startedAt ? t.endedAt - t.startedAt : t.status === 'running' && t.startedAt ? Date.now() - t.startedAt : null);
      const meta = [t.kind === 'monitor' ? 'watch' : null, b.label, t.exitCode != null ? `exit ${t.exitCode}` : null, took].filter(Boolean).join(' · ');
      return h('li', { title: [t.command, t.lastLine].filter(Boolean).join('\n') },
        h('span', { class: 'ic ' + b.cls, text: b.glyph }),
        h('span', { class: 'tx' }, bgName(t), h('span', { class: 'bgm', text: `  ${meta}` }), t.lastLine ? h('span', { class: 'bgo', text: t.lastLine }) : null),
        h('span', { class: 't', text: clock(t.startedAt) }));
    })) : null;
    const files = s.files && s.files.length ? h('ul', { class: 'list' }, s.files.slice(0, 40).map((f) => h('li', null, h('span', { class: 'ic pend', text: '✎' }), h('span', { class: 'tx', text: f }), h('span')))) : null;

    const link = (k) => {
      const o = state.sessions.get(k);
      const ost = o ? STATUS[o.status] || STATUS.ended : null;
      return h('li', null, h('span', { class: 'ic ' + (o && LIVE.has(o.status) ? 'act' : o && o.status === 'completed' ? 'done' : 'pend'), text: ost ? ost.glyph : '·' }),
        h('button', { class: 'lnk', onclick: () => openDrawer(k), text: o ? V.title(o) : k }), h('span', { class: 't', text: ost ? ost.label : '' }));
    };
    const kidKeys = (state.children.get(s.key) || []).sort(V.byUrgency).map((k) => k.key);
    const subList = kidKeys.length ? h('ul', { class: 'list' }, kidKeys.slice(0, 60).map(link)) : null;
    const parentList = s.parentKey && state.sessions.has(s.parentKey) ? h('ul', { class: 'list' }, link(s.parentKey)) : null;

    const kv = (pairs) => h('dl', { class: 'kv' }, pairs.filter((p) => p[1] != null && p[1] !== '').map(([k, v]) => [h('dt', { text: k }), h('dd', { text: String(v) })]));

    const parts = [
      h('div', { class: 'dh' },
        h('div', { class: 'row' },
          h('span', { class: 'agent ' + s.agent, text: AGENT_NAME[s.agent] || s.agent }),
          h('span', { class: 'spacer' }),
          h('span', { class: `pill s-${s.status}` }, h('span', { class: 'g', 'aria-hidden': 'true', text: st.glyph }), st.label),
          h('button', { class: 'x', onclick: closeDrawer, 'aria-label': 'Close details' }, 'Close ✕'),
        ),
        h('h2', { text: V.title(s) }),
        s.statusReason ? h('div', { class: 'reason' + (s.status === 'failed' ? ' bad' : ''), text: s.statusReason }) : null,
      ),
      section('Started by', parentList),
      s.task ? h('section', { class: 'sec' }, h('h3', { text: s.subagent ? 'Brief' : 'Task' }), h('div', { class: 'task', text: s.task })) : null,
      s.finalMessage ? h('section', { class: 'sec' }, h('h3', { text: 'Final message' }), h('div', { class: 'task', text: s.finalMessage })) : null,
      section(`Plan · ${s.plan.done}/${s.plan.total}`, plan),
      section(`Subagents · ${kidKeys.length}`, subList, kidKeys.length > 60 ? `Showing 60 of ${kidKeys.length}` : null),
      section('Blockers', blk, s.unresolvedAtEnd ? `${s.unresolvedAtEnd} issue(s) were still open when this session ended.` : null),
      section('Tests & checks', tests),
      section('Milestones', ms),
      section(`Background commands · ${s.background ? s.background.total : 0}`, bgItems, s.background && s.background.total > s.background.items.length ? `Showing ${s.background.items.length} of ${s.background.total}` : null),
      section('Files changed', files, s.counts.files > 40 ? `Showing 40 of ${s.counts.files}` : null),
      section('Where', kv([
        ['Project', s.project], ['Worktree', s.worktree], ['Branch', s.branch ? s.branch + (s.detached ? ' (detached)' : '') : null], ['Directory', s.cwd],
        ['PID', s.pid ? `${s.pid}${s.pidConfidence === 'best-effort' ? ' (best effort, matched by start time)' : s.pidConfidence === 'parent' ? ' (the parent session’s process)' : ''}` : 'unknown'],
        ['Process', s.alive === true ? 'running' : s.alive === false ? 'not running' : 'unknown'],
      ])),
      section('Session', kv([
        [s.subagent ? 'Subagent ID' : 'Session ID', s.subagent ? s.subagent.agentId : s.id],
        ['Subagent type', s.subagent ? [s.subagent.type, s.subagent.background ? 'background' : 'foreground'].filter(Boolean).join(' · ') : null],
        ['Workflow run', s.subagent ? s.subagent.workflow : null],
        ['Mode', [s.kind, s.entrypoint].filter(Boolean).join(' · ')], ['Model', s.model], ['Version', s.version], ['Permissions', s.permissionMode],
        ['Started', s.startedAt ? new Date(s.startedAt).toLocaleString() : null], ['Last activity', s.lastActivityAt ? new Date(s.lastActivityAt).toLocaleString() : null],
        ['Tool calls', `${s.counts.tools} (${s.counts.errors} failed)`], ['Turns', s.counts.turns],
        ['Tokens', s.tokens ? `in ${kfmt(s.tokens.input)} · cached ${kfmt(s.tokens.cacheRead)} · out ${kfmt(s.tokens.output)}` : null],
        ['Rate limit used', s.tokens && s.tokens.rateUsedPct != null ? s.tokens.rateUsedPct + '%' : null],
        ['Log file', s.source],
      ]), s.historyTruncated ? 'This transcript is very large; only its beginning and most recent part were read.' : null),
      detail ? section('Recent activity', tl) : h('section', { class: 'sec' }, h('div', { class: 'note', text: 'Loading timeline…' })),
      h('div', { class: 'sec' }, h('div', { class: 'note', text: `Read-only view. Nothing here can send input to or stop this ${s.subagent ? 'subagent' : 'session'}.` })),
    ];
    body.replaceChildren(...parts.filter(Boolean)); // replaceChildren would print a literal "null"
  }

  Object.assign(globalThis.AMPanel, { open: openDrawer, close: closeDrawer, refresh: refreshDetailSoon });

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
  const typing = (el) => el && (el.tagName === 'INPUT' || el.tagName === 'SELECT' || el.tagName === 'TEXTAREA');
  $('#q').addEventListener('input', (e) => { state.q = e.target.value; schedule(); });
  $('#project').addEventListener('change', (e) => { state.project = e.target.value; savePref('project', state.project); schedule(); });
  $('#agent').value = state.agent;
  $('#agent').addEventListener('change', (e) => { state.agent = oneOf(e.target.value, Object.keys(AGENT_NAME)); savePref('agent', state.agent); schedule(); });
  for (const b of document.querySelectorAll('.switch [data-view]')) b.addEventListener('click', () => setView(b.dataset.view));
  // The Filters menu closes on a click outside it.
  document.addEventListener('click', (e) => {
    const f = $('#filters');
    if (f.open && !f.contains(e.target)) f.open = false;
  });
  $('#scrim').addEventListener('click', closeDrawer);
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (state.selected) closeDrawer();
      else if ($('#filters').open) { $('#filters').open = false; $('#filters > summary').focus(); }
      else if (e.target === $('#q')) { $('#q').value = ''; state.q = ''; $('#q').blur(); schedule(); }
      return;
    }
    if (e.key === '/' && !typing(e.target) && !e.ctrlKey && !e.metaKey && !e.altKey && !state.selected) {
      e.preventDefault();
      $('#q').focus();
    }
  });
  // keep "5 s ago" labels moving without re-rendering the whole page
  setInterval(() => {
    const now = Date.now();
    for (const t of document.querySelectorAll('time.ago')) t.textContent = agoText(Number(t.dataset.ts) || 0, now);
  }, 1000);

  buildSummary();
  render();
  connect();
})();
