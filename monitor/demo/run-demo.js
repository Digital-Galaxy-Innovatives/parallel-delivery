#!/usr/bin/env node
'use strict';
/**
 * Runs the monitor against made-up Claude Code and Codex transcripts, so the UI can be looked at,
 * checked in a browser and screenshotted without any real session data.
 *
 *   node demo/run-demo.js [--port 4398] [--out <dir>]
 *
 * Everything here is invented: two projects (acme-shop, atlas-api), their branches, tasks, plans,
 * commands and messages. Nothing is read from the real ~/.claude or ~/.codex.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const iso = (ms) => new Date(ms).toISOString();
const jl = (objs) => objs.map((o) => JSON.stringify(o)).join('\n') + '\n';
const uuid = () => crypto.randomUUID();
const MIN = 60000;
const SEC = 1000;

// ---- fake projects -------------------------------------------------------------------------------

/** A project folder with .git/HEAD, so the monitor names it after the folder. */
function makeRepo(root, name, branch) {
  const dir = path.join(root, name);
  fs.mkdirSync(path.join(dir, '.git'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.git', 'HEAD'), `ref: refs/heads/${branch}\n`);
  return dir;
}

/** A linked worktree of a project: its own folder and branch, reported under the project's name. */
function makeWorktree(root, repoDir, name, branch) {
  const dir = path.join(root, 'worktrees', path.basename(repoDir), name);
  const gitDir = path.join(repoDir, '.git', 'worktrees', name);
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(gitDir, { recursive: true });
  fs.writeFileSync(path.join(gitDir, 'HEAD'), `ref: refs/heads/${branch}\n`);
  fs.writeFileSync(path.join(dir, '.git'), `gitdir: ${gitDir}\n`);
  return dir;
}

// ---- Claude transcripts --------------------------------------------------------------------------

const U = (text) => ({ k: 'user', text });
const T = (id, name, input) => ({ k: 'tool', id, name, input });
const R = (id, content, isError = false) => ({ k: 'result', id, content, isError });
const S = (text) => ({ k: 'say', text });
const INTERRUPT = { k: 'interrupt' };

/** Spread `events` evenly over the `span` ms that end at `end`, and turn them into transcript records. */
function claudeRecords({ id, cwd, branch, title, events, end, span, model = 'claude-sonnet-4-5' }) {
  const start = end - span;
  const n = events.length;
  const out = [];
  if (title) out.push({ type: 'custom-title', customTitle: title, sessionId: id });
  events.forEach((ev, i) => {
    const ts = start + Math.round((span * i) / Math.max(1, n - 1));
    const base = { sessionId: id, cwd, gitBranch: branch, version: '2.1.0', entrypoint: 'cli', timestamp: iso(ts), isSidechain: false };
    const usage = { input_tokens: 1200 + i * 90, cache_read_input_tokens: 18000 + i * 2100, output_tokens: 150 + i * 12 };
    const assistant = (content, stop) => ({ ...base, type: 'assistant', message: { id: `${id}-m${i}`, model, role: 'assistant', stop_reason: stop, usage, content } });
    if (ev.k === 'user') out.push({ ...base, type: 'user', permissionMode: 'default', message: { role: 'user', content: ev.text } });
    else if (ev.k === 'tool') out.push(assistant([{ type: 'tool_use', id: ev.id, name: ev.name, input: ev.input }], 'tool_use'));
    else if (ev.k === 'result') out.push({ ...base, type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: ev.id, is_error: ev.isError, content: ev.content }] } });
    else if (ev.k === 'say') out.push(assistant([{ type: 'text', text: ev.text }], 'end_turn'));
    else if (ev.k === 'interrupt') out.push({ ...base, type: 'user', message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user]' }] } });
  });
  return out;
}

