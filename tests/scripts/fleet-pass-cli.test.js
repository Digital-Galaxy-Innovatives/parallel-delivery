'use strict';
// Whole runs of fleet-pass.cjs with a fake gh, fake agent tools and a fake wait-and-merge. Nothing real is called.
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const h = require('./fleet-pass-helpers');
const { startHealthServer, fakeTool, makeProject } = require('./harness');

const { project, statusBody, marker, ghComment, ghIssue, ghPr, ciRun, cardComment, iso, HOUR, DAY } = h;
const MARKED = (n) => ghIssue(1, { title: 'Delivery status', comments: n });
const HEAD = 'b'.repeat(40);
const passed = { 34: [ghComment(20, `Review: pass at ${HEAD.slice(0, 7)}\n\nnone`)] };
const startAnswer = (o = {}) => ({ start: [{ issue: 12, brief: 'Build it.', tool: 'codex', model: 'model-b', effort: 'high', reason: 'alone', ...o }] });
const readyBoard = (o = {}) => ({ issues: [MARKED(1), ghIssue(12, { labels: [{ name: 'agent-ready' }], ...o })] });
const statusState = (body) => JSON.parse(/^<!-- fleet:status (.*) -->/.exec(body)[1]);
const statusComment = (state) => ghComment(11, marker('status', { deployedSha: null, deployTriedSha: null, ...state }));

function using(t, opts) {
  const p = project(opts);
  t.after(() => p.cleanup());
  return p;
}

