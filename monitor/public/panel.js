'use strict';
/* The detail panel (globalThis.AMPanel): one session's full detail in a side dialog. Session data
   only ever goes in through textContent / text nodes (AMUI.h) or AMUI.richText, never innerHTML.
   app.js calls AMPanel.connect(host) once, then open(key), close(), refresh(), isOpen(), current().

   The panel is updated in place: the header's nodes and each section's shell (its toggle button) are
   built once per opened session, and a section's body is rebuilt only when its data changed. Live
   updates refresh it every second or so, so rebuilding it whole would drop focus and scroll. */
(() => {
  const V = globalThis.AMView;
  const UI = globalThis.AMUI;
  const { h } = UI;

  const AGENT_NAME = { claude: 'Claude Code', codex: 'Codex' };
  const FOCUSABLE = 'button:not([disabled]), a[href], input, select, textarea, [tabindex]:not([tabindex="-1"])';
  const COLLAPSED_KEY = 'amd.collapsed';

  // ---- small, null-safe formatting ----
  const str = (v) => (v == null ? '' : String(v));
  const arr = (v) => (Array.isArray(v) ? v : []);
  const num = (v) => (Number.isFinite(Number(v)) && v !== null && v !== '' ? Number(v) : null);
  const clock = (ts) => (ts ? new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '');
  const when = (ts) => (ts ? new Date(ts).toLocaleString() : null);
  const kfmt = (n) => (n == null ? '—' : n >= 1e6 ? (n / 1e6).toFixed(1) + 'M' : n >= 1e3 ? (n / 1e3).toFixed(n >= 1e4 ? 0 : 1) + 'k' : String(n));
  const joinParts = (sep, ...parts) => parts.map(str).filter((p) => p.trim()).join(sep);
  const dur = V.dur;

  // ---- background commands (Bash/PowerShell run_in_background, Monitor watches) ----
  const BG = {
    running: { glyph: '▶', cls: 'act', label: 'running' },
    completed: { glyph: '✓', cls: 'done', label: 'completed' },
    failed: { glyph: '✕', cls: 'bad', label: 'failed' },
    stopped: { glyph: '■', cls: 'pend', label: 'stopped' },
    ended: { glyph: '–', cls: 'pend', label: 'no longer running' },
  };
  const bgName = (t) => str(t.description) || str(t.command).split('\n')[0] || str(t.id) || 'Background command';

  const TEST = { passed: { glyph: '✓', cls: 'done' }, failed: { glyph: '✕', cls: 'bad' } };
  const testText = (t) => joinParts(': ', t.kind || 'check', t.summary || t.status);

  // ---- remembered collapsed sections (amd.collapsed: a JSON array of section names) ----
  function loadCollapsed() {
    try {
      const v = JSON.parse(localStorage.getItem(COLLAPSED_KEY) || '[]');
      return new Set(Array.isArray(v) ? v.filter((x) => typeof x === 'string') : []);
    } catch {
      return new Set();
    }
  }
  const collapsed = loadCollapsed();
  function saveCollapsed() {
    try {
      if (collapsed.size) localStorage.setItem(COLLAPSED_KEY, JSON.stringify([...collapsed]));
      else localStorage.removeItem(COLLAPSED_KEY);
    } catch { /* storage unavailable */ }
  }

  // ---- state ----
  let host = { session: () => null, children: () => [], onChange: () => {}, stallMs: () => 600000 };
  let key = null; // the open session's key, or null
  let detail = null; // /api/sessions/:key for it, once fetched
  let lastFocus = null; // where focus was when the panel opened
  let timer = 0;
  let drawer = null;
  let scrim = null;
  let body = null;
  let head = null;
  const shells = new Map(); // section name -> { node, btn, label, content, sig }
  let readOnly = null;

  const shown = (el) => !!el && el.isConnected && el.getClientRects().length > 0;
  function focusFirst(candidates) {
    for (const el of candidates) {
      if (!shown(el)) continue;
      el.focus({ preventScroll: false });
      if (document.activeElement === el) return true;
    }
    return false;
  }

  // ---- header: robot, state word, agent, title, reason, bubble; built once ----
  function buildHead() {
    const bot = h('span', { class: 'slot' });
    const word = h('span', { class: 'slot' });
    const agent = h('span', { class: 'agent' });
    const title = h('h2', { id: 'panel-title' });
    const reason = h('div', { class: 'reason' });
    const say = h('div', { class: 'slot' });
    const close = h('button', { type: 'button', class: 'panel-close', id: 'panel-close', 'aria-label': 'Close details', onclick: () => api.close() },
      'Close ', h('span', { 'aria-hidden': 'true', text: '✕' }));
    const node = h('div', { class: 'ph' },
      h('div', { class: 'ph-top' }, bot, h('div', { class: 'ph-who' }, h('div', { class: 'ph-row' }, word, agent), title), close),
      reason, say);
    return { node, bot, word, agent, title, reason, say, close, sig: {} };
  }

  /** Replaces a slot's content only when its signature changed. */
  function fillSlot(sigs, name, slot, sig, build) {
    if (sigs[name] === sig) return;
    sigs[name] = sig;
    const n = build();
    if (n) slot.replaceChildren(n);
    else slot.replaceChildren();
  }
  const setText = (el, t) => { if (el.textContent !== t) el.textContent = t; };

  function renderHead(s) {
    const st = V.stateOf(s);
    const label = V.stateLabel(s) || '';
    const b = V.bubbleFor(s);
    fillSlot(head.sig, 'bot', head.bot, `${s.agent}|${st}`, () => UI.robot(s, 'lg'));
    fillSlot(head.sig, 'word', head.word, `${st}|${label}`, () => UI.stateWord(s));
    fillSlot(head.sig, 'say', head.say, JSON.stringify(b), () => UI.bubble(s));
    setText(head.agent, AGENT_NAME[s.agent] || '');
    head.agent.className = 'agent ' + (AGENT_NAME[s.agent] ? s.agent : '');
    setText(head.title, V.title(s) || 'Untitled session');
    // The bubble already says why a session needs you; the reason adds to it for the other states.
    const reason = str(s.statusReason).trim();
    const showReason = reason && st !== 'need' && reason !== b.text;
    head.reason.hidden = !showReason;
    setText(head.reason, showReason ? reason : '');
    head.reason.className = 'reason' + (st === 'fail' ? ' bad' : '');
  }

  // ---- sections ----
  const slug = (name) => name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

  function applyCollapsed(sh, name) {
    const closed = collapsed.has(name);
    sh.btn.setAttribute('aria-expanded', String(!closed));
    sh.content.hidden = closed;
  }

  function makeShell(name) {
    const id = 'psec-' + slug(name);
    const label = h('span', { class: 'sec-l' });
    const btn = h('button', { type: 'button', class: 'sec-t', 'aria-expanded': 'true', 'aria-controls': id, onclick: () => toggle(name) },
      h('span', { class: 'chev', 'aria-hidden': 'true' }), label);
    const content = h('div', { class: 'sec-b', id });
    const node = h('section', { class: 'sec', 'data-sec': name }, h('h3', null, btn), content);
    const sh = { node, btn, label, content, sig: null };
    applyCollapsed(sh, name);
    return sh;
  }

  function toggle(name) {
    if (collapsed.has(name)) collapsed.delete(name);
    else collapsed.add(name);
    saveCollapsed();
    const sh = shells.get(name);
    if (sh) applyCollapsed(sh, name);
  }

  /** Puts new content in a section's body. Focus inside it moves to the same position in the new content. */
  function refill(sh, content, note) {
    const active = document.activeElement;
    const at = sh.content.contains(active) ? [...sh.content.querySelectorAll(FOCUSABLE)].indexOf(active) : -1;
    sh.content.replaceChildren(...[content, note ? h('div', { class: 'note', text: note }) : null].filter(Boolean));
    if (at >= 0) {
      const list = [...sh.content.querySelectorAll(FOCUSABLE)];
      (list[Math.min(at, list.length - 1)] || sh.btn).focus({ preventScroll: true });
    }
  }

  const list = (items, cls) => (items.length ? h('ul', { class: 'list' + (cls ? ' ' + cls : '') }, items) : null);
  const icon = (cls, glyph) => h('span', { class: 'ic ' + cls, 'aria-hidden': 'true', text: glyph });
  const PLAN_ICON = { completed: ['done', '✓'], in_progress: ['act', '▶'], cancelled: ['pend', '–'] };

  /** A row linking to another session: its robot, its title (opens it here) and its state in words. */
  function sessionLink(k) {
    const o = host.session(k);
    return h('li', null,
      o ? UI.robot(o, 'xs') : icon('pend', '·'),
      h('button', { type: 'button', class: 'lnk', onclick: () => api.open(k), text: (o && V.title(o)) || 'Untitled session' }),
      o ? UI.stateWord(o) : h('span'));
  }

  function kv(pairs) {
    const rows = pairs.filter((p) => p[1] != null && p[1] !== '' && !Number.isNaN(p[1]));
    return rows.length ? h('dl', { class: 'kv' }, rows.map(([k, v]) => [h('dt', { text: k }), h('dd', { text: String(v) })])) : null;
  }

  /**
   * The sections, in today's order. Each: name (stable: the collapsed set and the shell are keyed on
   * it), label (shown), sig (the data it shows) and build() -> [content, note], or null to leave it out.
   */
  function sections(s) {
    const plan = s.plan || {};
    const counts = s.counts || {};
    const bg = s.background || {};
    const tokens = s.tokens || null;
    const out = [];
    const add = (name, label, data, build) => out.push({ name, label, sig: JSON.stringify(data === undefined ? null : data), build });

    const parent = s.parentKey && host.session(s.parentKey);
    if (parent) add('Started by', 'Started by', [parent.key, parent.status, V.title(parent)], () => [list([sessionLink(parent.key)])]);

    if (str(s.task).trim()) add('Task', s.subagent ? 'Brief' : 'Task', s.task, () => [h('div', { class: 'task' }, UI.richText(str(s.task)))]);
    if (str(s.finalMessage).trim()) add('Final message', 'Final message', s.finalMessage, () => [h('div', { class: 'task' }, UI.richText(str(s.finalMessage)))]);

    const items = arr(plan.items);
    const done = num(plan.done) || 0;
    const total = num(plan.total) || 0;
    if (items.length) {
      add('Plan', total ? `Plan · ${done}/${total}` : 'Plan', items, () => [list(items.map((i) => {
        const [cls, glyph] = PLAN_ICON[i && i.status] || ['pend', '○'];
        return h('li', null, icon(cls, glyph), h('span', { class: 'tx', text: str(i && i.content) }), h('span'));
      }))]);
    }

    const kids = arr(host.children(s.key)).slice().sort(V.byUrgency);
    if (kids.length) {
      add('Subagents', `Subagents · ${kids.length}`, kids.slice(0, 60).map((k) => [k.key, k.status, V.title(k), k.lastActivityAt]),
        () => [list(kids.slice(0, 60).map((k) => sessionLink(k.key)), 'subs'), kids.length > 60 ? `Showing 60 of ${kids.length}` : null]);
    }

    const blockers = arr(s.blockers).filter(Boolean);
    const unresolved = num(s.unresolvedAtEnd);
    if (blockers.length) {
      add('Blockers', 'Blockers', [blockers, unresolved], () => [list(blockers.slice().reverse().map((b) => {
        const reset = V.blockerReset(b);
        return h('li', null,
          icon(b.open ? (b.severity === 'blocking' ? 'bad' : 'warn') : 'pend', b.open ? '⚠' : '✓'),
          h('span', { class: 'tx' }, b.kind ? `${b.kind}: ` : '', UI.richText(str(b.text)), reset ? ` · ${reset}` : '', b.open ? '' : ' (resolved)'),
          h('span', { class: 't', text: clock(b.ts) }));
      })),
      unresolved ? `${unresolved} issue(s) were still open when this session ended.` : null]);
    }

    const tests = arr(s.tests).filter(Boolean);
    if (tests.length) {
      add('Tests & checks', 'Tests & checks', tests, () => [list(tests.slice().reverse().map((t) => {
        const ic = TEST[t.status] || { glyph: '·', cls: 'pend' };
        const took = num(t.durationMs) ? ` · ${(t.durationMs / 1000).toFixed(1)}s` : '';
        return h('li', { title: str(t.command) || null }, icon(ic.cls, ic.glyph), h('span', { class: 'tx', text: testText(t) + took }), h('span', { class: 't', text: clock(t.ts) }));
      }))]);
    }

    const ms = arr(s.milestones).filter(Boolean);
    if (ms.length) {
      add('Milestones', 'Milestones', ms, () => [list(ms.slice().reverse().map((m) => h('li', null,
        icon('done', '◆'), h('span', { class: 'tx' }, UI.richText(str(m.text))), h('span', { class: 't', text: clock(m.ts) }))))]);
    }

    const bgItems = arr(bg.items).filter(Boolean);
    const bgTotal = num(bg.total) || bgItems.length;
    if (bgItems.length) {
      // Elapsed time and "no output" are kept moving by the page's ticker; the rest is rebuilt on change.
      const now = Date.now();
      const stall = host.stallMs();
      const quietSig = bgItems.map((t) => (t.status === 'running' ? !!V.bgLine(t, now, stall).quiet : null));
      add('Background commands', `Background commands · ${bgTotal}`, [bgItems, bgTotal, quietSig], () => [list(bgItems.map((t) => {
        const b = BG[t.status] || BG.ended;
        if (t.status === 'running') {
          return h('li', { title: [t.command, t.lastLine].filter(Boolean).join('\n') || null },
            icon(b.cls, b.glyph),
            h('span', { class: 'tx' }, UI.bgLine(t, now, stall), t.kind === 'monitor' ? h('span', { class: 'bgm', text: 'watch' }) : null),
            h('span', { class: 't', text: clock(t.startedAt) }));
        }
        const took = dur(t.endedAt && t.startedAt ? t.endedAt - t.startedAt : null);
        const meta = [t.kind === 'monitor' ? 'watch' : null, b.label, t.exitCode != null ? `exit ${t.exitCode}` : null, took].filter(Boolean).join(' · ');
        return h('li', { title: [t.command, t.lastLine].filter(Boolean).join('\n') || null },
          icon(b.cls, b.glyph),
          h('span', { class: 'tx' }, bgName(t), h('span', { class: 'bgm', text: `  ${meta}` }), t.lastLine ? h('span', { class: 'bgo', text: str(t.lastLine) }) : null),
          h('span', { class: 't', text: clock(t.startedAt) }));
      })), bgTotal > bgItems.length ? `Showing ${bgItems.length} of ${bgTotal}` : null]);
    }

    const files = arr(s.files).filter((f) => typeof f === 'string' && f);
    const fileCount = num(counts.files) || files.length;
    if (files.length) {
      add('Files changed', 'Files changed', [files.slice(0, 40), fileCount], () => [list(files.slice(0, 40).map((f) => h('li', null, icon('pend', '✎'), h('span', { class: 'tx', text: f }), h('span')))),
        fileCount > 40 ? `Showing 40 of ${fileCount}` : null]);
    }

    // Where: the details that used to sit on the card (worktree, pid, process, headless, last test).
    const lt = s.lastTest;
    const pidNote = s.pidConfidence === 'best-effort' ? ' (best effort, matched by start time)' : s.pidConfidence === 'parent' ? ' (the parent session’s process)' : '';
    const where = [
      ['Project', s.project], ['Worktree', s.worktree], ['Branch', s.branch ? s.branch + (s.detached ? ' (detached)' : '') : null], ['Directory', s.cwd],
      ['PID', s.pid ? `${s.pid}${pidNote}` : 'unknown'],
      ['Process', s.alive === true ? 'running' : s.alive === false ? 'not running' : 'unknown'],
      ['Headless', s.headless === true ? 'yes' : null],
      ['Last test', lt ? joinParts(' · ', `${(TEST[lt.status] || { glyph: '·' }).glyph} ${testText(lt)}`, clock(lt.ts)) : null],
    ];
    add('Where', 'Where', where, () => [kv(where)]);

    const ctx = tokens && num(tokens.contextUsed);
    const win = tokens && num(tokens.contextWindow);
    const sess = [
      [s.subagent ? 'Subagent ID' : 'Session ID', s.subagent ? s.subagent.agentId : s.id],
      ['Subagent type', s.subagent ? [s.subagent.type, s.subagent.background ? 'background' : 'foreground'].filter(Boolean).join(' · ') : null],
      ['Workflow run', s.subagent ? s.subagent.workflow : null],
      ['Mode', [s.kind, s.entrypoint].filter(Boolean).join(' · ')], ['Model', s.model], ['Version', s.version], ['Permissions', s.permissionMode],
      ['Started', when(s.startedAt)], ['Last activity', when(s.lastActivityAt)],
      ['Tool calls', num(counts.tools) != null ? `${counts.tools} (${num(counts.errors) || 0} failed)` : null], ['Turns', num(counts.turns)],
      ['Tokens', tokens ? `in ${kfmt(num(tokens.input))} · cached ${kfmt(num(tokens.cacheRead))} · out ${kfmt(num(tokens.output))}` : null],
      ['Context used', ctx ? `${kfmt(ctx)}${win ? ` of ${kfmt(win)} (${Math.round((ctx / win) * 100)}%)` : ''}` : null],
      ['Rate limit used', tokens && num(tokens.rateUsedPct) != null ? tokens.rateUsedPct + '%' : null],
      ['Log file', s.source],
    ];
    add('Session', 'Session', sess, () => [kv(sess), s.historyTruncated ? 'This transcript is very large; only its beginning and most recent part were read.' : null]);

    if (!detail) add('Recent activity', 'Recent activity', 'loading', () => [null, 'Loading timeline…']);
    else {
      const tl = arr(s.timeline).filter(Boolean).slice(-80).reverse();
      if (tl.length) {
        add('Recent activity', 'Recent activity', tl, () => [list(tl.map((e) => {
          const kind = /^[a-z_-]+$/i.test(str(e.kind)) ? e.kind : 'event';
          return h('li', null, h('span', { class: 'k ' + kind, text: kind }), h('span', { class: 'tx', text: joinParts('  ', clock(e.ts), e.text) }));
        }), 'tl')]);
      }
    }
    return out;
  }

  function renderBody(s) {
    const want = sections(s);
    const names = new Set(want.map((x) => x.name));
    // A section that is no longer shown: if it holds focus, hand focus to the close button first.
    for (const [name, sh] of [...shells]) {
      if (names.has(name)) continue;
      if (sh.node.contains(document.activeElement)) head.close.focus({ preventScroll: true });
      sh.node.remove();
      shells.delete(name);
    }
    want.forEach((sec, i) => {
      let sh = shells.get(sec.name);
      if (!sh) shells.set(sec.name, (sh = makeShell(sec.name)));
      setText(sh.label, sec.label);
      if (sh.sig !== sec.sig) {
        sh.sig = sec.sig;
        const [content, note] = sec.build();
        refill(sh, content, note);
      }
      // Sections keep a fixed order, so only a new one is ever inserted; one holding focus never moves.
      if (body.children[i] !== sh.node) body.insertBefore(sh.node, body.children[i] || null);
    });
    if (readOnly.dataset.who !== (s.subagent ? 'subagent' : 'session')) {
      readOnly.dataset.who = s.subagent ? 'subagent' : 'session';
      readOnly.firstChild.textContent = `Read-only view. Nothing here can send input to or stop this ${readOnly.dataset.who}.`;
    }
    if (body.lastChild !== readOnly) body.append(readOnly);
  }

  function render() {
    if (!key) return;
    const s = detail || host.session(key) || { key };
    const top = drawer.scrollTop;
    renderHead(s);
    renderBody(s);
    if (drawer.scrollTop !== top) drawer.scrollTop = top;
  }

  function reset() {
    shells.clear();
    body.replaceChildren();
    head.sig = {};
    drawer.scrollTop = 0;
  }

  async function fetchDetail() {
    const k = key;
    if (!k) return;
    try {
      const r = await fetch('/api/sessions/' + encodeURIComponent(k), { cache: 'no-store' });
      if (!r.ok) throw new Error(String(r.status));
      const d = await r.json();
      if (key === k && d && typeof d === 'object') {
        detail = d;
        render();
      }
    } catch {
      /* the next update retries */
    }
  }

  /** The tile (desk or card) for a session in the current view, if it is shown. */
  function tileFor(k) {
    for (const n of document.querySelectorAll('#main [data-key]')) if (n.dataset.key === k) return n;
    return null;
  }

  // ---- focus trap: Tab and Shift+Tab cycle inside the panel while it is open ----
  function onKeydown(e) {
    if (e.key !== 'Tab' || !key) return;
    const items = [...drawer.querySelectorAll(FOCUSABLE)].filter(shown);
    if (!items.length) return;
    const at = items.indexOf(document.activeElement);
    const inside = drawer.contains(document.activeElement);
    if (e.shiftKey && (at === 0 || (at < 0 && !inside))) {
      e.preventDefault();
      items[items.length - 1].focus();
    } else if (!e.shiftKey && (at === items.length - 1 || (at < 0 && !inside))) {
      e.preventDefault();
      items[0].focus();
    }
  }
  function onFocusIn(e) {
    if (key && !drawer.contains(e.target)) head.close.focus();
  }

  const api = {
    /** Called once by app.js: how the panel reads sessions and tells the page that the selection changed. */
    connect(h0) {
      host = { ...host, ...h0 };
      drawer = document.getElementById('drawer');
      scrim = document.getElementById('scrim');
      body = document.getElementById('drawer-body');
      head = buildHead();
      readOnly = h('div', { class: 'sec ro-note' }, h('div', { class: 'note' }));
      drawer.insertBefore(head.node, body);
      drawer.setAttribute('aria-labelledby', 'panel-title');
      drawer.removeAttribute('aria-label');
      drawer.addEventListener('keydown', onKeydown);
      document.addEventListener('focusin', onFocusIn);
      scrim.addEventListener('click', () => api.close());
    },
    open(k) {
      if (!k || !drawer) return;
      if (!key) lastFocus = document.activeElement; // a link inside the panel keeps the first opener
      if (key !== k) {
        key = k;
        detail = null;
        clearTimeout(timer);
        timer = 0;
        reset();
      }
      drawer.hidden = false;
      scrim.hidden = false;
      render();
      fetchDetail();
      host.onChange();
      head.close.focus();
    },
    close() {
      if (!key) return;
      const k = key;
      key = null;
      detail = null;
      clearTimeout(timer);
      timer = 0;
      drawer.hidden = true;
      scrim.hidden = true;
      host.onChange();
      // The opener may be gone (the view switched, the desk went to the shelf, the banner row left):
      // then the same session's desk or card in the current view, else the page's main area.
      focusFirst([lastFocus, tileFor(k), document.getElementById('main')]);
      lastFocus = null;
    },
    /** A live update touched the open session: fetch its detail again soon (at most every 1.2 s). */
    refresh() {
      if (!key || timer) return;
      timer = setTimeout(() => { timer = 0; fetchDetail(); }, 1200);
    },
    isOpen: () => key !== null,
    current: () => key,
  };
  globalThis.AMPanel = api;
})();