/** A Claude Code subagent transcript: every record is a sidechain record. */
function subagentRecords({ agentId, cwd, branch, prompt, command, end }) {
  const base = (ms) => ({ isSidechain: true, agentId, cwd, gitBranch: branch, version: '2.1.0', timestamp: iso(ms) });
  return [
    { ...base(end - 40 * SEC), type: 'user', message: { role: 'user', content: prompt } },
    { ...base(end - 30 * SEC), type: 'assistant', message: { id: `${agentId}-1`, model: 'claude-sonnet-4-5', role: 'assistant', content: [{ type: 'tool_use', id: `${agentId}-t1`, name: 'Grep', input: { pattern: 'CartLine' } }] } },
    { ...base(end - 20 * SEC), type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `${agentId}-t1`, content: 'src/cart/CartLine.jsx:12' }] } },
    { ...base(end - 5 * SEC), type: 'assistant', message: { id: `${agentId}-2`, model: 'claude-sonnet-4-5', role: 'assistant', content: [{ type: 'tool_use', id: `${agentId}-t2`, name: 'Bash', input: { command } }] } },
  ];
}

function writeSubagent(dir, rec, description, end) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `agent-${rec.agentId}.jsonl`), jl(subagentRecords({ ...rec, end })));
  fs.writeFileSync(path.join(dir, `agent-${rec.agentId}.meta.json`), JSON.stringify({ agentType: 'general-purpose', requestShape: 'background', spawnDepth: 1, description }));
}

// ---- Codex rollouts ------------------------------------------------------------------------------

function codexRollout({ id, cwd, branch, task, finalMessage, plan, start, end, rateLimits }) {
  const ts = (f) => iso(start + Math.round((end - start) * f));
  let ordinal = 0;
  const rec = (f, type, payload) => ({ timestamp: ts(f), ordinal: ordinal++, type, payload });
  const out = [
    rec(0, 'session_meta', { id, session_id: id, timestamp: ts(0), cwd, originator: 'codex_exec', source: 'exec', cli_version: '0.1.0', git: { branch, commit_hash: 'c0ffee1' } }),
    rec(0.02, 'event_msg', { type: 'task_started', turn_id: 'turn1' }),
    rec(0.04, 'event_msg', { type: 'thread_settings_applied', thread_settings: { model: 'gpt-5-codex', approval_policy: 'never' } }),
    rec(0.06, 'event_msg', { type: 'item_completed', item: { type: 'UserMessage', content: [{ type: 'text', text: task }] } }),
    rec(0.2, 'response_item', { type: 'function_call', name: 'update_plan', call_id: 'p1', arguments: JSON.stringify({ plan }) }),
    rec(0.5, 'event_msg', { type: 'item_completed', item: { type: 'CommandExecution', id: 'c1', command: ['bash', '-lc', 'npm test'], cwd, status: 'completed', exit_code: 0, aggregated_output: '# tests 31\n# pass 31\n# fail 0\n', duration: { secs: 6, nanos: 0 } } }),
    rec(0.9, 'event_msg', { type: 'token_count', info: { total_token_usage: { input_tokens: 41000, cached_input_tokens: 30000, output_tokens: 2100 }, last_token_usage: { input_tokens: 9000 }, model_context_window: 200000 }, rate_limits: rateLimits }),
    rec(1, 'event_msg', { type: 'task_complete', last_agent_message: finalMessage }),
  ];
  return out;
}

// ---- the demo ------------------------------------------------------------------------------------

const AREAS = [
  ['Fix', 'discount stacking on gift cards', 'fix/gift-card-discounts', 'Gift cards no longer stack with sale prices.'],
  ['Add', 'wishlist sharing links', 'feat/wishlist-share', 'Wishlists can be shared with a read-only link.'],
  ['Refactor', 'the product search query builder', 'refactor/search-builder', 'Search queries are built in one place now.'],
  ['Update', 'shipping rate tables for 2027', 'chore/shipping-rates-2027', 'Rate tables updated; the old ones are kept for refunds.'],
  ['Fix', 'broken image sizes on the product grid', 'fix/grid-image-sizes', 'Grid images keep their aspect ratio.'],
  ['Add', 'order confirmation email preview', 'feat/email-preview', 'Preview route added under /admin/emails.'],
  ['Document', 'the inventory sync job', 'docs/inventory-sync', 'Added a runbook with the failure modes.'],
  ['Fix', 'timezone drift in the sale countdown', 'fix/sale-countdown-tz', 'Countdown uses the store timezone.'],
  ['Add', 'coupon usage limits per customer', 'feat/coupon-limits', 'Limits enforced at checkout, with tests.'],
  ['Remove', 'the legacy promo banner component', 'chore/drop-promo-banner', 'Banner and its styles removed, nothing else used it.'],
  ['Speed up', 'category page rendering', 'perf/category-render', 'Category pages render about 40% faster.'],
  ['Fix', 'double submit on the payment form', 'fix/payment-double-submit', 'The button disables itself after the first click.'],
];