describe('fleet-pass', { concurrency: 4 }, () => {
  test('fleet: off exits 0 and calls nothing', async (t) => {
    const p = using(t, { fleet: 'off' });
    const r = await p.run();
    assert.equal(r.code, 0, r.all);
    assert.match(r.stdout, /fleet is off/);
    assert.equal(p.gh(), '');
  });

  test('no delivery.yml, or gh not answering, exits 1; --help exits 0', async (t) => {
    const p = using(t, {});
    assert.match((await p.run(['--help'])).stdout, /Usage: node fleet-pass\.cjs/);
    fs.writeFileSync(path.join(p.outside, 'gh-rules.json'), '[]');
    const down = await p.run();
    assert.equal(down.code, 1, down.all);
    fs.rmSync(path.join(p.root, 'delivery.yml'));
    const none = await p.run();
    assert.equal(none.code, 1, none.all);
    assert.match(none.all, /delivery\.yml/);
  });

  test('a quiet board does nothing', async (t) => {
    const p = using(t, { board: {} });
    p.setBoard({ comments: { 1: [cardComment(), statusComment({ deployedSha: p.sha, deployTriedSha: p.sha })] } });
    const first = await p.run();
    assert.equal(first.code, 0, first.all);
    const body = statusBody(p.gh());
    assert.ok(body, p.gh());
    p.setBoard({ comments: { 1: [cardComment(), ghComment(11, body)] } });
    const second = await p.run();
    assert.equal(second.code, 0, second.all);
    assert.deepEqual(p.writes(), []);
    assert.equal(p.read('claude-log') + p.read('merge-log') + p.read('deploy-log'), '');
  });

  test('a reader cannot pass a review: the pass leaves the pull request unmerged', async (t) => {
    const by = (login) => ({ 34: [ghComment(20, `Review: pass at ${HEAD.slice(0, 7)}\n\nnone`, { user: { login, type: 'User' }, author_association: 'MEMBER' })] });
    const board = (login) => ({ comments: by(login), prs: [ghPr(34, HEAD)], permissions: { reader: 'read', writer: 'write' } });
    const p = using(t, { board: board('reader') });
    const refused = await p.run();
    assert.equal(refused.code, 0, refused.all);
    assert.equal(p.read('merge-log'), '');
    p.setBoard(board('writer'));
    const taken = await p.run();
    assert.equal(taken.code, 0, taken.all);
    assert.match(p.read('merge-log'), /^34 /);
  });

  test('a permission GitHub does not tell ends the pass with a message, before anything is written', async (t) => {
    const p = using(t, { board: { permissions: { owner: null } } });
    const r = await p.run();
    assert.equal(r.code, 1, r.all);
    assert.match(r.all, /Could not read the board: could not read whether owner can push to this repository/);
    assert.deepEqual(p.writes(), []);
    assert.equal(p.read('merge-log') + p.read('claude-log'), '');
  });

  test('a board with no status issue gets one', async (t) => {
    const p = using(t, { board: { issues: [] } });
    const r = await p.run();
    assert.equal(r.code, 0, r.all);
    assert.match(p.gh(), /api -X POST repos\/\{owner\}\/\{repo\}\/issues --input - title=Delivery status/);
  });

  test('--dry-run writes nothing', async (t) => {
    const p = using(t, { answer: startAnswer(), board: { ...readyBoard(), comments: passed, prs: [ghPr(34, HEAD), ghPr(35, 'c'.repeat(40))] } });
    const lock = path.join(p.root, '.git', 'parallel-delivery-check.lock');
    fs.writeFileSync(lock, '7 999999999 1\n');
    const r = await p.run(['--dry-run']);
    assert.equal(r.code, 0, r.all);
    for (const line of [/would: remove the stale check lock/, /would: deploy/, /would: merge #34/, /would: review #35/, /would: start build for #12/]) {
      assert.match(r.stdout, line);
    }
    assert.deepEqual(p.writes(), []);
    assert.equal(p.read('merge-log') + p.read('deploy-log'), '');
    assert.ok(fs.existsSync(lock));
  });

  test('a whole pass claims, briefs, builds, reviews, merges, deploys and records it', async (t) => {
    const health = await startHealthServer(200);
    t.after(health.stop);
    const p = using(t, { answer: startAnswer({ brief: 'Build the list.' }), settingsExtra: [`health_url: ${health.url}`] });
    // The first health_url line wins, and makeProject writes an empty one.
    const yml = path.join(p.root, 'delivery.yml');
    fs.writeFileSync(yml, fs.readFileSync(yml, 'utf8').replace('health_url:\n', ''));
    p.setBoard({ ...readyBoard(), comments: passed, prs: [ghPr(34, HEAD), ghPr(35, 'c'.repeat(40))] });
    const r = await p.run();
    assert.equal(r.code, 0, r.all);
    const log = p.gh();
    // Labelled first: a pass that dies in between must not leave a story that looks like a person's.
    assert.ok(log.indexOf('issues/12/labels -f') < log.indexOf('issues/12/assignees -f'), log);
    assert.match(log,/api -X POST repos\/\{owner\}\/\{repo\}\/issues\/12\/assignees -f assignees\[\]=fleet-bot/);
    assert.match(log, /issues\/12\/labels -f labels\[\]=fleet -f labels\[\]=in-progress/);
    assert.match(log, /issues\/12\/comments --input - body=<!-- fleet:brief \{"issue":12,"attempt":1,"kind":"build"/);
    assert.match(log, /workflow run fleet-build\.yml -f issue=12 -f attempt=1 -f kind=build -f tool=codex -f model=model-b -f effort=high -f runner=\["fleet","server-one","agent-codex"\] -f brief=900 -f branch=feature\/fleet-12-story-12-a1 -f from=dev/);
    assert.match(log, new RegExp(`workflow run fleet-review\\.yml -f pr=35 -f issue= -f tool=claude -f model=model-a -f effort=medium -f runner=\\["fleet","server-one","agent-claude"\\] -f head=${'c'.repeat(40)} -f round=1`));
    assert.equal(p.read('merge-log').trim().replace(/\s+/g, ' '), '34 --no-wait --no-check');
    assert.equal(p.read('deploy-log'), 'deployed\n');
    const state = statusState(statusBody(log));
    assert.equal(state.deployedSha, p.sha);
    assert.ok(state.lastDeployAt > 0 && state.lastMergeAt > 0);
    assert.equal(state.waits.reviews['35'].tool, 'claude');
    assert.match(r.stdout, /^merge #34: merged$/m);
    assert.match(r.stdout, /^deploy [0-9a-f]{7}: passed$/m);
    assert.doesNotMatch(r.stdout, /Story 12|Do the thing|Build the list/);
  });

  test('it runs from a project whose package.json says "type": "module"', async (t) => {
    const p = using(t, { board: {} });
    fs.writeFileSync(path.join(p.root, 'package.json'), '{ "type": "module" }\n');
    const r = await p.run();
    assert.equal(r.code, 0, r.all);
  });

  test('claim_race_backs_off', async (t) => {
    const board = readyBoard();
    board.reread = { 12: ghIssue(12, { assignees: [{ login: 'fleet-bot' }, { login: 'someone' }] }) };
    const p = using(t, { answer: startAnswer(), board });
    const r = await p.run();
    assert.equal(r.code, 0, r.all);
    assert.match(p.gh(), /api -X DELETE repos\/\{owner\}\/\{repo\}\/issues\/12\/assignees -f assignees\[\]=fleet-bot/);
    assert.match(p.gh(), /DELETE repos\/\{owner\}\/\{repo\}\/issues\/12\/labels\/fleet/);
    assert.doesNotMatch(p.gh(), /workflow run|fleet:brief/);
    assert.match(r.stdout, /#12: someone else claimed it/);
  });

  test('issue_text_never_reaches_a_shell', async (t) => {
    const nasty = 'x"; touch pwned-a; $(touch pwned-b) `touch pwned-c` & echo > pwned-d | type nul > pwned-e %PATH%';
    const p = using(t, { answer: startAnswer({ brief: `Build it. ${nasty}` }), board: readyBoard({ title: nasty, body: nasty }) });
    const r = await p.run();
    assert.equal(r.code, 0, r.all);
    assert.deepEqual(fs.readdirSync(p.root).filter((f) => f.startsWith('pwned')), []);
    const args = JSON.parse(p.read('claude-log').split('\n')[0]);
    assert.deepEqual(args.slice(0, 4), ['-p', '--restricted', '--model', 'model-a']);
    assert.equal(args.length, 5);
    assert.ok(args[4].includes(JSON.stringify(nasty)), 'the text reaches the agent whole, as quoted data');
    assert.match(p.gh(), /-f branch=feature\/fleet-12-x-touch-pwned-a-[a-z0-9-]+-a1 -f from=dev\n/);
    assert.ok(p.gh().includes(`Build it. ${nasty}`));
    assert.doesNotMatch(r.stdout, /pwned-[a-e];/);
  });

  test('the coordinator is asked with the built-in read-only command of its tool, and another tool is refused', async (t) => {
    const p = using(t, { board: readyBoard(), answer: startAnswer() });
    const yml = path.join(p.root, 'delivery.yml');
    const use = (agent) => fs.writeFileSync(yml, fs.readFileSync(yml, 'utf8').replace(/coordinator_agent: .*/, `coordinator_agent: ${agent}`));
    use('codex:model-b');
    await p.run(['--dry-run']);
    assert.deepEqual(JSON.parse(p.read('codex-log').split('\n')[0]).slice(0, 5), ['exec', '--sandbox', 'read-only', '-m', 'model-b']);
    use('agy:model-c');
    await p.run(['--dry-run']);
    assert.deepEqual(JSON.parse(p.read('agy-log').split('\n')[0]).slice(0, 5), ['--mode', 'plan', '--model', 'model-c', '-p']);
    use('aider:model-d');
    const r = await p.run(['--dry-run']);
    assert.equal(r.code, 0, r.all);
    assert.match(r.stdout, /coordinator_agent aider is not supported: use claude, codex or agy/);
    assert.doesNotMatch(r.stdout, /start build/);
  });

  test('coordinator_down_still_merges_and_reviews', async (t) => {
    const p = using(t, { board: { ...readyBoard(), comments: passed, prs: [ghPr(34, HEAD), ghPr(35, 'c'.repeat(40))] } });
    const r = await p.run([], { GH_TOKEN: 'ghp_not_a_real_token', FLEET_HUB_TOKEN: 'not-a-real-hub-token' });
    assert.equal(r.code, 0, r.all);
    assert.match(p.read('merge-log'), /^34 /);
    assert.match(p.gh(), /workflow run fleet-review\.yml -f pr=35/);
    assert.doesNotMatch(p.gh(), /fleet-build/);
    assert.match(statusBody(p.gh()), /The coordinator gave no usable answer: new stories wait\./);
    // The agent is given no token.
    const names = JSON.parse(p.read('claude-env'));
    assert.deepEqual(names.filter((n) => n === 'GH_TOKEN' || n === 'FLEET_HUB_TOKEN'), []);
  });

  test('an answer outside the shape is refused and recorded in the status comment', async (t) => {
    const p = using(t, { board: readyBoard(), answer: startAnswer({ tool: 'other' }) });
    const r = await p.run();
    assert.equal(r.code, 0, r.all);
    assert.doesNotMatch(p.gh(), /workflow run/);
    assert.match(statusBody(p.gh()), /### Refused this pass\n- start entry 1:/);
  });

  test('a lost job is noted and a stale attempt is closed', async (t) => {
    const brief = (id, o) => ghComment(id, marker('brief', { issue: 12, attempt: 1, kind: 'build', branch: 'feature/x-12-a1', from: 'dev',
      tool: 'codex', model: 'model-b', effort: 'high', runner: ['fleet', 'server-one', 'agent-codex'], counts: true, ...o }, 'Build it.'), { created_at: iso(DAY) });
    const p = using(t, { answer: { retries: [{ issue: 12, again: true, note: 'again' }] } });
    p.git('push', '-q', 'origin', 'dev:feature/x-12-a1', 'dev:feature/x-12-a2');
    p.setBoard({
      issues: [MARKED(1), ghIssue(12, { labels: [{ name: 'fleet' }], assignees: [{ login: 'fleet-bot' }], comments: 2 })],
      comments: { 12: [brief(100), brief(101, { attempt: 2, branch: 'feature/x-12-a2' })] },
      prs: [ghPr(34, HEAD, { headRefName: 'feature/x-12-a1' })],
      jobRuns: [{ id: 5, path: '.github/workflows/fleet-build.yml', display_title: 'fleet-build issue=12 brief=101', status: 'completed', conclusion: 'failure', created_at: iso(HOUR) }],
    });
    const r = await p.run();
    assert.equal(r.code, 0, r.all);
    assert.match(p.gh(), /pr close 34/);
    assert.match(p.gh(), /api -X DELETE repos\/\{owner\}\/\{repo\}\/git\/refs\/heads\/feature\/x-12-a1/);
    // Two counted attempts have been used.
    assert.match(p.gh(), /issues\/12\/labels -f labels\[\]=needs-attention/);
    assert.match(p.gh(), /comments --input - body=Needs attention: The job failed/);
    assert.doesNotMatch(p.gh(), /workflow run/);
  });

  test('two story branches that change one file are told', async (t) => {
    const p = using(t, {});
    for (const [branch, file] of [['feature/aa-12-x', 'shared.js'], ['feature/bb-14-y', 'shared.js']]) {
      p.git('checkout', '-q', '-b', branch, 'dev');
      fs.writeFileSync(path.join(p.root, file), `${branch}\n`);
      p.git('add', file);
      p.git('commit', '-q', '-m', branch);
      p.git('push', '-q', 'origin', branch);
      p.git('checkout', '-q', 'dev');
    }
    const taken = (n) => ghIssue(n, { assignees: [{ login: 'p' }] });
    p.setBoard({ issues: [MARKED(1), taken(12), taken(14)] });
    const r = await p.run();
    assert.equal(r.code, 0, r.all);
    assert.match(p.gh(), /issues\/12\/comments --input - body=Overlap with #14: both change `shared\.js`/);
    assert.match(p.gh(), /issues\/14\/comments --input - body=Overlap with #12: both change `shared\.js`/);
    assert.match(p.gh(), /issues\/14\/labels -f labels\[\]=overlap/);
  });

  test('live_lock_is_left_alone, and a dead one is removed and recorded', async (t) => {
    const p = using(t, { board: {} });
    const lock = path.join(p.root, '.git', 'parallel-delivery-check.lock');
    fs.writeFileSync(lock, `7 ${process.pid} 1\n`);
    assert.equal((await p.run()).code, 0);
    assert.ok(fs.existsSync(lock));
    fs.writeFileSync(lock, '7 999999999 1\n');
    p.setBoard({});
    const r = await p.run();
    assert.equal(r.code, 0, r.all);
    assert.ok(!fs.existsSync(lock));
    assert.match(statusBody(p.gh()), /A stale check lock \(#7, process 999999999\) was removed/);
  });

  test('a checkout on the working branch is brought up to the commit before it is deployed', async (t) => {
    const p = using(t, { board: {} });
    p.advanceRemote('later.txt');
    const head = p.git('ls-remote', 'origin', 'refs/heads/dev').slice(0, 40);
    p.setBoard({ headRuns: [ciRun(head)] });
    const r = await p.run();
    assert.equal(r.code, 0, r.all);
    assert.equal(p.git('rev-parse', 'HEAD').trim(), head);
    assert.equal(statusState(statusBody(p.gh())).deployedSha, head);
  });

  test('merge_working_branch_by: people is listed in the status comment and nothing is merged', async (t) => {
    const p = using(t, { board: { comments: passed, prs: [ghPr(34, HEAD)] } });
    const yml = path.join(p.root, 'delivery.yml');
    fs.writeFileSync(yml, fs.readFileSync(yml, 'utf8').replace('merge_working_branch_by: coordinator', 'merge_working_branch_by: people'));
    const r = await p.run();
    assert.equal(r.code, 0, r.all);
    assert.equal(p.read('merge-log'), '');
    assert.equal(p.read('deploy-log'), 'deployed\n');
    assert.match(statusBody(p.gh()), /### Waits for the owner\n- #34: reviewed and green, ready to merge/);
  });

  test('text an agent wrote notifies nobody, and the job still reads it', async (t) => {
    const old = ghComment(100, marker('brief', { issue: 13, attempt: 1, kind: 'build', branch: 'feature/x-13-a1', from: 'dev', tool: 'codex',
      model: 'model-b', effort: 'high', runner: ['fleet', 'server-one', 'agent-codex'], counts: true }, 'Build thirteen.'), { created_at: iso(DAY) });
    const answer = { ...startAnswer({ brief: 'Ask @octocat, then @org/team.' }), retries: [{ issue: 13, again: true, note: 'Tell @hubot.' }] };
    const p = using(t, { answer, board: { issues: [MARKED(1), ghIssue(12, { labels: [{ name: 'agent-ready' }] }),
      ghIssue(13, { labels: [{ name: 'fleet' }], assignees: [{ login: 'fleet-bot' }], comments: 1 })], comments: { 13: [old] } } });
    const r = await p.run();
    assert.equal(r.code, 0, r.all);
    for (const said of ['Ask @\u200boctocat, then @\u200borg/team.', 'Tell @\u200bhubot.']) assert.ok(p.gh().includes(said), said);
    assert.doesNotMatch(p.gh(), /@(octocat|org|hubot)/);
  });

  test('a checkout that is not at the commit deploys nothing and says why', async (t) => {
    const p = using(t, { board: {} });
    p.advanceRemote('later.txt');
    const head = p.git('ls-remote', 'origin', 'refs/heads/dev').slice(0, 40);
    p.git('checkout', '-q', '--detach', 'HEAD');
    p.setBoard({ headRuns: [ciRun(head)] });
    const r = await p.run();
    assert.equal(r.code, 0, r.all);
    assert.equal(p.read('deploy-log'), '');
    const body = statusBody(p.gh());
    assert.match(body, /### Refused this pass\n- deploy of [0-9a-f]{7}: the checkout is detached at [0-9a-f]{7}, not at [0-9a-f]{7}\./);
    assert.equal(statusState(body).deployTriedSha ?? null, null);
  });

  test('one pass at a time in a checkout: a living other is left to it, a dead one is cleared away', async (t) => {
    const p = using(t, { board: {} });
    const git = path.join(p.root, '.git');
    const locks = () => fs.readdirSync(git).filter((f) => f.startsWith('parallel-delivery-fleet-pass.lock')).sort();
    const theirs = 'parallel-delivery-fleet-pass.lock.' + process.pid;
    // What the pass's own files are while it runs: deploy_command lists them.
    fs.writeFileSync(path.join(p.root, 'deploy.js'), 'const fs = require("fs"); fs.writeFileSync(' + JSON.stringify(path.join(p.outside, 'held'))
      + ', fs.readdirSync(".git").filter((f) => f.startsWith("parallel-delivery-fleet-pass.lock")).join());\n');
    fs.writeFileSync(path.join(git, theirs), 'theirs');
    const held = await p.run();
    assert.equal(held.code, 0, held.all);
    assert.match(held.stdout, new RegExp('another fleet pass \\(process ' + process.pid + '\\) is running'));
    assert.equal(p.gh(), '');
    assert.deepEqual(locks(), [theirs]);
    assert.equal(fs.readFileSync(path.join(git, theirs), 'utf8'), 'theirs');
    // --dry-run takes none, so it is not held up either.
    assert.equal((await p.run(['--dry-run'])).code, 0);
    assert.notEqual(p.gh(), '');
    assert.deepEqual(locks(), [theirs]);
    fs.renameSync(path.join(git, theirs), path.join(git, 'parallel-delivery-fleet-pass.lock.999999999'));
    const r = await p.run();
    assert.equal(r.code, 0, r.all);
    assert.match(p.read('held'), /^parallel-delivery-fleet-pass\.lock\.\d+$/);
    assert.deepEqual(locks(), []);
    // The own file goes after a pass that could not work, too.
    fs.writeFileSync(path.join(p.outside, 'gh-rules.json'), '[]');
    assert.equal((await p.run()).code, 1);
    assert.deepEqual(locks(), []);
  });

  test('two takers that both wrote their file before either looked do not both get the lock', async (t) => {
    const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'lock-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    // Each waits for the other just before it looks, and again just after, then stays until both have answered.
    const taker = `const fs = require('fs'); const path = require('path');
      const [board, dir] = process.argv.slice(1);
      const look = fs.readdirSync;
      const both = (mark) => {
        fs.writeFileSync(path.join(dir, mark + '-' + process.pid), '');
        for (let i = 0; look(dir).filter((f) => f.startsWith(mark + '-')).length < 2; i++) {
          if (i > 1500) process.exit(3);
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
        }
      };
      fs.readdirSync = (...a) => { both('before'); const seen = look(...a); both('after'); return seen; };
      const holder = require(board).takeLock(path.join(dir, 'pass.lock'));
      process.stdout.write(holder === null ? 'got' : 'held');
      both('answered');`;
    const one = () => new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['-e', taker, path.join(h.scripts, 'fleet', 'board.cjs'), dir], { stdio: ['ignore', 'pipe', 'inherit'] });
      let out = '';
      child.stdout.on('data', (d) => { out += d; });
      child.once('error', reject);
      child.once('close', (code) => (code === 0 ? resolve(out) : reject(new Error('taker ended with ' + code))));
    });
    const answers = await Promise.all([one(), one()]);
    assert.ok(answers.filter((a) => a === 'got').length < 2, answers.join());
  });

  const theirs = (id) => ghComment(id, marker('brief', { issue: 12, attempt: 1, kind: 'build', branch: 'feature/fleet-12-story-12-a1', from: 'dev',
    tool: 'codex', model: 'model-b', effort: 'high', runner: ['fleet', 'server-one', 'agent-codex'], counts: true }, 'Theirs.'));

  test('a job another pass briefed first is not started a second time', async (t) => {
    // The story had no comment when the board was read: the brief appears while this pass is deciding.
    const p = using(t, { answer: startAnswer(), board: { ...readyBoard(), comments: { 12: [theirs(800)] } } });
    const r = await p.run();
    assert.equal(r.code, 0, r.all);
    assert.doesNotMatch(p.gh(), /workflow run/);
    assert.match(p.gh(), /api -X PATCH repos\/\{owner\}\/\{repo\}\/issues\/comments\/900 --input - body=Not used: another pass/);
    assert.match(r.stdout, /#12: another pass briefed this job first, nothing started/);
    p.setBoard({ ...readyBoard(), comments: { 12: [theirs(950)] } });
    await p.run();
    assert.match(p.gh(), /workflow run fleet-build\.yml -f issue=12 /);
  });

  test('a second round of fixes is not mistaken for the brief of another pass', async (t) => {
    const brief = (id, o) => ghComment(id, marker('brief', { issue: 12, attempt: 1, kind: 'build', branch: 'feature/x-12-a1', from: 'dev',
      tool: 'codex', model: 'model-b', effort: 'high', runner: ['fleet', 'server-one', 'agent-codex'], counts: true, ...o }, 'Build it.'));
    const ended = (id, of) => ghComment(id, marker('result', { brief: of, outcome: 'done' }));
    const list = [brief(100), ended(101, 100), brief(102, { kind: 'fix', counts: false }), ended(103, 102)];
    const p = using(t, { answer: { fixes: [{ issue: 12, brief: 'Again.', tool: 'codex', model: 'model-b', effort: 'high' }] }, board: {
      issues: [MARKED(1), ghIssue(12, { labels: [{ name: 'fleet' }], assignees: [{ login: 'fleet-bot' }], comments: 4 })],
      comments: { 12: list, 34: [ghComment(20, 'Review: findings at ' + HEAD.slice(0, 7) + '\n\nOne thing.')] },
      prs: [ghPr(34, HEAD, { headRefName: 'feature/x-12-a1' })] } });
    const r = await p.run();
    assert.equal(r.code, 0, r.all);
    assert.match(p.gh(), /workflow run fleet-build\.yml -f issue=12 -f attempt=1 -f kind=fix /);
  });

  test('a running job past the first hundred runs is still found', async (t) => {
    const brief = (id, attempt) => ghComment(id, marker('brief', { issue: 12, attempt, kind: 'build', branch: 'feature/x-12-a' + attempt,
      from: 'dev', tool: 'codex', model: 'model-b', effort: 'high', runner: ['fleet', 'server-one', 'agent-codex'], counts: true }, 'Build it.'));
    const others = Array.from({ length: 100 }, (_, i) => ({ id: 1000 + i, path: '.github/workflows/other.yml', display_title: 'other',
      status: 'completed', conclusion: 'success', created_at: iso(60000) }));
    const p = using(t, { board: {
      issues: [MARKED(1), ghIssue(12, { labels: [{ name: 'fleet' }], assignees: [{ login: 'fleet-bot' }], comments: 2 })],
      comments: { 12: [brief(100, 1), brief(101, 2)] }, jobRuns: others,
      laterRuns: [{ id: 5, path: '.github/workflows/fleet-build.yml', display_title: 'fleet-build issue=12 brief=101', status: 'in_progress',
        conclusion: null, created_at: iso(HOUR) }] } });
    const r = await p.run();
    assert.equal(r.code, 0, r.all);
    assert.match(p.gh(), /actions\/runs\?per_page=100&page=2$/m);
    assert.doesNotMatch(p.gh(), /page=3|needs-attention/);
  });

  const overdue = (id, workflow, title) => ({ id, path: '.github/workflows/' + workflow + '.yml', display_title: title, created_at: iso(10 * HOUR) });
  const cancels = (log, id) => log.split('\n').filter((l) => l === 'run cancel ' + id).length;

  test('a review still going far past what is read by time is cancelled, and a run listed twice counts once', async (t) => {
    const review = (id) => overdue(id, 'fleet-review', 'fleet-review pr=34 head=' + HEAD + ' round=1');
    // 50 is found only by its status; 51 by its status and by time.
    const p = using(t, { board: { prs: [ghPr(34, HEAD)], comments: passed, in_progress: [review(50), review(51)],
      jobRuns: [{ ...review(51), status: 'in_progress' }] } });
    const r = await p.run();
    assert.equal(r.code, 0, r.all);
    assert.deepEqual([cancels(p.gh(), 50), cancels(p.gh(), 51)], [1, 1], p.gh());
  });

  test('a review held before it runs, in waiting, pending or requested, is cancelled when overdue', async (t) => {
    const review = (id) => overdue(id, 'fleet-review', 'fleet-review pr=34 head=' + HEAD + ' round=1');
    const p = using(t, { board: { prs: [ghPr(34, HEAD)], comments: passed, waiting: [review(52)], pending: [review(53)], requested: [review(54)] } });
    const r = await p.run();
    assert.equal(r.code, 0, r.all);
    assert.deepEqual([52, 53, 54].map((id) => cancels(p.gh(), id)), [1, 1, 1], p.gh());
  });

  test('a run listed as in_progress by status and as completed by time is not cancelled', async (t) => {
    const review = overdue(55, 'fleet-review', 'fleet-review pr=34 head=' + HEAD + ' round=1');
    const p = using(t, { board: { prs: [ghPr(34, HEAD)], comments: passed, in_progress: [review],
      jobRuns: [{ ...review, status: 'completed', conclusion: 'success' }] } });
    const r = await p.run();
    assert.equal(r.code, 0, r.all);
    assert.equal(cancels(p.gh(), 55), 0, p.gh());
  });

  test('a build of a finished pull request still going far past what is read by time is cancelled as timed out', async (t) => {
    const brief = ghComment(101, marker('brief', { issue: 12, attempt: 1, kind: 'build', branch: 'feature/x-12-a1', from: 'dev', tool: 'codex',
      model: 'model-b', effort: 'high', runner: ['fleet', 'server-one', 'agent-codex'], counts: true }, 'Build it.'), { created_at: iso(10 * HOUR) });
    const p = using(t, { board: {
      issues: [MARKED(1), ghIssue(12, { labels: [{ name: 'fleet' }], assignees: [{ login: 'fleet-bot' }], comments: 1 })],
      comments: { 12: [brief], ...passed }, prs: [ghPr(34, HEAD, { headRefName: 'feature/x-12-a1' })],
      queued: [overdue(60, 'fleet-build', 'fleet-build issue=12 brief=101'), { ...overdue(61, 'ci', 'a push'), event: 'push' }] } });
    const r = await p.run();
    assert.equal(r.code, 0, r.all);
    assert.equal(cancels(p.gh(), 60), 1, p.gh());
    assert.doesNotMatch(p.gh(), /run cancel 61|workflow run|needs-attention/);
  });

  test('the coordinator gets no GitHub token, however its variable is written', async (t) => {
    const p = using(t, { board: readyBoard(), answer: startAnswer() });
    const r = await p.run(['--dry-run'], { gh_token: 'a', Github_Token: 'b', gh_Enterprise_token: 'c' });
    assert.equal(r.code, 0, r.all);
    assert.deepEqual(JSON.parse(p.read('claude-env')).filter((n) => /^(gh|github)(_enterprise)?_token$/i.test(n)), []);
  });

  test('a failed deploy is tried once per commit and put in the status comment', async (t) => {
    const p = using(t, { board: {} });
    fs.writeFileSync(path.join(p.root, 'deploy.js'), 'process.exit(1);\n');
    const r = await p.run();
    assert.equal(r.code, 0, r.all);
    assert.match(r.stdout, /^deploy [0-9a-f]{7}: failed$/m);
    const body = statusBody(p.gh());
    assert.match(body, /The deploy of [0-9a-f]{7} failed/);
    assert.equal(statusState(body).deployedSha ?? null, null);
    p.setBoard({ comments: { 1: [cardComment(), ghComment(11, body)] } });
    assert.doesNotMatch((await p.run()).stdout, /^deploy /m);
  });

  test('a refused merge and a workflow that will not start are reported and the pass goes on', async (t) => {
    const p = using(t, { board: { comments: passed, prs: [ghPr(34, HEAD), ghPr(35, 'c'.repeat(40))], workflowFails: true } });
    p.write('merge-exit', '1');
    const r = await p.run();
    assert.equal(r.code, 0, r.all);
    assert.match(r.stdout, /^merge #34: refused \(exit 1\)$/m);
    assert.match(statusBody(p.gh()), /### Refused this pass\n(?:- .*\n)*- merge #34: refused/);
  });

  test('hub_token_never_printed', async (t) => {
    const token = 'not-a-real-hub-token-1234';
    const p = using(t, { board: {} });
    const hub = await h.startHub(p.outside, 500);
    t.after(hub.stop);
    const yml = path.join(p.root, 'delivery.yml');
    const original = fs.readFileSync(yml, 'utf8');
    const use = (url) => fs.writeFileSync(yml, `${original}team_hub: ${url}\n`);
    use(`${hub.url}/`);
    const r = await p.run([], { FLEET_HUB_TOKEN: token });
    assert.equal(r.code, 0, r.all);
    assert.match(r.stdout, /^progress: the hub answered 500$/m);
    assert.ok(!r.all.includes(token) && !p.gh().includes(token));
    const sent = JSON.parse(p.read('hub-log').split('\n')[0]);
    assert.deepEqual([sent.method, sent.url, sent.auth], ['POST', '/api/progress', `Bearer ${token}`]);
    const body = JSON.parse(sent.body);
    assert.deepEqual(Object.keys(body), ['ready', 'inProgress', 'inReview', 'overlapping', 'needsDecision', 'needsAttention', 'done',
      'workingBranchGreen', 'lastMergeAt', 'lastDeployAt']);
    assert.equal(body.workingBranchGreen, true);
    assert.equal(body.ready, 0);
    // A token no header can hold, and a plain http address that is not this machine.
    const bad = await p.run([], { FLEET_HUB_TOKEN: `${token}\nsecond-line` });
    assert.ok(!bad.all.includes(token) && !bad.all.includes('second-line'), bad.all);
    use('http://hub.example.invalid');
    const plain = await p.run([], { FLEET_HUB_TOKEN: token });
    assert.match(plain.stdout, /^progress: not sent, team_hub must be an https address$/m);
    assert.ok(!plain.all.includes(token));
  });
});

test('deploy_command is given the commit only when the checkout stands at it', (t) => {
  const p = makeProject();
  t.after(() => p.cleanup());
  const gh = h.load('github').connect(p.root);
  const old = p.git('rev-parse', 'HEAD').trim();
  p.advanceRemote('later.txt');
  p.git('fetch', '-q');
  const head = p.git('rev-parse', 'origin/dev').trim();
  const at = () => p.git('rev-parse', 'HEAD').trim();
  p.git('checkout', '-q', '--detach', old);
  assert.match(gh.catchUp('dev', head), /^the checkout is detached at /);
  p.git('checkout', '-q', '-b', 'other', old);
  assert.match(gh.catchUp('dev', head), /^the checkout is on other at /);
  assert.equal(at(), old);
  p.git('checkout', '-q', '--detach', head);
  assert.equal(gh.catchUp('dev', head), null);
  // On the working branch and behind: brought up to it.
  p.git('checkout', '-q', 'dev');
  assert.equal(at(), old);
  assert.equal(gh.catchUp('dev', head), null);
  assert.equal(at(), head);
  p.git('commit', '-q', '--allow-empty', '-m', 'its own');
  assert.match(gh.catchUp('dev', head), /^the checkout is on dev at /);
});

// From here on, one at a time: these change this process's PATH, which the tests above read.
function onPath(t, bin) {
  const keep = process.env.PATH;
  process.env.PATH = h.minimalPath(bin);
  t.after(() => { process.env.PATH = keep; });
}

test('bodies go to gh on standard input, however long', (t) => {
  const p = using(t, {});
  onPath(t, p.bin);
  const gh = h.load('github').connect(p.root);
  const long = 'x'.repeat(60000);
  assert.equal(gh.comment(12, long), 900);
  gh.editComment(900, long);
  assert.equal(gh.createIssue('A title', long), 1);
  const calls = p.gh().split('\n').filter(Boolean);
  assert.equal(calls.length, 3);
  for (const call of calls) assert.ok(call.includes(' --input - ') && call.endsWith('body=' + long) && !call.includes(' -f '), call.slice(0, 120));
});

test('removing a label forgives only "not found"', (t) => {
  const bin = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'gh-'));
  t.after(() => fs.rmSync(bin, { recursive: true, force: true }));
  fakeTool(bin, 'gh', 'const gone = process.argv.join(" ").includes("/labels/gone");\n'
    + 'process.stderr.write(gone ? "gh: a warning first\\ngh: Label does not exist (HTTP 404)" : "gh: Resource not accessible by integration (HTTP 403)"); process.exit(1);\n');
  onPath(t, bin);
  const gh = h.load('github').connect(bin);
  gh.removeLabel(1, 'gone');
  assert.throws(() => gh.removeLabel(1, 'kept'), /HTTP 403/);
});

// By itself: it changes this process's PATH, which the tests above read.
test('a coordinator that does not answer in time is stopped', async (t) => {
  const p = using(t, {});
  p.write('hang', '');
  const keep = process.env.PATH;
  process.env.PATH = h.minimalPath(p.bin);
  t.after(() => { process.env.PATH = keep; });
  const started = Date.now();
  const answer = await h.load('coordinator').ask({ tool: 'claude', model: 'model-a' }, 'a prompt', { cwd: p.root, timeoutMs: 3000 });
  assert.match(answer.error, /did not answer within/);
  assert.ok(Date.now() - started < 30000);
});
