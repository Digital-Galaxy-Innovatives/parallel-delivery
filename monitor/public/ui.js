'use strict';
/* Small DOM builders shared by the monitor's views and panel (globalThis.AMUI). Session data only
   ever goes in through textContent / text nodes, never innerHTML. */
(function () {
  const V = globalThis.AMView;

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

  // Accepts a folded entry ({s, state}) or a bare session summary.
  const sessionOf = (x) => (x && x.s) || x || {};
  const stateFor = (x) => (x && x.s ? x.state : V.stateOf(sessionOf(x)));

  const GLYPH = { need: '✋', run: '●', stuck: '⏸', fail: '✕', idle: '○', done: '✓' };

  /** The robot for a session, in its state's pose. Decorative: the state word carries the meaning. */
  function robot(entry, size) {
    return globalThis.AMRobot.make(document, { agent: sessionOf(entry).agent, state: stateFor(entry), size });
  }

  /** The state in words, with its glyph: "✋ Needs you", "✕ Stopped". */
  function stateWord(x) {
    const st = stateFor(x);
    return h('span', { class: `state st-${st}` },
      h('span', { class: 'g', 'aria-hidden': 'true', text: GLYPH[st] || '·' }),
      V.stateLabel(sessionOf(x)));
  }

  /** The speech bubble: a small heading ("Asking you", "Doing now"…) and one sentence. */
  function bubble(x) {
    const b = V.bubbleFor(sessionOf(x));
    return h('div', { class: `say t-${b.tone}` }, h('small', { text: b.heading }), h('span', { class: 'say-text', text: b.text }));
  }

  /** The plan progress bar and "Step N of M", or null without a plan. */
  function progress(x) {
    const p = sessionOf(x).plan || {};
    const total = Number(p.total) || 0;
    if (total <= 0) return null;
    const done = Math.min(total, Math.max(0, Number(p.done) || 0));
    const label = done >= total ? `All ${total} steps done` : `Step ${done + 1} of ${total}`;
    const bar = h('div', { class: 'prog-bar', role: 'progressbar', 'aria-label': 'Plan progress', 'aria-valuemin': '0', 'aria-valuemax': String(total), 'aria-valuenow': String(done), 'aria-valuetext': label }, h('i'));
    bar.firstChild.style.width = Math.round((done / total) * 100) + '%';
    return h('div', { class: 'prog' }, bar, h('span', { class: 'prog-txt', text: label }));
  }

  /** Text with markdown links: https links become real links (new tab, no referrer), the rest is text. */
  function richText(str) {
    const out = h('span', { class: 'rich' });
    for (const seg of V.mdSegments(str)) {
      if (seg.href && /^https:\/\//i.test(seg.href)) out.append(h('a', { href: seg.href, rel: 'noopener noreferrer', target: '_blank', text: seg.text }));
      else out.append(document.createTextNode(seg.text));
    }
    return out;
  }

  /**
   * One running background item as a line: name, elapsed time, then a progress bar with its text, else
   * "no output for N min", else the latest output line. The `time.el` and `.q` nodes are kept moving
   * by the page's ticker (textContent only).
   */
  const finiteLo = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  function bgLine(item, now, stallMs) {
    const l = V.bgLine(item, now, stallMs);
    const kids = [h('span', { class: 'bgn', text: l.name })];
    if (l.elapsed) kids.push(h('time', { class: 'el', 'data-ts': item.startedAt, text: l.elapsed }));
    if (l.progress) {
      const pct = Math.round(l.progress.ratio * 100);
      const fill = h('div', { class: 'fill' });
      fill.style.width = pct + '%';
      kids.push(h('div', { class: 'bar', role: 'progressbar', 'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-valuenow': String(pct), 'aria-label': `${l.name}: ${l.progress.text}` }, fill),
        h('span', { class: 'bgp', text: l.progress.text }));
    } else if (l.quiet) kids.push(h('span', { class: 'q', 'data-lo': item.lastOutputAt, text: l.quiet }));
    else if (l.line) kids.push(h('span', { class: 'bgo', text: l.line }));
    const watch = item.kind === 'monitor' || finiteLo(item.lastOutputAt) == null;
    return h('div', { class: 'bgl', 'data-lo': watch ? null : item.lastOutputAt, 'data-quiet': watch ? null : l.quiet ? '1' : '0' }, kids);
  }

  globalThis.AMUI = { h, robot, stateWord, bubble, progress, richText, bgLine };
})();
