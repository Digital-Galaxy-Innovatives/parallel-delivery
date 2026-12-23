'use strict';
// Plain snapshots for the rule tests: what board.cjs would make of GitHub's answers.
const path = require('node:path');

const scripts = path.resolve(__dirname, '../../skill/parallel-delivery/scripts');
const load = (name) => require(path.join(scripts, 'fleet', `${name}.cjs`));

const NOW = Date.parse('2030-01-10T12:00:00Z');
const MIN = 60000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const SHA = 'a'.repeat(40);
const HEAD = 'b'.repeat(40);

const settingsText = (extra = []) => ['fleet: on', 'working_branch: dev', 'release_branch: main',
  'coordinator_agent: claude:model-a', 'agents: claude:model-a, codex:model-b', 'deploy_command: node deploy.js', ...extra].join('\n');
const settings = (extra) => load('settings').parse(settingsText(extra));

const tool = (name, model, account = 'A') => ({ tool: name, models: [model], account });
const BOTH = [tool('claude', 'model-a'), tool('codex', 'model-b')];
const card = (server, { tools = BOTH, jobs = 2, at = NOW - DAY } = {}) => ({ server, jobs, at, tools });

const issue = (number, o = {}) => ({ number, title: `Story ${number}`, body: 'Do the thing.', labels: [], assignees: [],
  createdAt: NOW - 2 * DAY, updatedAt: NOW - DAY, claimed: [], claimedAt: null, own: [], ...o });
const ready = (number, o) => issue(number, { labels: ['agent-ready'], ...o });
const fleetIssue = (number, o) => issue(number, { labels: ['agent-ready', 'fleet', 'in-progress'], assignees: ['fleet-bot'], ...o });

const green = [{ name: 'test', state: 'pass', url: 'https://example.invalid/run/1' }];
const red = [{ name: 'lint', state: 'fail', url: 'https://example.invalid/run/2' }];
const pr = (number, o = {}) => ({ number, branch: `feature/x-${number}-thing`, head: HEAD, base: 'dev', mergeable: 'MERGEABLE',
  draft: false, fork: false, createdAt: NOW - DAY, story: null, checks: green, reviews: [], own: [], ...o });
const review = (verdict, { commit = HEAD.slice(0, 7), at = NOW - HOUR, id = 1 } = {}) => ({ id, verdict, commit, at, body: `Review: ${verdict} at ${commit}\n\nnotes` });

// A build brief of story <issue>; its branch is feature/x-<issue>-thing-a<attempt>.
const brief = (id, number, o = {}) => ({ id, issue: number, attempt: 1, kind: 'build', from: 'dev', tool: 'claude', model: 'model-a',
  effort: 'high', runner: ['self-hosted', 'one'], counts: true, at: NOW - 3 * HOUR, text: `Build story ${number}.`,
  ...o, branch: o.branch ?? `feature/x-${number}-thing-a${o.attempt ?? 1}` });
const done = (briefId, outcome = 'done', o = {}) => ({ brief: briefId, outcome, account: null, resetAt: null, at: NOW - 2 * HOUR, on: null, ...o });

function snapshot(parts = {}) {
  const s = { now: NOW, me: 'fleet-bot', cfg: settings(), working: { sha: SHA, check: 'green', failed: [] },
    cards: [card('one')], issues: [], prs: [], merged: [], briefs: [], results: [], runs: [], remoteBranches: [],
    changes: [], lock: null, bad: [], ...parts };
  s.status = { issue: 1, labels: [], commentId: null, body: '', ...parts.status,
    state: { deployedSha: SHA, deployTriedSha: SHA, ...parts.status?.state } };
  return s;
}

// What a pass does with the coordinator's answer (an object, a text, or null for none).
function pass(s, answer = null) {
  const rules = load('rules');
  let checked = { answer: null, refused: [] };
  if (answer !== null) {
    const text = typeof answer === 'string' ? answer : JSON.stringify(answer);
    checked = load('coordinator').check(text, rules.plan(s, null).asked, s);
  }
  const p = rules.plan(s, checked.answer);
  return { ...p, refused: [...checked.refused, ...p.refused], of: (type) => p.actions.filter((a) => a.type === type) };
}

const start = (number, o = {}) => ({ issue: number, brief: `Build ${number}.`, tool: 'codex', model: 'model-b', effort: 'high', reason: 'separate files', ...o });
const fix = (number, o = {}) => ({ issue: number, brief: `Fix ${number}.`, tool: 'claude', model: 'model-a', effort: 'medium', ...o });

module.exports = { scripts, load, NOW, MIN, HOUR, DAY, SHA, HEAD, BOTH, settings, settingsText, tool, card, issue, ready, fleetIssue,
  green, red, pr, review, brief, done, snapshot, pass, start, fix };