/**
 * Writes the made-up Claude and Codex homes under `root`.
 * `liveFiles` lists the transcripts of sessions that must look alive; the CLI keeps those fresh.
 */
function buildDemo(root, now = Date.now()) {
  const claudeHome = path.join(root, 'claude-home');
  const codexHome = path.join(root, 'codex-home');
  const projects = path.join(claudeHome, 'projects');
  fs.mkdirSync(path.join(claudeHome, 'sessions'), { recursive: true });
  fs.mkdirSync(projects, { recursive: true });
  fs.mkdirSync(codexHome, { recursive: true });

  const shop = makeRepo(root, 'acme-shop', 'main');
  const atlas = makeRepo(root, 'atlas-api', 'main');
  const liveFiles = [];
  const slugOf = (cwd) => path.join(projects, path.relative(root, cwd).replace(/[^A-Za-z0-9]+/g, '-'));

  function writeClaude(spec, { live = false } = {}) {
    const id = spec.id || uuid();
    const recs = claudeRecords({ ...spec, id });
    const dir = slugOf(spec.cwd);
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${id}.jsonl`);
    fs.writeFileSync(file, jl(recs));
    const t = new Date(spec.end);
    fs.utimesSync(file, t, t);
    if (live) liveFiles.push(file);
    return { id, file, dir };
  }

  function addSubagents(parent, subs, end) {
    const dir = path.join(parent.dir, parent.id, 'subagents');
    for (const s of subs) {
      writeSubagent(dir, s.rec, s.description, end);
      liveFiles.push(path.join(dir, `agent-${s.rec.agentId}.jsonl`));
    }
  }

  // 1. Asking a question (needs you)
  const taxCwd = makeWorktree(root, shop, 'checkout-tax', 'feat/checkout-tax');
  writeClaude({
    cwd: taxCwd, branch: 'feat/checkout-tax', title: 'Add sales tax to checkout', end: now - 25 * SEC, span: 6 * MIN,
    events: [
      U('Add sales tax to the checkout total. Rates live in config/tax-rates.json.'),
      T('q1', 'Read', { file_path: path.join(taxCwd, 'src', 'checkout', 'total.js') }),
      R('q1', 'export function orderTotal(lines) { ... }'),
      T('q2', 'Grep', { pattern: 'taxRate' }),
      R('q2', 'config/tax-rates.json:3'),
      T('q3', 'AskUserQuestion', { questions: [{ question: 'Should tax apply to each line item or to the order subtotal?', header: 'Tax base', options: [{ label: 'Per line item' }, { label: 'Order subtotal' }] }] }),
    ],
  }, { live: true });

  // 2. Waiting for approval (a quick tool left pending)
  const rlCwd = makeWorktree(root, atlas, 'rate-limit-headers', 'fix/rate-limit-headers');
  writeClaude({
    cwd: rlCwd, branch: 'fix/rate-limit-headers', title: 'Send Retry-After on 429s', end: now - 100 * SEC, span: 5 * MIN, model: 'claude-opus-4-1',
    events: [
      U('Return a Retry-After header on 429 responses from the public API.'),
      T('a1', 'Grep', { pattern: '429' }),
      R('a1', 'src/middleware/rate-limit.js:41'),
      T('a2', 'Edit', { file_path: path.join(rlCwd, 'src', 'middleware', 'rate-limit.js'), old_string: 'res.status(429)', new_string: "res.set('Retry-After', retryAfter).status(429)" }),
    ],
  }, { live: true });

  // 3. Working through a plan, with two subagents
  const cartCwd = makeWorktree(root, shop, 'cart-redesign', 'feat/cart-redesign');
  const todos = (states) => ({ todos: ['Audit the current cart components', 'Extract a CartLine component', 'Wire up the quantity stepper', 'Update the snapshot tests', 'Check the mobile layout'].map((content, i) => ({ content, status: states[i] })) });
  const cart = writeClaude({
    cwd: cartCwd, branch: 'feat/cart-redesign', title: 'Redesign the cart page', end: now - 12 * SEC, span: 9 * MIN, model: 'claude-opus-4-1',
    events: [
      U('Redesign the cart page: one line component, a quantity stepper, and a clear order summary.'),
      T('c1', 'TodoWrite', todos(['in_progress', 'pending', 'pending', 'pending', 'pending'])),
      R('c1', 'ok'),
      T('c2', 'Read', { file_path: path.join(cartCwd, 'src', 'cart', 'Cart.jsx') }),
      R('c2', 'export function Cart() { ... }'),
      T('c3', 'TodoWrite', todos(['completed', 'in_progress', 'pending', 'pending', 'pending'])),
      R('c3', 'ok'),
      T('c4', 'Write', { file_path: path.join(cartCwd, 'src', 'cart', 'CartLine.jsx') }),
      R('c4', 'created'),
      T('c5', 'TodoWrite', todos(['completed', 'completed', 'in_progress', 'pending', 'pending'])),
      R('c5', 'ok'),
      T('c6', 'Edit', { file_path: path.join(cartCwd, 'src', 'cart', 'Cart.jsx') }),
      R('c6', 'edited'),
      T('c7', 'Bash', { command: 'npm run build' }),
    ],
  }, { live: true });
  addSubagents(cart, [
    { description: 'Write tests for CartLine', rec: { agentId: 'cartlinetests', cwd: cartCwd, branch: 'feat/cart-redesign', prompt: 'Write unit tests for the new CartLine component and run them.', command: 'npm test -- CartLine' } },
    { description: 'Audit cart accessibility labels', rec: { agentId: 'cartaudit', cwd: cartCwd, branch: 'feat/cart-redesign', prompt: 'List every control on the cart page that has no accessible label.', command: 'npm run lint:a11y' } },
  ], now - 6 * SEC);

  // 4. A background command still running
  const docsCwd = makeWorktree(root, atlas, 'openapi-docs', 'chore/openapi-docs');
  writeClaude({
    cwd: docsCwd, branch: 'chore/openapi-docs', title: 'Publish the OpenAPI docs', end: now - 20 * SEC, span: 4 * MIN,
    events: [
      U('Generate the OpenAPI docs from the route definitions and check they render.'),
      T('d1', 'Bash', { command: 'npm run docs:build' }),
      R('d1', 'Wrote 48 routes to docs/openapi.json'),
      T('d2', 'Bash', { command: 'npm run docs:serve', run_in_background: true, description: 'Docs preview server on :4000' }),
      R('d2', 'Command running in background with ID: bgdocs1.'),
      T('d3', 'Bash', { command: 'curl -s localhost:4000/health' }),
    ],
  }, { live: true });

  // 4b. Three background commands: one with a count, one that prints a line, one quiet for 8 minutes.
  // Their output files are written once and never touched again, so the heartbeat keeps the quiet one quiet.
  const apiCwd = makeWorktree(root, atlas, 'integration-suite', 'feat/integration-suite');
  const tasksDir = path.join(root, 'tasks');
  fs.mkdirSync(tasksDir, { recursive: true });
  const bgOut = (id, text, ageMs) => {
    const file = path.join(tasksDir, `${id}.output`);
    fs.writeFileSync(file, text);
    const t = new Date(now - ageMs);
    fs.utimesSync(file, t, t);
    return file;
  };
  const bgStarted = (id, file) => `Command running in background with ID: ${id}. Output is being written to: ${file}. You will be notified when it completes.`;
  const buildOut = bgOut('bgbuild1', 'vite v5.4.0 building for production...\nbundling src/routes\n', 15 * SEC);
  const devOut = bgOut('bgdev001', 'ready in 412 ms\nListening on http://localhost:5173\n', 8 * MIN);
  const testOut = bgOut('bgtest001', '> atlas-api@2.3.0 test\nRunning 45/120\n', 10 * SEC);
  writeClaude({
    cwd: apiCwd, branch: 'feat/integration-suite', title: 'Run the integration suite', end: now - 8 * SEC, span: 10 * MIN,
    events: [
      U('Start the build, the dev server and the full test run, then tell me what fails.'),
      T('g1', 'Bash', { command: 'npm run build', run_in_background: true, description: 'Production build' }),
      R('g1', bgStarted('bgbuild1', buildOut)),
      T('g2', 'Bash', { command: 'npm run dev', run_in_background: true, description: 'Dev server on :5173' }),
      R('g2', bgStarted('bgdev001', devOut)),
      T('g3', 'Bash', { command: 'npm test', run_in_background: true, description: 'Full test run' }),
      R('g3', bgStarted('bgtest001', testOut)),
      T('g4', 'Bash', { command: 'curl -s localhost:5173/health' }),
    ],
  }, { live: true });

  // 5. Stuck: marked busy by its registry file, nothing written for 4 minutes
  const hookCwd = makeWorktree(root, atlas, 'webhook-retries', 'feat/webhook-retries');
  const hook = writeClaude({
    cwd: hookCwd, branch: 'feat/webhook-retries', title: 'Retry failed webhooks', end: now - 4 * MIN, span: 7 * MIN,
    events: [
      U('Retry failed webhook deliveries with exponential backoff, up to 5 attempts.'),
      T('w1', 'Edit', { file_path: path.join(hookCwd, 'src', 'webhooks', 'deliver.js') }),
      R('w1', 'edited'),
      T('w2', 'Bash', { command: 'npm run test:integration' }),
    ],
  });
  fs.writeFileSync(path.join(claudeHome, 'sessions', `${process.pid}.json`), JSON.stringify({ pid: process.pid, sessionId: hook.id, cwd: hookCwd, startedAt: now - 11 * MIN, kind: 'interactive', entrypoint: 'cli', name: 'Retry failed webhooks', status: 'busy', updatedAt: now - 4 * MIN }));

  // 6. Failed: the last test failed, then the person stopped it
  const roundCwd = makeWorktree(root, shop, 'discount-rounding', 'fix/discount-rounding');
  writeClaude({
    cwd: roundCwd, branch: 'fix/discount-rounding', title: 'Fix discount rounding', end: now - 38 * MIN, span: 6 * MIN,
    events: [
      U('Percentage discounts are off by a cent on some totals. Fix the rounding.'),
      T('f1', 'Edit', { file_path: path.join(roundCwd, 'src', 'pricing', 'discount.js') }),
      R('f1', 'edited'),
      T('f2', 'Bash', { command: 'npm test' }),
      R('f2', 'not ok 17 - rounds half cents up\n# tests 24\n# pass 23\n# fail 1\n', true),
      INTERRUPT,
    ],
  });

  // 7. Idle: finished its turn a moment ago, waiting for the next prompt
  const readmeCwd = makeWorktree(root, shop, 'readme-refresh', 'docs/readme-refresh');
  writeClaude({
    cwd: readmeCwd, branch: 'docs/readme-refresh', title: 'Refresh the README', end: now - 90 * SEC, span: 3 * MIN,
    events: [
      U('Update the README quickstart for the new setup script.'),
      T('r1', 'Edit', { file_path: path.join(readmeCwd, 'README.md') }),
      R('r1', 'edited'),
      S('The quickstart now uses npm run setup. Anything else you want covered?'),
    ],
  }, { live: true });
  const lintCwd = makeWorktree(root, atlas, 'lint-cleanup', 'chore/lint-cleanup');
  writeClaude({
    cwd: lintCwd, branch: 'chore/lint-cleanup', title: 'Clean up lint warnings', end: now - 3 * MIN, span: 5 * MIN,
    events: [
      U('Fix the lint warnings in src/routes.'),
      T('l1', 'Bash', { command: 'npm run lint -- --fix' }),
      R('l1', 'Fixed 14 problems, 0 left'),
      S('All 14 warnings fixed. Lint is clean.'),
    ],
  }, { live: true });

  // 8. Finished: 34 in acme-shop (one short turn each), a few in atlas-api
  const shopTrees = ['checkout', 'search', 'catalog', 'emails', 'promos', 'perf'].map((n) => makeWorktree(root, shop, `old-${n}`, `done/${n}`));
  for (let i = 0; i < 34; i++) {
    const [verb, what, branch, summary] = AREAS[i % AREAS.length];
    const round = Math.floor(i / AREAS.length);
    const cwd = shopTrees[i % shopTrees.length];
    const id = uuid();
    writeClaude({
      id, cwd, branch: round ? `${branch}-${round + 1}` : branch, title: `${verb} ${what}`.slice(0, 60), end: now - (12 + i * 31) * MIN, span: 4 * MIN,
      events: [U(`${verb} ${what}.`), T('x1', 'Edit', { file_path: path.join(cwd, 'src', 'index.js') }), R('x1', 'edited'), S(summary)],
    });
  }
  const atlasTrees = ['pagination', 'auth-keys'].map((n) => makeWorktree(root, atlas, `old-${n}`, `done/${n}`));
  [['Add cursor pagination to /orders', 'Cursor pagination added; the old page param still works.'], ['Rotate API keys without downtime', 'Keys rotate with a 10 minute overlap.'], ['Add request IDs to error responses', 'Every error body now has a request_id.'], ['Cache the product lookup', 'Lookups are cached for 60 seconds.']].forEach(([task, say], i) => {
    const cwd = atlasTrees[i % 2];
    writeClaude({ cwd, branch: `done/${i}`, title: task, end: now - (50 + i * 77) * MIN, span: 5 * MIN, events: [U(task + '.'), T('y1', 'Bash', { command: 'npm test' }), R('y1', '# tests 40\n# pass 40\n# fail 0\n'), S(say)] });
  });

  // 9. A finished Codex run with a pull request link, and a javascript: link that must stay plain text
  const codexStart = now - 3 * 3600000;
  const cid = uuid();
  const cdate = new Date(codexStart);
  const cdir = path.join(codexHome, 'sessions', String(cdate.getFullYear()), String(cdate.getMonth() + 1).padStart(2, '0'), String(cdate.getDate()).padStart(2, '0'));
  fs.mkdirSync(cdir, { recursive: true });
  const cfile = path.join(cdir, `rollout-${cdate.toISOString().slice(0, 19).replace(/:/g, '-')}-${cid}.jsonl`);
  const pagCwd = makeWorktree(root, atlas, 'codex-pagination', 'feat/orders-pagination');
  fs.writeFileSync(cfile, jl(codexRollout({
    id: cid, cwd: pagCwd, branch: 'feat/orders-pagination', start: codexStart, end: codexStart + 14 * MIN,
    task: 'Paginate GET /orders and open a pull request.',
    plan: [{ step: 'Add the cursor parameter', status: 'completed' }, { step: 'Update the OpenAPI spec', status: 'completed' }, { step: 'Open the pull request', status: 'completed' }],
    rateLimits: {
      primary: { window_minutes: 300, used_percent: 81, resets_at: Math.floor((now + 60 * MIN) / SEC) },
      secondary: { window_minutes: 10080, used_percent: 17, resets_at: Math.floor((now + 3 * 24 * 60 * MIN) / SEC) },
    },
    finalMessage: 'Pagination is in and tests pass. Opened [atlas-api#42](https://github.com/example/atlas-api/pull/42) for review. Release notes: [draft](javascript:alert(document.domain)).',
  })));
  const ct = new Date(codexStart + 14 * MIN);
  fs.utimesSync(cfile, ct, ct);

  // Format a synthetic reset with the same local offset the transcript reader uses.
  const reset = new Date(now + 135 * MIN - new Date(now).getTimezoneOffset() * MIN);
  const hours = reset.getUTCHours();
  const clock = `${hours % 12 || 12}:${String(reset.getUTCMinutes()).padStart(2, '0')} ${hours >= 12 ? 'pm' : 'am'}`;
  writeClaude({
    cwd: atlas, branch: 'fix/cache-headers', title: 'Check cache headers', end: now - 15 * SEC, span: MIN,
    events: [U('Check the cache headers on the product endpoint.'), S(`You've hit your 5-hour limit · resets ${clock} · out of usage credits`)],
  });

  return { claudeHome, codexHome, liveFiles };
}

