'use strict';
const { clip } = require('./util');

function normStatus(s) {
  const v = String(s || 'pending').toLowerCase().replace(/[\s-]+/g, '_');
  if (/^(completed|complete|done|finished|success)$/.test(v)) return 'completed';
  if (/^(in_progress|inprogress|active|running|started)$/.test(v)) return 'in_progress';
  if (/^(cancelled|canceled|skipped)$/.test(v)) return 'cancelled';
  return 'pending';
}

/**
 * Tracks an agent's own task list (Claude TodoWrite / update_plan, Codex update_plan) and reports
 * which steps just completed, so they can become milestones.
 */
class PlanTracker {
  constructor() {
    this.items = [];
    this.updatedAt = null;
  }

  _set(next, ts) {
    const before = new Map(this.items.map((i) => [i.content, i.status]));
    const newlyDone = next.filter((i) => i.status === 'completed' && before.has(i.content) && before.get(i.content) !== 'completed').map((i) => i.content);
    // A brand-new list that arrives with finished steps still counts as progress worth showing once.
    this.items = next.slice(0, 60);
    this.updatedAt = ts ?? this.updatedAt;
    return newlyDone;
  }

  /** TodoWrite: [{content,status,activeForm}] */
  fromTodos(todos, ts) {
    if (!Array.isArray(todos)) return [];
    return this._set(
      todos.map((t) => ({ content: clip(t.content || t.activeForm || t.step || '', 160, { oneLine: true }), status: normStatus(t.status) })).filter((t) => t.content),
      ts,
    );
  }

  /** Codex update_plan: {plan:[{step,status}]} */
  fromCodexPlan(plan, ts) {
    if (!Array.isArray(plan)) return [];
    return this._set(
      plan.map((t) => ({ content: clip(t.step || t.content || '', 160, { oneLine: true }), status: normStatus(t.status) })).filter((t) => t.content),
      ts,
    );
  }

  /** Claude desktop update_plan: {items?, advance?, done?: number[], start?: number} (1-based) */
  fromUpdatePlan(input, ts) {
    if (!input || typeof input !== 'object') return [];
    const done = [];
    if (Array.isArray(input.items)) {
      done.push(...this._set(input.items.map((t) => ({ content: clip(t.content || '', 160, { oneLine: true }), status: normStatus(t.status) })).filter((t) => t.content), ts));
    }
    const items = this.items.map((i) => ({ ...i }));
    const finish = (i) => {
      if (i && i.status !== 'completed') {
        i.status = 'completed';
        done.push(i.content);
      }
    };
    if (input.advance) {
      const cur = items.find((i) => i.status === 'in_progress');
      finish(cur);
      const nxt = items.find((i) => i.status === 'pending');
      if (nxt) nxt.status = 'in_progress';
    }
    if (Array.isArray(input.done)) for (const n of input.done) finish(items[n - 1]);
    if (Number.isInteger(input.start) && items[input.start - 1] && items[input.start - 1].status !== 'completed') items[input.start - 1].status = 'in_progress';
    this.items = items;
    this.updatedAt = ts ?? this.updatedAt;
    return [...new Set(done)];
  }

  summary() {
    const total = this.items.length;
    const done = this.items.filter((i) => i.status === 'completed').length;
    const active = this.items.find((i) => i.status === 'in_progress');
    return { total, done, active: active ? active.content : null, items: this.items, updatedAt: this.updatedAt };
  }
}

module.exports = { PlanTracker, normStatus };
