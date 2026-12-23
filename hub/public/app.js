'use strict';
/* Team hub UI. Everything is rendered through textContent / text nodes, never innerHTML:
   session texts come from other machines. View-only: nothing here can act on a session. */
(() => {
  const $ = (s) => document.querySelector(s);

  function h(tag, props, ...kids) {
    const e = document.createElement(tag);
    if (props) {
      for (const [k, v] of Object.entries(props)) {
        if (v == null || v === false) continue;
        if (k === 'class') e.className = v;
        else if (k === 'text') e.textContent = v;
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
  const AGENT_NAME = { claude: 'Claude Code', codex: 'Codex' };
  const state = { sessions: new Map(), devices: new Map(), progress: new Map() };

  const ago = (t) => {
    if (t == null) return '';
    const s = Math.max(0, Math.round((Date.now() - t) / 1000));
    return s < 60 ? `${s}s ago` : s < 3600 ? `${Math.round(s / 60)}m ago` : s < 86400 ? `${Math.round(s / 3600)}h ago` : `${Math.round(s / 86400)}d ago`;
  };
  const title = (s) => s.name || s.task || (s.subagent ? `${s.subagent.type || 'subagent'}` : 'Session');

  function planBlock(s) {
    if (!s.plan || !s.plan.total) return null;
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
    const offline = !s.deviceOnline;
    const status = offline ? 'ended' : s.status;
    const st = STATUS[status] || STATUS.ended;
    const parent = s.parentKey ? state.sessions.get(s.parentKey) : null;
    const act = s.activity || {};
    const bg = s.background || {};
    return h(
      'article',
      { class: `card s-${status}${s.subagent ? ' sub' : ''}${s.blocked ? ' blocked' : ''}${offline ? ' offline' : ''}`, 'aria-label': `${AGENT_NAME[s.agent] || s.agent} ${title(s)}, ${offline ? 'device offline' : st.label}` },
      h('div', { class: 'row' },
        h('span', { class: 'agent ' + s.agent, text: AGENT_NAME[s.agent] || s.agent }),
        s.headless ? h('span', { class: 'chip', text: 'headless' }) : null,
        s.subagent ? h('span', { class: 'chip subc', title: [s.subagent.type, s.subagent.background ? 'background' : 'foreground'].filter(Boolean).join(' · '), text: 'subagent' }) : null,
        h('span', { class: 'spacer' }),
        offline ? h('span', { class: 'pill', title: `Device last seen ${ago(s.deviceLastSeenAt)}` }, `offline · ${STATUS[s.status] ? STATUS[s.status].label : s.status}`) : h('span', { class: 'pill' }, h('span', { class: 'g', 'aria-hidden': 'true', text: st.glyph }), st.label),
      ),
      h('div', { class: 'title', text: title(s) }),
      s.subagent ? h('div', { class: 'parent', text: `↳ from ${parent ? title(parent) : 'a session not shown'}` }) : null,
      h('div', { class: 'chips' },
        s.branch ? h('span', { class: 'chip br', text: (s.detached ? '⌖ ' : '⎇ ') + s.branch }) : null,
        s.worktree ? h('span', { class: 'chip', text: 'wt ' + s.worktree }) : null,
        s.model ? h('span', { class: 'chip', text: s.model }) : null,
        bg.running ? h('span', { class: 'chip', text: `${bg.running} command${bg.running === 1 ? '' : 's'} running` }) : null,
        bg.recentFailed ? h('span', { class: 'chip warn', text: `${bg.recentFailed} failed` }) : null,
      ),
      s.statusReason && !offline ? h('div', { class: 'reason' + (s.status === 'failed' || s.status === 'interrupted' ? ' bad' : ''), text: s.statusReason }) : null,
      act.text && !offline ? h('div', { class: 'activity', title: act.text }, act.text) : null,
      planBlock(s),
      s.blockers && s.blockers.length ? h('div', { class: 'bl', title: s.blockers.map((b) => b.text).join('\n'), text: `⚠ ${s.blockers[s.blockers.length - 1].text}` }) : null,
      h('div', { class: 'foot' }, testChip(s.lastTest), h('span', { class: 'spacer' }), h('span', { text: ago(s.lastActivityAt) })),
    );
  }

  function fillSelect(sel, values, label) {
    const cur = sel.value;
    const want = ['', ...values];
    const have = [...sel.options].map((o) => o.value);
    if (want.join('\n') !== have.join('\n')) {
      sel.replaceChildren(...want.map((v) => h('option', { value: v, text: v || label })));
      sel.value = want.includes(cur) ? cur : '';
    }
  }

  let pending = false;
  function schedule() {
    if (pending) return;
    pending = true;
    setTimeout(() => {
      pending = false;
      render();
    }, 300);
  }

  function progressRow(p) {
    const branch = p.workingBranchGreen === true
      ? { label: 'branch green', cls: 'chip ok' }
      : p.workingBranchGreen === false
        ? { label: 'branch red', cls: 'chip warn' }
        : { label: 'branch unknown', cls: 'chip' };
    const counts = [
      { txt: `${p.ready} ready`, cls: 'chip' },
      { txt: `${p.inProgress} in progress`, cls: 'chip' },
      { txt: `${p.inReview} in review`, cls: 'chip' },
      { txt: `${p.overlapping} overlapping`, cls: p.overlapping > 0 ? 'chip hint' : 'chip' },
      { txt: `${p.needsDecision} needs decision`, cls: p.needsDecision > 0 ? 'chip hint' : 'chip' },
      { txt: `${p.needsAttention} needs attention`, cls: p.needsAttention > 0 ? 'chip warn' : 'chip' },
      { txt: `${p.done} done`, cls: 'chip' },
    ];
    const mergeTxt = `merge ${p.lastMergeAt != null ? ago(p.lastMergeAt) : 'never'}`;
    const deployTxt = `deploy ${p.lastDeployAt != null ? ago(p.lastDeployAt) : 'never'}`;
    const updated = p.receivedAt != null ? `updated ${ago(p.receivedAt)}` : null;
    return h(
      'div',
      { class: 'progress-row', title: updated },
      h('div', { class: 'progress-counts' }, counts.map((c) => h('span', { class: c.cls, text: c.txt }))),
      h('div', { class: 'progress-meta' },
        h('span', { class: branch.cls, text: branch.label }),
        h('span', { class: 'note', text: mergeTxt }),
        h('span', { class: 'note', text: deployTxt }),
      ),
    );
  }

  function render() {
    const all = [...state.sessions.values()];
    fillSelect($('#project'), [...new Set([...all.map((s) => s.project), ...state.progress.keys()])].sort(), 'All projects');
    fillSelect($('#developer'), [...new Set(all.map((s) => s.developer))].sort(), 'All developers');
    fillSelect($('#device'), [...new Set(all.map((s) => s.device))].sort(), 'All devices');
    const q = $('#q').value.trim().toLowerCase();
    const f = { project: $('#project').value, developer: $('#developer').value, device: $('#device').value, subs: $('#subs').value };
    const shown = all.filter(
      (s) =>
        (!f.project || s.project === f.project) &&
        (!f.developer || s.developer === f.developer) &&
        (!f.device || s.device === f.device) &&
        (f.subs !== 'hide' || !s.subagent) &&
        (!q || [s.name, s.task, s.branch, s.worktree, s.developer, s.device, s.project].some((x) => x && String(x).toLowerCase().includes(q))),
    );
    const tree = new Map(); // project -> developer -> device -> sessions
    for (const s of shown) {
      const p = tree.get(s.project) || tree.set(s.project, new Map()).get(s.project);
      const d = p.get(s.developer) || p.set(s.developer, new Map()).get(s.developer);
      (d.get(s.device) || d.set(s.device, []).get(s.device)).push(s);
    }
    const projects = new Set(tree.keys());
    for (const proj of state.progress.keys()) {
      if (f.project && proj !== f.project) continue;
      if (f.developer || f.device) continue;
      if (q && !proj.toLowerCase().includes(q)) continue;
      projects.add(proj);
    }
    const order = (a, b) => (STATUS[a.status] || STATUS.ended).rank - (STATUS[b.status] || STATUS.ended).rank || (b.lastActivityAt || 0) - (a.lastActivityAt || 0);
    const sections = [];
    for (const project of [...projects].sort((a, b) => String(a).localeCompare(String(b)))) {
      const devs = tree.get(project);
      const prog = state.progress.get(project);
      const blocks = [];
      if (devs) {
        for (const [developer, devices] of [...devs].sort((a, b) => String(a[0]).localeCompare(String(b[0])))) {
          for (const [device, list] of [...devices].sort((a, b) => String(a[0]).localeCompare(String(b[0])))) {
            const online = list.some((s) => s.deviceOnline);
            const seen = Math.max(...list.map((s) => s.deviceLastSeenAt || 0));
            blocks.push(
              h('div', { class: 'devgroup' + (online ? '' : ' offline') },
                h('h3', {}, `${developer} · ${device}`, h('span', { class: 'note', text: online ? `  ${list.length} session${list.length === 1 ? '' : 's'}` : `  offline · last seen ${ago(seen)}` })),
                h('div', { class: 'grid' }, list.sort(order).map(card)),
              ),
            );
          }
        }
      } else {
        blocks.push(h('p', { class: 'prog-none note', text: 'No shared sessions right now.' }));
      }
      sections.push(h('section', { class: 'group' }, h('h2', { text: project }), prog ? progressRow(prog) : null, blocks));
    }
    $('#main').replaceChildren(...(sections.length ? sections : [h('p', { class: 'empty', text: all.length || state.progress.size ? 'No session or project matches the filters.' : 'No shared sessions yet. They appear here once a developer’s monitor reports to this hub.' })]));
  }

  function connect() {
    const es = new EventSource('/api/events');
    const conn = (text, ok) => {
      $('#conn-text').textContent = text;
      $('#conn').className = 'conn' + (ok ? ' ok' : '');
    };
    es.addEventListener('snapshot', (e) => {
      const d = JSON.parse(e.data);
      state.sessions = new Map(d.sessions.map((s) => [s.key, s]));
      state.devices = new Map(d.devices.map((x) => [x.id, x]));
      state.progress = new Map((d.progress || []).map((p) => [p.project, p]));
      conn('Live', true);
      render();
    });
    es.addEventListener('progress', (e) => {
      const p = JSON.parse(e.data);
      state.progress.set(p.project, p);
      schedule();
    });
    es.addEventListener('progress-remove', (e) => {
      state.progress.delete(JSON.parse(e.data).project);
      schedule();
    });
    es.addEventListener('session', (e) => {
      const s = JSON.parse(e.data);
      state.sessions.set(s.key, s);
      schedule();
    });
    es.addEventListener('remove', (e) => {
      state.sessions.delete(JSON.parse(e.data).key);
      schedule();
    });
    es.addEventListener('device', (e) => {
      const d = JSON.parse(e.data);
      state.devices.set(d.id, d);
      for (const s of state.sessions.values()) if (s.deviceId === d.id) Object.assign(s, { deviceOnline: d.online, deviceLastSeenAt: d.lastSeenAt });
      schedule();
    });
    es.onerror = () => {
      conn('Reconnecting…', false);
      fetch('/api/sessions').then((r) => {
        if (r.status === 401) location.href = '/';
      }, () => {});
    };
  }

  for (const id of ['#q', '#project', '#developer', '#device', '#subs']) $(id).addEventListener('input', render);
  setInterval(render, 30000); // keep "x ago" labels current
  connect();
})();