/** One harmless line: unknown record types are ignored, but the file's modified time moves. */
function heartbeat(file) {
  try {
    fs.appendFileSync(file, JSON.stringify({ type: 'demo-heartbeat', timestamp: iso(Date.now()) }) + '\n');
  } catch {
    /* the folder was removed while shutting down */
  }
}

// ---- command line --------------------------------------------------------------------------------

function createDemoStore(root, { claudeHome, codexHome }, port, options) {
  const { loadConfig } = require('../src/config');
  const { Store } = require('../src/store');
  const cfg = loadConfig({
    argv: ['--claude-home', claudeHome, '--codex-home', codexHome, '--port', String(port), '--history-hours', '24', '--stall-minutes', '3'],
    env: {}, readConfigFile: false,
  });
  cfg.claudeUsageFile = null;
  cfg.limitsOtherTools = ['Example IDE'];
  const detailPath = (file) => file ? path.relative(root, file) || '.' : file;
  return new Store(cfg, { ...options, detailPath });
}

async function main(argv) {
  const opt = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--port') opt.port = Number(argv[++i]);
    else if (argv[i] === '--out') opt.out = argv[++i];
    else if (argv[i] === '--help') opt.help = true;
  }
  if (opt.help) return console.log('Usage: node demo/run-demo.js [--port 4398] [--out <dir>]');
  const port = Number.isInteger(opt.port) && opt.port >= 0 ? opt.port : 4398;

  const { createServer } = require('../src/server');

  const madeTemp = !opt.out;
  const root = opt.out ? path.resolve(opt.out) : fs.mkdtempSync(path.join(os.tmpdir(), 'amd-demo-'));
  fs.mkdirSync(root, { recursive: true });
  const demo = buildDemo(root);
  const { liveFiles } = demo;
  const store = createDemoStore(root, demo, port);
  const { cfg } = store;
  const server = createServer(store, cfg);
  server.on('error', (e) => {
    console.error(e.code === 'EADDRINUSE' ? `Port ${port} is in use. Try --port <n>.` : e.message);
    if (madeTemp) fs.rmSync(root, { recursive: true, force: true });
    process.exit(1);
  });
  await new Promise((resolve) => server.listen(port, cfg.host, resolve));
  console.log(`Demo monitor on http://${cfg.host}:${server.address().port}`);
  console.log(`Made-up data in ${root}${madeTemp ? ' (removed when you stop)' : ''}. Ctrl+C to stop.`);

  // Sessions with no process to ask count as gone after 5 quiet minutes: keep the live ones fresh.
  const keeper = setInterval(() => liveFiles.forEach(heartbeat), 60000);
  store.prime().then(() => store.start()).catch((e) => console.error('initial scan failed:', e));

  let stopping = false;
  const bye = () => {
    if (stopping) return;
    stopping = true;
    clearInterval(keeper);
    store.stop();
    server.closeAll();
    const finish = () => {
      if (madeTemp) fs.rmSync(root, { recursive: true, force: true });
      process.exit(0);
    };
    server.close(finish);
    setTimeout(finish, 500).unref();
  };
  process.on('SIGINT', bye);
  process.on('SIGTERM', bye);
}

module.exports = { buildDemo, createDemoStore };

if (require.main === module) {
  main(process.argv.slice(2)).catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
