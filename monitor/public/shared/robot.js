'use strict';
// The agent robot, drawn as an inline SVG through the DOM (no innerHTML). Loads as
// window.AMRobot in the browser and through module.exports in Node. The poses
// (typing, blinking, waving, crossed eyes, smile, faded, still) are CSS on
// .bot.st-* in tokens.css.
(function () {
  const NS = 'http://www.w3.org/2000/svg';
  const SIZES = ['xs', 'sm', 'md', 'lg'];
  const AGENTS = ['claude', 'codex'];
  const STATES = ['run', 'need', 'fail', 'done', 'idle', 'stuck'];

  function make(doc, opts) {
    const o = opts || {};
    // Whitelist the class parts so nothing odd ever lands in the class attribute.
    const agent = AGENTS.includes(o.agent) ? o.agent : 'claude';
    const state = STATES.includes(o.state) ? o.state : 'idle';
    const size = SIZES.includes(o.size) ? o.size : 'md';

    const el = (tag, attrs, kids) => {
      const n = doc.createElementNS(NS, tag);
      for (const k of Object.keys(attrs || {})) n.setAttribute(k, attrs[k]);
      if (kids && kids.length) n.append(...kids);
      return n;
    };

    return el('svg', {
      class: `bot bot-${size} a-${agent} st-${state}`,
      viewBox: '0 0 40 44',
      'aria-hidden': 'true',
      focusable: 'false',
    }, [
      el('line', { class: 'antenna', x1: '20', y1: '2', x2: '20', y2: '8', stroke: 'currentColor', 'stroke-width': '2', 'stroke-linecap': 'round' }),
      el('circle', { class: 'antenna-tip', cx: '20', cy: '3', r: '2.6', fill: 'currentColor' }),
      el('rect', { class: 'head', x: '6', y: '8', width: '28', height: '19', rx: '8', fill: 'currentColor' }),
      el('rect', { class: 'visor', x: '10', y: '12', width: '20', height: '11', rx: '5' }),
      el('g', { class: 'eye' }, [
        el('circle', { cx: '16', cy: '17.5', r: '2' }),
        el('circle', { cx: '24', cy: '17.5', r: '2' }),
      ]),
      el('g', { class: 'x', fill: 'none', 'stroke-width': '1.6', 'stroke-linecap': 'round' }, [
        el('path', { d: 'M14 15.5l4 4M18 15.5l-4 4M22 15.5l4 4M26 15.5l-4 4' }),
      ]),
      el('g', { class: 'happy', fill: 'none', 'stroke-width': '1.6', 'stroke-linecap': 'round' }, [
        el('path', { d: 'M14 18.5q2-3 4 0M22 18.5q2-3 4 0' }),
      ]),
      el('rect', { class: 'body', x: '11', y: '28', width: '18', height: '12', rx: '4', fill: 'currentColor', opacity: '.85' }),
      el('rect', { class: 'arm-l', x: '5', y: '30', width: '5', height: '9', rx: '2.5', fill: 'currentColor' }),
      el('rect', { class: 'arm-r', x: '30', y: '30', width: '5', height: '9', rx: '2.5', fill: 'currentColor' }),
    ]);
  }

  const api = { make };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else globalThis.AMRobot = api;
})();
