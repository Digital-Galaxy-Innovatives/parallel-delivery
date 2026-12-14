'use strict';
/* Agent Monitor page. All data is rendered through textContent / text nodes — never innerHTML —
   because transcripts can contain arbitrary markup. View logic lives in shared/view.js (AMView),
   the robot in shared/robot.js (AMRobot) and the small DOM builders in ui.js (AMUI). */
(() => {
  const V = globalThis.AMView;
  const UI = globalThis.AMUI;
  const P = globalThis.AMPanel;
  const { h } = UI;
  const $ = (s) => document.querySelector(s);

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
  const GROUPS = ['project', 'none']; // how the Cards view groups its cards
  const FILTERS = Object.keys(V.FILTER_STATES); // need, run, fail, idle, done
  const state = {
    sessions: new Map(),
    raw: new Map(), // key -> raw JSON string, used as a cheap change signature
    meta: null,
    q: '',
    agent: oneOf(loadPref('agent'), Object.keys(AGENT_NAME)),
    project: loadPref('project'),
    view: oneOf(loadPref('view'), VIEWS) || 'floor',
    group: oneOf(loadPref('group'), GROUPS) || 'project',
    filter: oneOf(loadPref('filter'), FILTERS),
    expanded: new Set(), // projects whose shelf is shown as desks; '*' for the Cards end row
    children: new Map(), // parentKey -> [subagent summaries], rebuilt on every render
    connected: false,
  };

  // ---- formatting ----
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
  // Each view has its own caches (a desk and a card are laid out differently). Only one view is shown at
  // a time, and the other view's nodes are dropped when the view switches (dropView).
  const deskCache = new Map(); // key -> row: the Floor's desks
  const roomCache = new Map(); // project -> row: the Floor's rooms
  const cardCache = new Map(); // key -> row: the Cards view's cards
  const groupCache = new Map(); // project -> row: the Cards view's project groups
  const needCache = new Map(); // key -> row: the needs-you banner's rows
  // Small robots are not cached here: each row of them (a desk's helpers, a shelf) owns its nodes (miniRow).

  function rowFor(cache, key, create) {
    let row = cache.get(key);
    if (!row) cache.set(key, (row = create()));
    return row;
  }
  const setText = (el, text) => { if (el.textContent !== text) el.textContent = text; };
  const setAttr = (el, name, value) => { if (el.getAttribute(name) !== value) el.setAttribute(name, value); };
  /** Replaces a slot's content only when its signature changed. `build` may return null for nothing. */
  function fill(slot, sig, build) {
    if (slot.dataset.sig === sig) return;
    slot.dataset.sig = sig;
    const n = build();
    if (n) slot.replaceChildren(n);
    else slot.replaceChildren(); // replaceChildren(null) would print a literal "null"
  }
  const pose = (e) => `${e.s.agent}|${e.state}`;

  const FOCUSABLE = 'button:not([disabled]), [tabindex="0"], a[href], input, select';
  /** The element to focus in `n`: `n` itself when it takes focus, else its first focusable child. */
  const focusIn = (n) => (n.matches(FOCUSABLE) ? n : n.querySelector(FOCUSABLE));
  /** Focuses the first candidate that is shown and takes focus. */
  function focusFirst(candidates) {
    for (const el of candidates) {
      if (!el || !el.isConnected || !el.getClientRects().length) continue;
      el.focus({ preventScroll: true });
      if (document.activeElement === el) return true;
    }
    return false;
  }

  /**
   * Focus is inside `leaving`, which is about to be removed from `parent` (a session that finished
   * and went to the shelf, or left the summary filter). Removing it would send focus to <body>, so
   * move it first: the next or previous sibling that stays, else the shelf button of the room (or of
   * the Cards end row), else the room's or group's heading, else <main>.
   */
  function rehomeFocus(parent, leaving, want) {
    const sibs = [...parent.children];
    const i = sibs.indexOf(leaving);
    const stays = (n) => want.has(n) && n.parentNode === parent;
    const after = sibs.slice(i + 1).filter(stays).map(focusIn);
    const before = sibs.slice(0, i).filter(stays).reverse().map(focusIn);
    const box = parent.closest('.room, .cgroup, .cards-view');
    const view = parent.closest('.cards-view');
    focusFirst([...after, ...before, box && box.querySelector('.shelf-btn'), box && box.querySelector('h2'), view && view.querySelector('.cards-end .shelf-btn'), $('#main')]);
  }

  /**
   * Puts `desired` in `parent` in that order, moving only the nodes that are out of place. The node
   * holding focus is never moved (moving a node detaches it, which sends focus to <body>): the
   * others are arranged around it. If the node holding focus is being removed, focus moves to a
   * neighbour first (rehomeFocus).
   */
  function syncChildren(parent, desired) {
    const cur = parent.children;
    if (cur.length === desired.length && desired.every((n, i) => cur[i] === n)) return;
    const want = new Set(desired);
    const focused = document.activeElement;
    const leaving = [...cur].find((c) => !want.has(c) && c.contains(focused));
    if (leaving) rehomeFocus(parent, leaving, want);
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

  /** The desks or cards of the current view that are shown, in render order. */
  const tiles = () => [...$('#main').querySelectorAll('.desk')].filter((n) => n.getClientRects().length);
  const tileFor = (key) => tiles().find((n) => n.dataset.key === key) || null;

  /**
   * Switches Floor/Cards. The filters, the search and an open panel stay as they are. If focus was in
   * the old view, it moves to the same session in the new one, else to its first desk or card (the
   * old view's nodes are gone, and the new one is not on the page yet when they leave).
   */
  function setView(v) {
    const next = oneOf(v, VIEWS) || 'floor';
    if (next === state.view) return;
    const active = document.activeElement;
    const wasIn = (state.view === 'cards' ? cardsEl : floorEl).contains(active);
    const fromKey = wasIn && active.closest('[data-key]') ? active.closest('[data-key]').dataset.key : null;
    state.view = next;
    savePref('view', next === 'floor' ? '' : next);
    render();
    dropView(next === 'floor' ? 'cards' : 'floor'); // after the render, so it is no longer on the page
    if (wasIn) focusFirst([fromKey && tileFor(fromKey), tiles()[0], $('#main')]);
  }

  function setGroup(g) {
    state.group = oneOf(g, GROUPS) || 'project';
    savePref('group', state.group === 'project' ? '' : state.group);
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

  // A limits event updates the windows. The ticker only changes the time labels on these nodes.
  const limitEntries = new Map();
  const usageDocs = 'https://deepwiki.com/jarrodwatts/claude-hud/3.3-configuration-files-and-external-usage#data-flow-writeexternalusagesnapshot';

  function limitEntry(agent) {
    const label = h('b');
    const windows = h('div', { class: 'limit-windows' });
    const message = h('span', { class: 'limit-hit' });
    const countdown = h('span', { class: 'limit-countdown' });
    const age = h('time', { class: 'limit-age' });
    const setup = agent === 'claude' ? h('a', { class: 'limit-setup', href: usageDocs, target: '_blank', rel: 'noopener noreferrer' }, 'Set up Claude usage') : null;
    const hit = h('span', null, message, countdown);
    const node = h('div', { class: 'limit-entry' }, label, h('div', { class: 'limit-body' }, windows, hit, age, setup));
    const entries = $('#limit-entries');
    if (agent === 'codex') entries.prepend(node);
    else entries.append(node);
    return { node, label, windows, hit, message, countdown, age, setup };
  }

  function limitWindow(w) {
    const value = h('span', { class: 'limit-value' }, w.value);
    const visual = h('span', { class: 'limit-reading', 'aria-hidden': 'true' }, w.label);
    if (w.ratio != null) {
      const fill = h('span', { class: 'limit-fill' });
      fill.style.width = `${w.ratio * 100}%`;
      visual.append(h('span', { class: `limit-track${w.status ? ' ' + (w.status === 'over limit' ? 'over' : 'near') : ''}` }, fill));
    }
    visual.append(value);
    if (w.reset) visual.append(h('span', { class: 'limit-reset' }, w.reset));
    if (w.status) visual.append(h('span', { class: 'limit-status' }, w.status));
    return h('span', { class: 'limit-window' }, visual, h('span', { class: 'sr' }, w.speech));
  }

  function tickLimits(now) {
    for (const row of limitEntries.values()) {
      if (row.node.hidden) continue;
      setText(row.age, row.readingAt == null ? '' : `as of ${V.ago(row.readingAt, now)}`);
      const countdown = V.countdownText(row.countdownAt, now);
      setText(row.countdown, countdown ? row.countdownPrefix + countdown : '');
    }
  }

  function renderLimits(data) {
    const now = Date.now();
    const rows = V.limitsRows(data, now);
    $('#limits').hidden = rows.length === 0;
    $('#limit-entries').hidden = !rows.some((r) => r.agent);
    for (const agent of ['codex', 'claude']) {
      const next = rows.find((r) => r.agent === agent);
      const row = next ? rowFor(limitEntries, agent, () => limitEntry(agent)) : limitEntries.get(agent);
      if (!row) continue;
      row.node.hidden = !next;
      if (!next) continue;
      setText(row.label, next.label);
      row.hit.hidden = !next.message;
      setText(row.message, next.message);
      row.windows.replaceChildren(...next.windows.map(limitWindow));
      if (row.setup) row.setup.hidden = !next.setup;
      row.readingAt = next.readingAt;
      row.countdownAt = next.countdownAt;
      row.countdownPrefix = next.countdownPrefix;
    }
    const others = rows.filter((r) => r.explanation);
    const list = $('#limits-other');
    list.hidden = !others.length;
    list.replaceChildren(...others.map(({ label, message, explanation }) => h('li', { title: explanation },
      h('b', { text: label }), ' · ', message, h('span', { class: 'sr' }, `, ${explanation}`))));
    tickLimits(now);
  }

  // ---- needs-you banner: up to three, then "and N more" ----
  const moreBtn = h('button', { type: 'button', class: 'more', onclick: () => setFilter('need') });

  function needRow(key) {
    const robot = h('span', { class: 'slot' });
    const title = h('b', { class: 'q-title' });
    const head = h('small');
    const text = h('span', { class: 'q-text' });
    const btn = h('button', { type: 'button', class: 'btn', onclick: () => P.open(key) }, 'Open session');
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

  // ---- the view: the Floor (rooms of desks, with a shelf for idle and finished sessions) ----
  const floorEl = h('div', { class: 'floor' });
  const noteText = h('span');
  const noteEl = h('div', { class: 'filter-note' }, noteText, h('button', { type: 'button', class: 'lnk', onclick: () => setFilter('') }, 'Show all'));
  let emptyEl = null;
  let emptySig = '';
  let uid = 0; // for id/aria references inside rooms and desks
  const SHELF_ROBOTS = 12;
  const HELPER_ROBOTS = 8;

  /**
   * A row of small robots in `el` (a desk's helpers, a shelf, the Cards end row). Returns the function
   * that puts a list of entries in it. Each row owns its nodes, so a node is never wanted in two rows
   * at once (a helper can be both on its parent's desk and, as an orphan under a search, on a shelf).
   * A robot keeps its node while its pose holds.
   */
  function miniRow(el) {
    const cache = new Map(); // key -> node
    return (list) => {
      const keys = new Set(list.map((e) => e.s.key));
      for (const k of [...cache.keys()]) if (!keys.has(k)) cache.delete(k);
      syncChildren(el, list.map((e) => {
        const node = rowFor(cache, e.s.key, () => h('span', { class: 'mini' }));
        fill(node, pose(e), () => UI.robot(e, 'xs'));
        return node;
      }));
    };
  }

  const stallMs = () => ((state.meta && Number(state.meta.stallMinutes)) || 10) * 60000;
  const SHOWN_BG = 2;

  /** The running background items a desk or card shows: newest first, at most two. */
  function runningBg(s) {
    const items = ((s.background && s.background.items) || []).filter((i) => i && i.status === 'running');
    return items.sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0)).slice(0, SHOWN_BG);
  }

  /** What changes the background lines: ids, progress, quiet state and lastOutputAt; never the elapsed time. */
  function bgSig(s, now) {
    const run = (s.background && s.background.running) || 0;
    return [run, ...runningBg(s).map((i) => V.bgLineSig(i, now, stallMs()))].join('|');
  }

  /** The shown lines in words for the tile's description; the elapsed time is as of this render only. */
  const bgSpeech = (s, now) => runningBg(s).map((i) => V.bgSpeech(i, now, stallMs())).join('; ');

  /** The background lines, then "+N more" and the failed tag. */
  function bgNodes(s, now) {
    const b = s.background;
    if (!b || !b.total) return [];
    const out = runningBg(s).map((i) => UI.bgLine(i, now, stallMs()));
    if (b.running > SHOWN_BG) out.push(h('span', { class: 'tag', title: 'Background shell commands and Monitor watches still running', text: `+${b.running - SHOWN_BG} more` }));
    if (b.recentFailed) out.push(h('span', { class: 'tag bad', title: `Background commands that exited non-zero in the last hour (${b.failed} in all)`, text: `${plural(b.recentFailed, 'command')} failed` }));
    return out;
  }

  /**
   * What differs between a Floor desk and a card; everything else is the same tile.
   * - desk: robot `md`; title, then the state word; the footer has branch · model and the time.
   * - card: robot `lg`; the state word, the title, then project · branch · model; "N helpers · note" on
   *   one line; the footer has the time and an action ("Open" for need, "See error" for fail).
   */
  const TILES = {
    desk: { cls: 'desk', bot: 'md', card: false },
    card: { cls: 'desk card', bot: 'lg', card: true },
  };
  const ACTIONS = { need: { text: 'Open', cls: 'btn sm' }, fail: { text: 'See error', cls: 'btn sm ghost' } };

  /** One session as a desk or a card, created once per key and then updated in place. */
  function tile(key, kind) {
    const L = TILES[kind];
    const id = `${kind}-${++uid}`;
    const bot = h('span', { class: 'slot' });
    const title = h('b', { class: kind + '-title' });
    const word = h('span', { class: 'slot' });
    const head = h('small');
    const sayText = h('span', { class: 'say-text' });
    const say = h('div', { class: 'say', id: id + '-say' }, head, sayText);
    // Read as part of the tile's description (the tile is a button, so its children are not exposed).
    const bgSay = h('span', { id: id + '-bg', hidden: true });
    const prog = h('div', { class: 'slot' });
    const helperBots = h('span', { class: 'helper-bots', 'aria-hidden': 'true' });
    const helperRow = miniRow(helperBots);
    const helperN = h('span', { class: 'helper-n' });
    const note = h(L.card ? 'span' : 'div', { class: 'helper-note' });
    const helpers = h('div', { class: 'helpers' }, helperBots, helperN, L.card ? note : null);
    const tags = h('div', { class: 'tags' });
    const where = h('span', { class: 'where' });
    const time = timeEl(null);
    // The whole tile is the button that opens the panel, so the action is a visual label, not a second
    // (nested) button; screen readers get the tile's own label.
    const action = h('span', { 'aria-hidden': 'true', hidden: true });
    const open = () => P.open(key);
    const node = h('article', {
      class: L.cls, tabindex: '0', role: 'button', 'data-key': key, 'aria-describedby': id + '-say',
      onclick: open,
      onkeydown: (ev) => {
        if (ev.target !== node || ev.altKey || ev.ctrlKey || ev.metaKey) return;
        if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); open(); }
      },
    },
    L.card
      ? h('div', { class: 'card-top' }, bot, h('div', { class: 'who' }, word, title, where))
      : h('div', { class: 'desk-top' }, bot, h('div', { class: 'who' }, title, word)),
    say, bgSay, prog, helpers, L.card ? null : note, tags,
    L.card ? h('div', { class: 'foot' }, time, action) : h('div', { class: 'foot' }, where, time));
    let sig = '';
    return {
      node,
      update(e) {
        const s = e.s;
        const shared = sharedTo(key);
        const kids = e.helpers.slice().sort(V.byUrgency);
        // Skip the tile when nothing it shows has changed. The time label is kept fresh by the ticker.
        // (The helper robots are this tile's own nodes, so nothing else can have moved them meanwhile.)
        const next = [state.raw.get(key), kids.map((k) => state.raw.get(k.s.key)).join('\n'), e.orphan, P.current() === key, shared.join(' '), bgSig(s, Date.now())].join('\u0000');
        if (next === sig) return;
        sig = next;

        const t = V.title(s) || 'Untitled session';
        const label = V.stateLabel(s);
        node.className = `${L.cls} st-${e.state}${P.current() === key ? ' sel' : ''}`;
        setAttr(node, 'aria-label', `${AGENT_NAME[s.agent] || 'Agent'} session ${t}, ${label}`);
        fill(bot, pose(e), () => UI.robot(e, L.bot));
        setText(title, t);
        fill(word, `${e.state}|${label}`, () => UI.stateWord(e));

        const b = V.bubbleFor(s);
        const sayCls = `say t-${b.tone}`;
        if (say.className !== sayCls) say.className = sayCls;
        setText(head, b.heading);
        setText(sayText, b.text);
        const spoken = bgSpeech(s, Date.now());
        setText(bgSay, spoken);
        setAttr(node, 'aria-describedby', spoken ? `${id}-say ${id}-bg` : `${id}-say`);

        const p = s.plan || {};
        fill(prog, `${Number(p.done) || 0}/${Number(p.total) || 0}`, () => UI.progress(e));

        helperRow(kids.slice(0, HELPER_ROBOTS));
        helpers.hidden = !kids.length;
        note.hidden = !kids.length;
        setText(helperN, plural(kids.length, 'helper'));
        const kidNote = V.helperNote(kids) || '';
        setText(note, L.card && kidNote ? `· ${kidNote}` : kidNote);
        note.classList.toggle('warn', kids.some((k) => k.state === 'need' || k.state === 'fail' || k.state === 'stuck'));

        const tagList = [
          e.orphan ? { cls: 'tag', text: 'helper', tip: 'A subagent whose parent session is not shown' } : null,
          shared.length ? { cls: 'tag shared', text: 'Shared with team', tip: `Sent to ${shared.join(', ')}` } : null,
        ].filter(Boolean);
        const bgs = bgNodes(s, Date.now());
        tags.hidden = !tagList.length && !bgs.length;
        fill(tags, JSON.stringify(tagList) + bgSig(s, Date.now()) + (s.background ? s.background.recentFailed : ''), () => {
          const f = document.createDocumentFragment();
          f.append(...tagList.map((x) => h('span', { class: x.cls, title: x.tip, text: x.text })), ...bgs);
          return f;
        });

        setText(where, [L.card ? s.project : null, s.branch, V.shortModel(s.model, s.agent)].filter(Boolean).join(' · '));
        const ts = String(s.lastActivityAt || '');
        if (time.dataset.ts !== ts) { time.dataset.ts = ts; time.textContent = agoText(s.lastActivityAt); }

        const act = L.card && ACTIONS[e.state];
        action.hidden = !act;
        if (act) {
          setText(action, act.text);
          if (action.className !== act.cls) action.className = act.cls;
        }
      },
    };
  }

  const deskNode = (e) => {
    const row = rowFor(deskCache, e.s.key, () => tile(e.s.key, 'desk'));
    row.update(e);
    return row.node;
  };

  /** Shows or hides a room's shelf (key: the project) or the Cards end row (key '*') as desks or cards. */
  function toggleExpanded(key) {
    if (state.expanded.has(key)) state.expanded.delete(key);
    else state.expanded.add(key);
    render();
  }

  /**
   * The "3 idle · 41 finished · show" row: small robots, the counts and a show/hide button. A room's
   * shelf (key: the project) and the Cards end row (key '*') share it, and state.expanded.
   */
  function shelfRow(key, cls, where) {
    const bots = h('span', { class: 'shelf-bots', 'aria-hidden': 'true' });
    const botRow = miniRow(bots);
    const text = h('span', { class: 'shelf-text' });
    const btn = h('button', { type: 'button', class: 'shelf-btn', 'aria-expanded': 'false', onclick: () => toggleExpanded(key) });
    const node = h('div', { class: cls }, bots, text, btn);
    return {
      node,
      /** `list`: the idle and finished entries it stands for (none hides it). */
      update(list) {
        node.hidden = !list.length;
        const open = state.expanded.has(key);
        botRow(open || !list.length ? [] : list.slice(0, SHELF_ROBOTS));
        if (!list.length) return;
        const c = V.counts(list);
        setText(text, [c.idle ? `${c.idle} idle` : null, c.done ? `${c.done} finished` : null].filter(Boolean).join(' · ') + ' ·');
        setText(btn, open ? 'hide' : 'show');
        setAttr(btn, 'aria-expanded', String(open));
        setAttr(btn, 'aria-label', `${open ? 'Hide' : 'Show'} the idle and finished sessions${where}`);
      },
    };
  }

  function room(project) {
    const id = `room-${++uid}`;
    const name = h('h2', { id, tabindex: '-1', text: project }); // focusable from script only (rehomeFocus)
    const line = h('span', { class: 'room-line' });
    const desks = h('div', { class: 'desks' });
    const shelf = shelfRow(project, 'shelf', ` in ${project}`);
    const node = h('section', { class: 'room', 'aria-labelledby': id }, h('div', { class: 'room-h' }, name, line), desks, shelf.node);
    return {
      node,
      /** `direct`: a summary filter of idle or done is on, so those sessions are desks and there is no shelf. */
      update(r, direct) {
        setText(line, V.roomLine(r.counts));
        const open = !direct && state.expanded.has(project);
        const list = direct || open ? r.active.concat(r.shelf) : r.active;
        // The shelf first: a focused desk that leaves for the shelf hands its focus to the shelf
        // button when no desk is left, so the button must already be shown.
        shelf.update(direct ? [] : r.shelf);
        syncChildren(desks, list.map(deskNode));
        desks.hidden = !list.length; // after the sync, so focus has left a desk before its list is hidden
      },
    };
  }

  /** The Floor: one room per project, in AMView.groupRooms order. */
  function renderFloor(entries) {
    const rooms = V.groupRooms(entries);
    const direct = state.filter === 'idle' || state.filter === 'done';
    const names = new Set(rooms.map((r) => r.project));
    for (const k of [...roomCache.keys()]) if (!names.has(k)) roomCache.delete(k);
    syncChildren(floorEl, rooms.map((r) => {
      const row = rowFor(roomCache, r.project, () => room(r.project));
      row.update(r, direct);
      return row.node;
    }));
    return floorEl;
  }

  // ---- the view: Cards (a uniform grid of cards, optionally grouped by project) ----
  const cardsEl = h('div', { class: 'cards-view' });
  const flatGrid = h('div', { class: 'cards' }); // the grid when cards are not grouped
  const endRow = shelfRow('*', 'shelf cards-end', '');

  const cardNode = (e) => {
    const row = rowFor(cardCache, e.s.key, () => tile(e.s.key, 'card'));
    row.update(e);
    return row.node;
  };

  function cardGroup(project) {
    const id = `group-${++uid}`;
    const name = h('h2', { id, tabindex: '-1', text: project }); // focusable from script only (rehomeFocus)
    const line = h('span', { class: 'room-line' });
    const grid = h('div', { class: 'cards' });
    const node = h('section', { class: 'cgroup', 'aria-labelledby': id }, h('div', { class: 'room-h' }, name, line), grid);
    return {
      node,
      update(r) {
        setText(line, V.roomLine(r.counts));
        syncChildren(grid, r.active.concat(r.shelf).map(cardNode)); // groupRooms keeps the urgency order within each
      },
    };
  }

  /**
   * The Cards view. With no summary filter, idle and finished sessions are left out and an end row
   * stands for them ("3 idle · 41 finished · show"), like a room's shelf; "show" adds them as cards.
   * With a summary filter, its sessions are all cards. Groups count only the cards they show.
   */
  function renderCards(entries) {
    const quiet = (e) => e.state === 'idle' || e.state === 'done';
    const rest = state.filter ? [] : entries.filter(quiet);
    const list = state.filter || state.expanded.has('*') ? entries : entries.filter((e) => !quiet(e));
    // The end row first, for the same reason as a room's shelf (focus can go to its button). It stays
    // in place, hidden when not needed, so it can take focus during the sync below.
    endRow.update(rest);
    let blocks;
    if (state.group === 'project') {
      const groups = V.groupRooms(list);
      const names = new Set(groups.map((r) => r.project));
      for (const k of [...groupCache.keys()]) if (!names.has(k)) groupCache.delete(k);
      blocks = groups.map((r) => {
        const row = rowFor(groupCache, r.project, () => cardGroup(r.project));
        row.update(r);
        return row.node;
      });
    } else {
      groupCache.clear();
      syncChildren(flatGrid, list.map(cardNode));
      flatGrid.hidden = !list.length;
      blocks = [flatGrid];
    }
    syncChildren(cardsEl, [...blocks, endRow.node]);
    return cardsEl;
  }

  /** Drops the nodes of the view that is not shown; they are built again when it is. */
  function dropView(v) {
    if (v === 'floor') {
      deskCache.clear();
      roomCache.clear();
      floorEl.replaceChildren();
    } else {
      cardCache.clear();
      groupCache.clear();
      flatGrid.replaceChildren();
      cardsEl.replaceChildren();
    }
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
    for (const cache of [deskCache, cardCache]) for (const k of [...cache.keys()]) if (!state.sessions.has(k)) cache.delete(k);
    const kids = [];
    if (state.filter) {
      const label = SUMMARY.find((x) => x.k === state.filter).label;
      setText(noteText, `Showing only: ${label} (${shown.length})`);
      kids.push(noteEl);
    }
    const view = state.view === 'cards' ? renderCards : renderFloor;
    kids.push(shown.length ? view(shown) : emptyState());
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
      if (P.isOpen()) P.refresh();
    });
    es.addEventListener('session', (e) => {
      const s = JSON.parse(e.data);
      state.sessions.set(s.key, s);
      state.raw.set(s.key, e.data);
      schedule();
      if (P.isOpen() && (P.current() === s.key || s.parentKey === P.current())) P.refresh(); // its detail, or its subagents list
    });
    es.addEventListener('remove', (e) => {
      const k = JSON.parse(e.data).key;
      state.sessions.delete(k);
      state.raw.delete(k);
      schedule();
    });
    es.addEventListener('meta', (e) => { state.meta = JSON.parse(e.data); schedule(); }); // the desks' "Shared with team" tag reads it
    es.addEventListener('limits', (e) => renderLimits(JSON.parse(e.data)));
  }

  // ---- wiring ----
  const typing = (el) => el && (el.tagName === 'INPUT' || el.tagName === 'SELECT' || el.tagName === 'TEXTAREA');
  $('#q').addEventListener('input', (e) => { state.q = e.target.value; schedule(); });
  $('#project').addEventListener('change', (e) => { state.project = e.target.value; savePref('project', state.project); schedule(); });
  $('#agent').value = state.agent;
  $('#agent').addEventListener('change', (e) => { state.agent = oneOf(e.target.value, Object.keys(AGENT_NAME)); savePref('agent', state.agent); schedule(); });
  $('#group').value = state.group;
  $('#group').addEventListener('change', (e) => setGroup(e.target.value));
  for (const b of document.querySelectorAll('.switch [data-view]')) b.addEventListener('click', () => setView(b.dataset.view));
  // The Filters menu closes on a click outside it.
  document.addEventListener('click', (e) => {
    const f = $('#filters');
    if (f.open && !f.contains(e.target)) f.open = false;
  });

  // ---- keyboard ----
  /** Moves focus to the next (+1) or previous (-1) desk or card; from elsewhere, to the first or last. */
  function moveFocus(step) {
    const list = tiles();
    if (!list.length) return;
    const at = list.findIndex((n) => n.contains(document.activeElement));
    const next = at < 0 ? list[step > 0 ? 0 : list.length - 1] : list[Math.min(list.length - 1, Math.max(0, at + step))];
    next.focus();
  }
  function clearSearch() {
    const q = $('#q');
    q.value = '';
    state.q = '';
    if (document.activeElement === q) q.blur();
    schedule();
  }
  // / search · j k (or the arrows, on a desk or card) move · Enter opens (the tile's own handler) ·
  // Esc closes the panel, the Filters menu, or clears search · f c switch Floor/Cards. While the
  // panel is open only Esc acts here (the panel traps Tab itself).
  document.addEventListener('keydown', (e) => {
    if (e.defaultPrevented) return;
    if (e.key === 'Escape') {
      if (P.isOpen()) P.close();
      else if ($('#filters').open) { $('#filters').open = false; $('#filters > summary').focus(); }
      else if (e.target === $('#q') || state.q) clearSearch();
      else return;
      e.preventDefault();
      return;
    }
    if (P.isOpen() || typing(e.target) || e.ctrlKey || e.metaKey || e.altKey) return;
    const onTile = tiles().some((n) => n === e.target);
    switch (e.key) {
      case '/': $('#q').focus(); break;
      case 'j': moveFocus(1); break;
      case 'k': moveFocus(-1); break;
      case 'ArrowDown': if (!onTile) return; moveFocus(1); break;
      case 'ArrowUp': if (!onTile) return; moveFocus(-1); break;
      case 'f': setView('floor'); break;
      case 'c': setView('cards'); break;
      default: return;
    }
    e.preventDefault();
  });

  // ---- legend: the agents' robots ----
  for (const slot of document.querySelectorAll('.legend [data-agent]')) slot.replaceChildren(globalThis.AMRobot.make(document, { agent: slot.dataset.agent, state: 'run', size: 'xs' }));

  // keep "5 s ago" labels moving without re-rendering the whole page
  setInterval(() => {
    const now = Date.now();
    tickLimits(now);
    for (const t of document.querySelectorAll('time.ago')) t.textContent = agoText(Number(t.dataset.ts) || 0, now);
    for (const t of document.querySelectorAll('time.el')) {
      const d = V.dur(now - Number(t.dataset.ts));
      if (d && t.textContent !== d) t.textContent = d;
    }
    // A line that crossed the quiet threshold (or came back) between server pushes: render once.
    let flipped = false;
    let inPanel = false;
    for (const l of document.querySelectorAll('.bgl[data-lo]')) {
      if (l.closest('[hidden]')) continue; // a closed drawer or hidden tile is not rebuilt, so it must not keep asking
      if (V.quietFlipped(Number(l.dataset.lo), l.dataset.quiet === '1', now, stallMs())) {
        flipped = true;
        if (l.closest('#drawer')) inPanel = true;
      }
    }
    if (flipped) { schedule(); if (inPanel && P.isOpen()) P.refresh(); }
    for (const q of document.querySelectorAll('.q[data-lo]')) {
      const d = V.quietText(Number(q.dataset.lo), now, stallMs());
      if (d && q.textContent !== d) q.textContent = d;
    }
  }, 1000);

  P.connect({
    session: (key) => state.sessions.get(key) || null,
    children: (key) => state.children.get(key) || [],
    stallMs,
    onChange: render, // the open session's desk or card is marked selected
  });
  buildSummary();
  render();
  connect();
})();
