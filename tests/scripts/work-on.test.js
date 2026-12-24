'use strict';
const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { fakeTool, git } = require('./harness');

const scriptsDir = path.resolve(__dirname, '../../skill/parallel-delivery/scripts');
const workOnPath = path.join(scriptsDir, 'work-on.cjs');
const fleetSlotPath = path.join(scriptsDir, 'fleet-slot.cjs');

let templateDir = null;

function createTemplate() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'workon-tpl-'));
  const remote = path.join(dir, 'remote.git');
  const root = path.join(dir, 'project');
  fs.mkdirSync(root);
  git(dir, 'init', '-q', '--bare', '-b', 'dev', remote);
  git(root, 'init', '-q', '-b', 'dev');
  fs.writeFileSync(path.join(root, 'delivery.yml'), [
    'project: Test',
    'working_branch: dev',
    'release_branch: main',
    'release_branch_by: product owner',
    'merge_working_branch_by: coordinator',
    'check_command: node -e "process.exit(0)"',
    'branch_pattern: feature/<initials>-<issue>-<slug>',
    '',
  ].join('\n'));
  fs.writeFileSync(path.join(root, 'README.md'), '# Test\n');
  git(root, 'add', '.');
  git(root, 'commit', '-q', '-m', 'start');
  git(root, 'remote', 'add', 'origin', remote);
  git(root, 'push', '-q', '-u', 'origin', 'dev');
  return dir;
}

function makeProject({ deliveryExtra = '' } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'workon-'));
  const remote = path.join(tmp, 'remote.git');
  const root = path.join(tmp, 'project');
  const outside = path.join(tmp, 'outside');
  fs.cpSync(path.join(templateDir, 'remote.git'), remote, { recursive: true });
  fs.cpSync(path.join(templateDir, 'project'), root, { recursive: true });
  fs.mkdirSync(outside);
  git(root, 'remote', 'set-url', 'origin', remote);
  if (deliveryExtra) {
    fs.appendFileSync(path.join(root, 'delivery.yml'), deliveryExtra + '\n');
  }
  return {
    tmp,
    root,
    remote,
    outside,
    git: (...args) => git(root, ...args),
    cleanup: () => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 }),
  };
}

function makeBuffer() {
  let text = '';
  return {
    write(chunk) { text += String(chunk); },
    toString() { return text; },
  };
}

function makeFakeGh(initial = {}) {
  const state = {
    user: initial.user ?? 'dev1',
    issue: {
      number: initial.number ?? 26,
      title: initial.title ?? 'Add work-on script',
      state: initial.state ?? 'OPEN',
      labels: (initial.labels ?? ['agent-ready']).map((name) => (typeof name === 'string' ? { name } : name)),
      assignees: (initial.assignees ?? []).map((login) => (typeof login === 'string' ? { login } : login)),
    },
    raceAssignee: initial.raceAssignee ?? null,
    removeFails: initial.removeFails ?? false,
    dropAssigneeAfterAdd: initial.dropAssigneeAfterAdd ?? false,
    calls: [],
    viewCount: 0,
  };

  function handle(args) {
    state.calls.push(args);
    if (args[0] === 'api' && args[1] === 'user') {
      return { status: 0, stdout: `${state.user}\n`, stderr: '' };
    }
    if (args[0] === 'issue' && args[1] === 'view') {
      state.viewCount += 1;
      if (state.raceAssignee && state.viewCount === 2) {
        if (!state.issue.assignees.some((a) => a.login === state.raceAssignee)) {
          state.issue.assignees.push({ login: state.raceAssignee });
        }
      }
      if (state.dropAssigneeAfterAdd && state.viewCount === 2) {
        state.issue.assignees = state.issue.assignees.filter((a) => a.login !== state.user);
      }
      return { status: 0, stdout: JSON.stringify(state.issue) + '\n', stderr: '' };
    }
    if (args[0] === 'issue' && args[1] === 'edit') {
      const addIdx = args.indexOf('--add-assignee');
      if (addIdx >= 0) {
        const login = args[addIdx + 1];
        if (!state.issue.assignees.some((a) => a.login === login)) {
          state.issue.assignees.push({ login });
        }
      }
      const remIdx = args.indexOf('--remove-assignee');
      if (remIdx >= 0) {
        if (state.removeFails) {
          return { status: 1, stdout: '', stderr: 'HTTP 500: remove failed\n' };
        }
        const login = args[remIdx + 1];
        state.issue.assignees = state.issue.assignees.filter((a) => a.login !== login);
      }
      return { status: 0, stdout: '', stderr: '' };
    }
    return { status: 1, stdout: '', stderr: `fake gh: unexpected args: ${args.join(' ')}\n` };
  }

  return { state, handle };
}

function makeFakeTmux({ missing = false, version = 'tmux 3.4' } = {}) {
  const calls = [];
  function handle(args) {
    if (missing) {
      const err = new Error('spawn tmux ENOENT');
      err.code = 'ENOENT';
      return { status: null, stdout: '', stderr: '', error: err };
    }
    calls.push(args);
    if (args.length === 1 && args[0] === '-V') {
      return { status: 0, stdout: `${version}\n`, stderr: '' };
    }
    return { status: 0, stdout: '', stderr: '' };
  }
  return { calls, handle };
}

function realPath(p) {
  if (fs.existsSync(p)) return fs.realpathSync.native(p);
  const parent = path.dirname(p);
  return fs.existsSync(parent) ? path.join(fs.realpathSync.native(parent), path.basename(p)) : path.resolve(p);
}

function makeRunner({ gh, tmux, gitCalls, failFetch }) {
  return (cmd, args, opts) => {
    if (cmd === 'gh') return gh.handle(args);
    if (cmd === 'tmux') return tmux.handle(args);
    if (cmd === 'git' && gitCalls) gitCalls.push(args);
    if (cmd === 'git' && failFetch && args.includes('fetch')) {
      return { status: 128, stdout: '', stderr: failFetch };
    }
    return spawnSync(cmd, args, { encoding: 'utf8', shell: false, ...opts });
  };
}

function pushRemoteBranch(p, branchName, fileName = 'branch.txt', content = 'from remote\n') {
  const other = fs.mkdtempSync(path.join(p.tmp, 'other-'));
  git(p.tmp, 'clone', '-q', '-b', 'dev', p.remote, other);
  git(other, 'checkout', '-q', '-b', branchName);
  fs.writeFileSync(path.join(other, fileName), content);
  git(other, 'add', fileName);
  git(other, 'commit', '-q', '-m', `work on ${branchName}`);
  git(other, 'push', '-q', 'origin', branchName);
  return other;
}

function runWorkOn(args, { cwd, gh, tmux, env, getUid, run, runShell, gitCalls, failFetch } = {}) {
  const { workOn } = require(workOnPath);
  const stdout = makeBuffer();
  const stderr = makeBuffer();
  const usedGh = gh ?? makeFakeGh();
  const usedTmux = tmux ?? makeFakeTmux();
  const code = workOn(args, {
    cwd,
    env: { ...process.env, ...env },
    stdout,
    stderr,
    run: run ?? makeRunner({ gh: usedGh, tmux: usedTmux, gitCalls, failFetch }),
    ...(runShell ? { runShell } : {}),
    ...(getUid ? { getUid } : {}),
  });
  return {
    code,
    stdout: stdout.toString(),
    stderr: stderr.toString(),
    gh: usedGh,
    tmux: usedTmux,
  };
}

function baseDelivery(extra = '') {
  return [
    'branch_pattern: feature/<initials>-<issue>-<slug>',
    extra,
  ].filter(Boolean).join('\n');
}

function lastLine(text) {
  const lines = text.trimEnd().split(/\r?\n/);
  return lines[lines.length - 1];
}

describe('work-on', () => {
  before(() => {
    templateDir = createTemplate();
  });

  after(() => {
    if (templateDir) fs.rmSync(templateDir, { recursive: true, force: true, maxRetries: 5 });
  });

  test('new_story', () => {
    const p = makeProject({ deliveryExtra: baseDelivery() });
    try {
      p.git('config', 'delivery.initials', 'ab');
      const r = runWorkOn(['26'], { cwd: p.root });
      assert.equal(r.code, 0, r.stderr);
      const expectedWt = path.join(path.dirname(p.root), 'project-26');
      assert.equal(r.stdout.trim(), expectedWt);
      assert.ok(fs.existsSync(expectedWt));
      const branch = git(expectedWt, 'branch', '--show-current').trim();
      assert.equal(branch, 'feature/ab-26-add-work-on-script');
      assert.match(r.stderr, /push after every commit/i);
      const remoteHeads = git(p.root, 'ls-remote', '--heads', 'origin', branch).trim();
      assert.equal(remoteHeads, '', 'work-on must not push');
      assert.deepEqual(r.gh.state.issue.assignees.map((a) => a.login), ['dev1']);
      const gitDir = path.resolve(expectedWt, git(expectedWt, 'rev-parse', '--git-dir').trim());
      const fleetEnv = path.join(gitDir, 'fleet-env');
      assert.ok(fs.existsSync(fleetEnv), 'fleet-env should be in worktree git dir');
      assert.ok(!fs.existsSync(path.join(expectedWt, 'fleet-env')), 'fleet-env must not be in working files');
      assert.match(r.stderr, /fleet-env/);
      assert.deepEqual(fs.readFileSync(fleetEnv, 'utf8').trim().split(/\r?\n/), [
        'FLEET_SLOT=26',
        'FLEET_PORT_BASE=20520',
        'FLEET_DB_SUFFIX=_s26',
      ]);
    } finally {
      p.cleanup();
    }
  });

  test('continues_pushed_branch', () => {
    const p = makeProject({ deliveryExtra: baseDelivery() });
    try {
      pushRemoteBranch(p, 'feature/zz-26-earlier-work', 'prior.txt', 'hello\n');
      const r = runWorkOn(['26'], { cwd: p.root });
      assert.equal(r.code, 0, r.stderr);
      const wt = lastLine(r.stdout);
      assert.equal(git(wt, 'branch', '--show-current').trim(), 'feature/zz-26-earlier-work');
      assert.equal(fs.readFileSync(path.join(wt, 'prior.txt'), 'utf8').trim(), 'hello');
    } finally {
      p.cleanup();
    }
  });

  test('continues_attempt_branch', () => {
    const p = makeProject({ deliveryExtra: baseDelivery() });
    try {
      pushRemoteBranch(p, 'feature/zz-26-earlier-work-a2', 'attempt.txt', 'take 2\n');
      const r = runWorkOn(['26'], { cwd: p.root });
      assert.equal(r.code, 0, r.stderr);
      const wt = lastLine(r.stdout);
      assert.equal(git(wt, 'branch', '--show-current').trim(), 'feature/zz-26-earlier-work-a2');
      assert.equal(fs.readFileSync(path.join(wt, 'attempt.txt'), 'utf8').trim(), 'take 2');
    } finally {
      p.cleanup();
    }
  });

  test('several_branches_refused', () => {
    const p = makeProject({ deliveryExtra: baseDelivery() });
    try {
      pushRemoteBranch(p, 'feature/aa-26-first');
      pushRemoteBranch(p, 'feature/bb-26-second', 'second.txt', '2\n');
      const refused = runWorkOn(['26'], { cwd: p.root });
      assert.equal(refused.code, 1);
      assert.equal(refused.stdout, '');
      assert.match(refused.stderr, /feature\/aa-26-first/);
      assert.match(refused.stderr, /feature\/bb-26-second/);

      const chosen = runWorkOn(['26', '--branch', 'feature/bb-26-second'], { cwd: p.root });
      assert.equal(chosen.code, 0, chosen.stderr);
      assert.equal(git(lastLine(chosen.stdout), 'branch', '--show-current').trim(), 'feature/bb-26-second');
    } finally {
      p.cleanup();
    }
  });

  test('assigned_to_someone_else_refused', () => {
    const p = makeProject({ deliveryExtra: baseDelivery() });
    try {
      const gh = makeFakeGh({ assignees: ['other-person'] });
      const r = runWorkOn(['26'], { cwd: p.root, gh });
      assert.equal(r.code, 1);
      assert.equal(r.stdout, '');
      assert.match(r.stderr, /other-person/);
      assert.ok(!gh.state.calls.some((c) => c[0] === 'issue' && c[1] === 'edit'));
      assert.ok(!fs.existsSync(path.join(path.dirname(p.root), 'project-26')));
    } finally {
      p.cleanup();
    }
  });

  test('fleet_story_refused', () => {
    const p = makeProject({ deliveryExtra: baseDelivery() });
    try {
      const gh = makeFakeGh({ labels: ['fleet'] });
      const r = runWorkOn(['26'], { cwd: p.root, gh });
      assert.equal(r.code, 1);
      assert.equal(r.stdout, '');
      assert.match(r.stderr, /fleet/i);
      assert.ok(!gh.state.calls.some((c) => c[0] === 'issue' && c[1] === 'edit'));
    } finally {
      p.cleanup();
    }
  });

  test('needs_decision_refused', () => {
    const p = makeProject({ deliveryExtra: baseDelivery() });
    try {
      const gh = makeFakeGh({ labels: ['needs-decision'] });
      const r = runWorkOn(['26'], { cwd: p.root, gh });
      assert.equal(r.code, 1);
      assert.equal(r.stdout, '');
      assert.match(r.stderr, /needs-decision/i);
      assert.ok(!gh.state.calls.some((c) => c[0] === 'issue' && c[1] === 'edit'));
    } finally {
      p.cleanup();
    }
  });

  test('closed_refused', () => {
    const p = makeProject({ deliveryExtra: baseDelivery() });
    try {
      const gh = makeFakeGh({ state: 'CLOSED' });
      const r = runWorkOn(['26'], { cwd: p.root, gh });
      assert.equal(r.code, 1);
      assert.equal(r.stdout, '');
      assert.match(r.stderr, /closed/i);
      assert.ok(!gh.state.calls.some((c) => c[0] === 'issue' && c[1] === 'edit'));
    } finally {
      p.cleanup();
    }
  });

  test('claim_race_backs_off', () => {
    const p = makeProject({ deliveryExtra: baseDelivery() });
    try {
      const gh = makeFakeGh({ user: 'dev1', raceAssignee: 'dev2' });
      const r = runWorkOn(['26'], { cwd: p.root, gh });
      assert.equal(r.code, 1);
      assert.equal(r.stdout, '');
      assert.match(r.stderr, /dev2/);
      assert.ok(gh.state.calls.some((c) => c.includes('--add-assignee') && c.includes('dev1')));
      assert.ok(gh.state.calls.some((c) => c.includes('--remove-assignee') && c.includes('dev1')));
      assert.deepEqual(gh.state.issue.assignees.map((a) => a.login), ['dev2']);
      assert.ok(!fs.existsSync(path.join(path.dirname(p.root), 'project-26')));
    } finally {
      p.cleanup();
    }
  });

  test('run_twice_returns', () => {
    const p = makeProject({ deliveryExtra: baseDelivery() });
    try {
      const gh = makeFakeGh({ user: 'dev1' });
      const first = runWorkOn(['26'], { cwd: p.root, gh });
      assert.equal(first.code, 0, first.stderr);
      const wt = lastLine(first.stdout);
      const marker = path.join(wt, 'wip.txt');
      fs.writeFileSync(marker, 'keep me\n');

      const second = runWorkOn(['26'], { cwd: p.root, gh });
      assert.equal(second.code, 0, second.stderr);
      assert.equal(lastLine(second.stdout), wt);
      assert.equal(fs.readFileSync(marker, 'utf8'), 'keep me\n');
    } finally {
      p.cleanup();
    }
  });

  test('repository_reached_through_a_link', () => {
    const p = makeProject({ deliveryExtra: baseDelivery() });
    const linkDir = fs.mkdtempSync(path.join(os.tmpdir(), 'workon-link-'));
    const link = path.join(linkDir, 'parent-link');
    try {
      const gh = makeFakeGh({ user: 'dev1' });
      fs.symlinkSync(path.dirname(p.root), link, 'junction');
      const linkedRoot = path.join(link, path.basename(p.root));

      const first = runWorkOn(['26'], { cwd: linkedRoot, gh });
      assert.equal(first.code, 0, first.stderr);
      const wt = lastLine(first.stdout);
      const marker = path.join(wt, 'wip.txt');
      fs.writeFileSync(marker, 'keep me\n');

      const second = runWorkOn(['26'], { cwd: linkedRoot, gh });
      assert.equal(second.code, 0, second.stderr);
      assert.equal(lastLine(second.stdout), wt);
      assert.equal(fs.readFileSync(marker, 'utf8'), 'keep me\n');
    } finally {
      fs.rmSync(linkDir, { recursive: true, force: true, maxRetries: 5 });
      p.cleanup();
    }
  });

  test('foreign_folder_refused', () => {
    const p = makeProject({ deliveryExtra: baseDelivery() });
    try {
      const wt = path.join(path.dirname(p.root), 'project-26');
      fs.mkdirSync(wt);
      fs.writeFileSync(path.join(wt, 'keep.txt'), 'mine\n');
      const r = runWorkOn(['26'], { cwd: p.root });
      assert.equal(r.code, 1);
      assert.equal(r.stdout, '');
      assert.match(r.stderr, /not a worktree|already exists/i);
      assert.equal(fs.readFileSync(path.join(wt, 'keep.txt'), 'utf8'), 'mine\n');
    } finally {
      p.cleanup();
    }
  });

  test('setup_gets_the_slot', () => {
    const p = makeProject({ deliveryExtra: baseDelivery() });
    try {
      const slotFile = path.join(p.outside, 'slot.json').replace(/\\/g, '/');
      const cmd = `node -e "require('fs').writeFileSync('${slotFile}', JSON.stringify({s:process.env.FLEET_SLOT,p:process.env.FLEET_PORT_BASE,d:process.env.FLEET_DB_SUFFIX}))"`;
      fs.appendFileSync(path.join(p.root, 'delivery.yml'), `setup_command: ${cmd}\n`);
      p.git('add', 'delivery.yml');
      p.git('commit', '-q', '-m', 'setup');
      p.git('push', '-q', 'origin', 'dev');
      const r = runWorkOn(['26'], { cwd: p.root });
      assert.equal(r.code, 0, r.stderr);
      const data = JSON.parse(fs.readFileSync(slotFile, 'utf8'));
      assert.deepEqual(data, { s: '26', p: '20520', d: '_s26' });
    } finally {
      p.cleanup();
    }
  });

  test('setup_failure_keeps_worktree', () => {
    const p = makeProject({
      deliveryExtra: baseDelivery('setup_command: node -e "console.log(\'setup-out\'); process.exit(2)"'),
    });
    try {
      const gh = makeFakeGh({ user: 'dev1' });
      const r = runWorkOn(['26'], { cwd: p.root, gh });
      assert.equal(r.code, 1);
      const wt = path.join(path.dirname(p.root), 'project-26');
      assert.ok(fs.existsSync(wt), 'worktree must stay');
      assert.deepEqual(gh.state.issue.assignees.map((a) => a.login), ['dev1'], 'claim must stay');
      assert.match(r.stderr, /setup/i);
      assert.match(r.stderr, /kept/i);
      assert.equal(r.stdout.trim(), wt, 'setup stdout must not pollute work-on stdout');
    } finally {
      p.cleanup();
    }
  });

  test('title_without_ascii', () => {
    const p = makeProject({ deliveryExtra: baseDelivery() });
    try {
      const gh = makeFakeGh({ title: '日本語タイトル 🚀' });
      const r = runWorkOn(['26', '--initials', 'ab'], { cwd: p.root, gh });
      assert.equal(r.code, 0, r.stderr);
      assert.equal(git(lastLine(r.stdout), 'branch', '--show-current').trim(), 'feature/ab-26-story');
    } finally {
      p.cleanup();
    }
  });

  test('title_with_shell_characters_is_harmless', () => {
    const p = makeProject({ deliveryExtra: baseDelivery() });
    try {
      const sentinel = path.join(p.outside, 'pwned');
      const title = `$(node -e "require('fs').writeFileSync('${sentinel.replace(/\\/g, '/')}','x')") & echo hi`;
      const gh = makeFakeGh({ title });
      const r = runWorkOn(['26', '--initials', 'ab'], { cwd: p.root, gh });
      assert.equal(r.code, 0, r.stderr);
      assert.ok(!fs.existsSync(sentinel), 'shell characters in title must never execute');
      const branch = git(lastLine(r.stdout), 'branch', '--show-current').trim();
      assert.match(branch, /^feature\/ab-26-[a-z0-9-]+$/);
      assert.ok(branch.slice('feature/ab-26-'.length).length <= 40);
    } finally {
      p.cleanup();
    }
  });

  test('plain_push_works', () => {
    const p = makeProject({ deliveryExtra: baseDelivery() });
    try {
      const r = runWorkOn(['26', '--initials', 'ab'], { cwd: p.root });
      assert.equal(r.code, 0, r.stderr);
      const wt = lastLine(r.stdout);
      const branch = git(wt, 'branch', '--show-current').trim();
      fs.writeFileSync(path.join(wt, 'work.txt'), 'done\n');
      git(wt, 'add', 'work.txt');
      git(wt, 'commit', '-q', '-m', 'work');
      const push = spawnSync('git', ['push'], { cwd: wt, encoding: 'utf8' });
      assert.equal(push.status, 0, push.stderr);
      const remoteRef = git(p.root, 'ls-remote', '--heads', 'origin', branch).trim();
      assert.ok(remoteRef.includes(`refs/heads/${branch}`), `expected ${branch} on origin`);
    } finally {
      p.cleanup();
    }
  });

  test('unknown_option_common_refused', () => {
    const p = makeProject({ deliveryExtra: baseDelivery() });
    try {
      const help = runWorkOn(['--help'], { cwd: p.root });
      assert.equal(help.code, 0, help.stderr);
      assert.doesNotMatch(help.stdout, /--common/);

      const gh = makeFakeGh({ user: 'dev1' });
      const r = runWorkOn(['26', '--common', p.root], { cwd: p.root, gh });
      assert.equal(r.code, 1);
      assert.equal(r.stdout, '');
      assert.match(r.stderr, /unknown option.*--common/i);
      assert.ok(!gh.state.calls.some((c) => c[0] === 'issue' && c[1] === 'edit'));
    } finally {
      p.cleanup();
    }
  });

  test('refuses_bare_repository', () => {
    const p = makeProject({ deliveryExtra: baseDelivery() });
    try {
      const bareRepo = path.join(p.tmp, 'bare.git');
      git(p.tmp, 'clone', '-q', '--bare', p.remote, bareRepo);
      const branchesBefore = git(bareRepo, 'for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads').trim();
      const entriesBefore = fs.readdirSync(p.tmp).sort();
      const gitCalls = [];
      const gh = makeFakeGh({ user: 'dev1' });

      const r = runWorkOn(['26'], { cwd: bareRepo, gh, gitCalls });
      assert.equal(r.code, 1);
      assert.equal(r.stdout, '');
      assert.match(r.stderr, /bare/i);
      assert.match(r.stderr, /ordinary clone/i);
      assert.ok(!gh.state.calls.some((c) => c[0] === 'issue' && c[1] === 'edit'));
      assert.ok(!gitCalls.some((a) => a.includes('fetch')));
      assert.equal(
        git(bareRepo, 'for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads').trim(),
        branchesBefore,
      );
      assert.deepEqual(fs.readdirSync(p.tmp).sort(), entriesBefore);
    } finally {
      p.cleanup();
    }
  });

  test('refuses_worktree_of_bare_repository', () => {
    const p = makeProject({ deliveryExtra: baseDelivery() });
    try {
      const bareRepo = path.join(p.tmp, 'bare.git');
      git(p.tmp, 'clone', '-q', '--bare', p.remote, bareRepo);
      const bareWt = path.join(p.tmp, 'bare-wt');
      git(bareRepo, 'worktree', 'add', '-q', bareWt, 'dev');
      const branchesBefore = git(bareRepo, 'for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads').trim();
      const entriesBefore = fs.readdirSync(p.tmp).sort();
      const gitCalls = [];
      const gh = makeFakeGh({ user: 'dev1' });

      const r = runWorkOn(['26'], { cwd: bareWt, gh, gitCalls });
      assert.equal(r.code, 1);
      assert.equal(r.stdout, '');
      assert.match(r.stderr, /bare/i);
      assert.match(r.stderr, /ordinary clone/i);
      assert.ok(!gh.state.calls.some((c) => c[0] === 'issue' && c[1] === 'edit'));
      assert.ok(!gitCalls.some((a) => a.includes('fetch')));
      assert.equal(
        git(bareRepo, 'for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads').trim(),
        branchesBefore,
      );
      assert.deepEqual(fs.readdirSync(p.tmp).sort(), entriesBefore);
    } finally {
      p.cleanup();
    }
  });

  test('refuses_mirror_repository_and_keeps_unpushed_commit', () => {
    const p = makeProject({ deliveryExtra: baseDelivery() });
    try {
      p.git('checkout', '-q', '-b', 'feature/xx-99-other', 'dev');
      fs.writeFileSync(path.join(p.root, 'unpushed.txt'), 'keep me\n');
      p.git('add', 'unpushed.txt');
      p.git('commit', '-q', '-m', 'unpushed local commit');
      const unpushedSha = p.git('rev-parse', 'HEAD').trim();
      p.git('checkout', '-q', 'dev');
      p.git('config', 'remote.origin.mirror', 'true');

      const branchesBefore = p.git('for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads').trim();
      const entriesBefore = fs.readdirSync(p.tmp).sort();
      const gitCalls = [];
      const gh = makeFakeGh({ user: 'dev1' });

      const r = runWorkOn(['26'], { cwd: p.root, gh, gitCalls });
      assert.equal(r.code, 1);
      assert.equal(r.stdout, '');
      assert.match(r.stderr, /mirror/i);
      assert.match(r.stderr, /ordinary clone/i);
      assert.ok(!gh.state.calls.some((c) => c[0] === 'issue' && c[1] === 'edit'));
      assert.ok(!gitCalls.some((a) => a.includes('fetch')));
      assert.equal(p.git('rev-parse', 'refs/heads/feature/xx-99-other').trim(), unpushedSha);
      assert.equal(
        p.git('for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads').trim(),
        branchesBefore,
      );
      assert.deepEqual(fs.readdirSync(p.tmp).sort(), entriesBefore);
    } finally {
      p.cleanup();
    }
  });

  test('refuses_fetch_rule_targeting_refs_heads', () => {
    const refusedRules = [
      '+refs/heads/*:refs/heads/*',
      'refs/heads/dev:refs/heads',
      'refs/heads/dev:refs/heads/dev',
      'dev:dev',
      'refs/heads/dev:heads/dev',
      'refs/*:refs/*',
      '+refs/*:refs/*',
      'refs/heads/*:refs/h*',
    ];
    const p = makeProject({ deliveryExtra: baseDelivery() });
    try {
      const origRules = p.git('config', '--get-all', 'remote.origin.fetch').trim().split(/\r?\n/).filter(Boolean);
      const branchesBefore = p.git('for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads').trim();
      const entriesBefore = fs.readdirSync(p.tmp).sort();
      for (const rule of refusedRules) {
        p.git('config', '--add', 'remote.origin.fetch', rule);
        try {
          const gitCalls = [];
          const gh = makeFakeGh({ user: 'dev1' });

          const r = runWorkOn(['26'], { cwd: p.root, gh, gitCalls });
          assert.equal(r.code, 1, `expected refusal for rule ${rule}`);
          assert.equal(r.stdout, '', `expected empty stdout for rule ${rule}`);
          assert.match(r.stderr, /refs\/heads\//);
          assert.match(r.stderr, /ordinary clone/i);
          assert.ok(!gh.state.calls.some((c) => c[0] === 'issue' && c[1] === 'edit'));
          assert.ok(!gitCalls.some((a) => a.includes('fetch')));
          assert.equal(
            p.git('for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads').trim(),
            branchesBefore,
          );
          assert.deepEqual(fs.readdirSync(p.tmp).sort(), entriesBefore);
        } finally {
          p.git('config', '--unset-all', 'remote.origin.fetch');
          for (const orig of origRules) {
            p.git('config', '--add', 'remote.origin.fetch', orig);
          }
        }
      }
    } finally {
      p.cleanup();
    }

    const pAllowed = makeProject({ deliveryExtra: baseDelivery() });
    try {
      const allowedRules = [
        '+refs/tags/*:refs/tags/*',
        '+refs/notes/*:refs/notes/*',
        '+refs/heads/dev:refs/remotes/origin/dev',
        'refs/heads/dev',
        '^refs/heads/wip',
      ];
      for (const rule of allowedRules) {
        pAllowed.git('config', '--add', 'remote.origin.fetch', rule);
      }
      const r = runWorkOn(['26', '--initials', 'ab'], { cwd: pAllowed.root });
      assert.equal(r.code, 0, r.stderr);
      assert.ok(fs.existsSync(lastLine(r.stdout)));
    } finally {
      pAllowed.cleanup();
    }
  });

  test('work_modes_allowed_and_refused', () => {
    // No work_modes -> allowed
    const pNone = makeProject({ deliveryExtra: baseDelivery() });
    try {
      const r = runWorkOn(['26', '--initials', 'ab'], { cwd: pNone.root });
      assert.equal(r.code, 0, r.stderr);
      assert.ok(fs.existsSync(lastLine(r.stdout)));
    } finally {
      pNone.cleanup();
    }

    // server-user -> allowed
    const pUser = makeProject({ deliveryExtra: baseDelivery('work_modes: server-user') });
    try {
      const r = runWorkOn(['26', '--initials', 'ab'], { cwd: pUser.root });
      assert.equal(r.code, 0, r.stderr);
      assert.ok(fs.existsSync(lastLine(r.stdout)));
    } finally {
      pUser.cleanup();
    }

    // local -> allowed
    const pLocal = makeProject({ deliveryExtra: baseDelivery('work_modes: local') });
    try {
      const r = runWorkOn(['26', '--initials', 'ab'], { cwd: pLocal.root });
      assert.equal(r.code, 0, r.stderr);
      assert.ok(fs.existsSync(lastLine(r.stdout)));
    } finally {
      pLocal.cleanup();
    }

    // server-common only -> refused, says common clone is not built yet
    const pCommon = makeProject({ deliveryExtra: baseDelivery('work_modes: server-common') });
    try {
      const gh = makeFakeGh({ user: 'dev1' });
      const r = runWorkOn(['26'], { cwd: pCommon.root, gh });
      assert.equal(r.code, 1);
      assert.equal(r.stdout, '');
      assert.match(r.stderr, /common clone is not built yet/i);
      assert.ok(!gh.state.calls.some((c) => c[0] === 'issue' && c[1] === 'edit'));
      assert.ok(!fs.existsSync(path.join(path.dirname(pCommon.root), 'project-26')));
    } finally {
      pCommon.cleanup();
    }

    // Unknown name alongside allowed mode is ignored
    const pUnknownOk = makeProject({ deliveryExtra: baseDelivery('work_modes: local, future-mode') });
    try {
      const r = runWorkOn(['26', '--initials', 'ab'], { cwd: pUnknownOk.root });
      assert.equal(r.code, 0, r.stderr);
      assert.ok(fs.existsSync(lastLine(r.stdout)));
    } finally {
      pUnknownOk.cleanup();
    }

    // Unknown name alone -> refused as not allowing server-user or local
    const pUnknownBad = makeProject({ deliveryExtra: baseDelivery('work_modes: future-mode') });
    try {
      const r = runWorkOn(['26'], { cwd: pUnknownBad.root });
      assert.equal(r.code, 1);
      assert.equal(r.stdout, '');
      assert.match(r.stderr, /server-user|local/);
      assert.doesNotMatch(r.stderr, /not built yet/i);
    } finally {
      pUnknownBad.cleanup();
    }
  });

  test('attach_uses_tmux', () => {
    const p = makeProject({ deliveryExtra: baseDelivery() });
    try {
      const tmux = makeFakeTmux();
      const r = runWorkOn(['26', '--attach'], { cwd: p.root, tmux });
      assert.equal(r.code, 0, r.stderr);
      const wt = lastLine(r.stdout);
      const sessions = tmux.calls.filter((c) => c[0] === 'new-session');
      assert.equal(sessions.length, 1);
      assert.ok(tmux.calls.some((c) => c.length === 1 && c[0] === '-V'));
      const args = sessions[0];
      assert.equal(args[0], 'new-session');
      assert.ok(args.includes('-A'));
      assert.deepEqual(args.slice(args.indexOf('-s'), args.indexOf('-s') + 2), ['-s', 'project-26']);
      assert.deepEqual(args.slice(args.indexOf('-c'), args.indexOf('-c') + 2), ['-c', wt]);
      assert.ok(args.includes('FLEET_SLOT=26'));
      assert.ok(args.includes('FLEET_PORT_BASE=20520'));
      assert.ok(args.includes('FLEET_DB_SUFFIX=_s26'));
    } finally {
      p.cleanup();
    }
  });

  test('attach_twice_same_session', () => {
    const p = makeProject({ deliveryExtra: baseDelivery() });
    try {
      const gh = makeFakeGh({ user: 'dev1' });
      const tmux = makeFakeTmux();
      const r1 = runWorkOn(['26', '--attach'], { cwd: p.root, gh, tmux });
      const r2 = runWorkOn(['26', '--attach'], { cwd: p.root, gh, tmux });
      assert.equal(r1.code, 0, r1.stderr);
      assert.equal(r2.code, 0, r2.stderr);
      const sessions = tmux.calls.filter((c) => c[0] === 'new-session');
      assert.equal(sessions.length, 2);
      assert.deepEqual(sessions[0], sessions[1]);
    } finally {
      p.cleanup();
    }
  });

  test('attach_without_tmux', () => {
    const p = makeProject({ deliveryExtra: baseDelivery() });
    try {
      const tmux = makeFakeTmux({ missing: true });
      const r = runWorkOn(['26', '--attach'], { cwd: p.root, tmux });
      assert.equal(r.code, 3);
      assert.match(r.stderr, /tmux/);
      const wt = path.join(path.dirname(p.root), 'project-26');
      assert.ok(fs.existsSync(wt), 'worktree must be created before exiting 3');
      assert.equal(lastLine(r.stdout), wt);
    } finally {
      p.cleanup();
    }
  });

  test('module_project', () => {
    const p = makeProject({ deliveryExtra: baseDelivery() });
    try {
      fs.writeFileSync(path.join(p.root, 'package.json'), JSON.stringify({ type: 'module' }, null, 2));
      const localScripts = path.join(p.root, 'scripts');
      fs.mkdirSync(localScripts);
      fs.copyFileSync(fleetSlotPath, path.join(localScripts, 'fleet-slot.cjs'));
      fs.copyFileSync(workOnPath, path.join(localScripts, 'work-on.cjs'));
      fs.cpSync(path.join(scriptsDir, 'fleet'), path.join(localScripts, 'fleet'), { recursive: true });
      p.git('add', 'package.json', 'scripts');
      p.git('commit', '-q', '-m', 'esm project');
      p.git('push', '-q', 'origin', 'dev');

      const slotCli = spawnSync(process.execPath, [path.join(localScripts, 'fleet-slot.cjs'), '26'], {
        cwd: p.root,
        encoding: 'utf8',
      });
      assert.equal(slotCli.status, 0, slotCli.stderr);
      assert.match(slotCli.stdout, /FLEET_SLOT=26/);

      const helpCli = spawnSync(process.execPath, [path.join(localScripts, 'work-on.cjs'), '--help'], {
        cwd: p.root,
        encoding: 'utf8',
      });
      assert.equal(helpCli.status, 0, helpCli.stderr);

      if (process.platform !== 'win32') {
        const bin = fs.mkdtempSync(path.join(p.outside, 'ghbin-'));
        fakeTool(bin, 'gh', [
          "const a = process.argv.slice(2);",
          "if (a[0] === 'api' && a[1] === 'user') { console.log('dev1'); process.exit(0); }",
          "if (a[0] === 'issue' && a[1] === 'view') { console.log(JSON.stringify({ number: 26, title: 'ESM test', state: 'OPEN', labels: [], assignees: [{ login: 'dev1' }] })); process.exit(0); }",
          "process.exit(0);",
        ].join('\n'));
        const r = spawnSync(process.execPath, [path.join(localScripts, 'work-on.cjs'), '26', '--initials', 'es'], {
          cwd: p.root,
          encoding: 'utf8',
          env: { ...process.env, PATH: bin + path.delimiter + process.env.PATH },
        });
        assert.equal(r.status, 0, r.stderr);
        // A process of its own sees the resolved folder: macOS's temporary folder is reached through a link.
        assert.equal(lastLine(r.stdout), path.join(fs.realpathSync.native(path.dirname(p.root)), 'project-26'));
      } else {
        const { workOn } = require(path.join(localScripts, 'work-on.cjs'));
        const stdout = makeBuffer();
        const stderr = makeBuffer();
        const code = workOn(['26', '--initials', 'es'], {
          cwd: p.root,
          stdout,
          stderr,
          run: makeRunner({ gh: makeFakeGh({ user: 'dev1', title: 'ESM test' }), tmux: makeFakeTmux() }),
        });
        assert.equal(code, 0, stderr.toString());
        assert.equal(lastLine(stdout.toString()), path.join(path.dirname(p.root), 'project-26'));
      }
    } finally {
      p.cleanup();
    }
  });

  test('stale_local_branch_behind_fast_forwards', () => {
    const p = makeProject({ deliveryExtra: baseDelivery() });
    try {
      const other = pushRemoteBranch(p, 'feature/zz-26-stale', 'file.txt', 'v1\n');
      p.git('fetch', 'origin', 'refs/heads/feature/zz-26-stale:refs/heads/feature/zz-26-stale');
      fs.writeFileSync(path.join(other, 'file.txt'), 'v2\n');
      git(other, 'add', 'file.txt');
      git(other, 'commit', '-q', '-m', 'second commit');
      git(other, 'push', '-q', 'origin', 'feature/zz-26-stale');

      const r = runWorkOn(['26'], { cwd: p.root });
      assert.equal(r.code, 0, r.stderr);
      const wt = lastLine(r.stdout);
      assert.equal(realPath(wt), realPath(path.join(path.dirname(p.root), 'project-26')));
      assert.equal(fs.readFileSync(path.join(wt, 'file.txt'), 'utf8').replace(/\r\n/g, '\n'), 'v2\n');
    } finally {
      p.cleanup();
    }
  });

  test('stale_local_branch_ahead_warns_and_keeps', () => {
    const p = makeProject({ deliveryExtra: baseDelivery() });
    try {
      pushRemoteBranch(p, 'feature/zz-26-ahead', 'file.txt', 'base\n');
      p.git('fetch', 'origin', 'refs/heads/feature/zz-26-ahead:refs/heads/feature/zz-26-ahead');
      const tempWt = path.join(p.tmp, 'temp-ahead');
      p.git('worktree', 'add', '-q', tempWt, 'feature/zz-26-ahead');
      fs.writeFileSync(path.join(tempWt, 'local.txt'), 'unpushed\n');
      git(tempWt, 'add', 'local.txt');
      git(tempWt, 'commit', '-q', '-m', 'local commit');
      p.git('worktree', 'remove', tempWt);

      const r = runWorkOn(['26'], { cwd: p.root });
      assert.equal(r.code, 0, r.stderr);
      const wt = lastLine(r.stdout);
      assert.equal(fs.readFileSync(path.join(wt, 'local.txt'), 'utf8').replace(/\r\n/g, '\n'), 'unpushed\n');
      assert.match(r.stderr, /not pushed/i);
    } finally {
      p.cleanup();
    }
  });

  test('stale_local_branch_parted_refuses', () => {
    const p = makeProject({ deliveryExtra: baseDelivery() });
    try {
      const other = pushRemoteBranch(p, 'feature/zz-26-parted', 'file.txt', 'base\n');
      p.git('fetch', 'origin', 'refs/heads/feature/zz-26-parted:refs/heads/feature/zz-26-parted');
      const tempWt = path.join(p.tmp, 'temp-parted');
      p.git('worktree', 'add', '-q', tempWt, 'feature/zz-26-parted');
      fs.writeFileSync(path.join(tempWt, 'local.txt'), 'local\n');
      git(tempWt, 'add', 'local.txt');
      git(tempWt, 'commit', '-q', '-m', 'local diverge');
      const localSha = git(tempWt, 'rev-parse', 'HEAD').trim();
      p.git('worktree', 'remove', tempWt);

      fs.writeFileSync(path.join(other, 'remote.txt'), 'remote\n');
      git(other, 'add', 'remote.txt');
      git(other, 'commit', '-q', '-m', 'remote diverge');
      const originSha = git(other, 'rev-parse', 'HEAD').trim();
      git(other, 'push', '-q', 'origin', 'feature/zz-26-parted');

      const r = runWorkOn(['26'], { cwd: p.root });
      assert.equal(r.code, 1);
      assert.equal(r.stdout, '');
      assert.ok(r.stderr.includes(localSha.slice(0, 7)), `stderr should name local sha ${localSha}: ${r.stderr}`);
      assert.ok(r.stderr.includes(originSha.slice(0, 7)), `stderr should name origin sha ${originSha}: ${r.stderr}`);
      assert.match(r.stderr, /stays assigned/i);
    } finally {
      p.cleanup();
    }
  });

  test('fetches_with_no_write_fetch_head_and_refspec_and_skips_on_return', () => {
    const p = makeProject({ deliveryExtra: baseDelivery() });
    try {
      const gitCalls = [];
      const gh = makeFakeGh({ user: 'dev1' });
      const first = runWorkOn(['26', '--initials', 'ab'], { cwd: p.root, gh, gitCalls });
      assert.equal(first.code, 0, first.stderr);
      const fetchCall = gitCalls.find((a) => a.includes('fetch'));
      assert.ok(fetchCall, 'expected a git fetch call');
      assert.ok(fetchCall.includes('--no-write-fetch-head'), `expected --no-write-fetch-head in ${fetchCall.join(' ')}`);
      assert.ok(fetchCall.includes('--refmap='), `expected --refmap= in ${fetchCall.join(' ')}`);
      assert.ok(fetchCall.includes('--no-tags'), `expected --no-tags in ${fetchCall.join(' ')}`);
      assert.ok(fetchCall.includes('--no-prune'), `expected --no-prune in ${fetchCall.join(' ')}`);
      assert.ok(fetchCall.includes('+refs/heads/*:refs/remotes/origin/*'), `expected refspec in ${fetchCall.join(' ')}`);
      const fetchIdx = gitCalls.indexOf(fetchCall);
      const lsIdx = gitCalls.findIndex((a) => a.includes('ls-remote'));
      assert.ok(lsIdx === -1 || fetchIdx < lsIdx, 'fetch must happen before reading remote branches');

      const returnCalls = [];
      const second = runWorkOn(['26'], { cwd: p.root, gh, gitCalls: returnCalls });
      assert.equal(second.code, 0, second.stderr);
      assert.ok(!returnCalls.some((a) => a.includes('fetch')), 'returning to existing worktree must not fetch');
    } finally {
      p.cleanup();
    }

    const p2 = makeProject({ deliveryExtra: baseDelivery() });
    try {
      const r = runWorkOn(['26'], { cwd: p2.root, failFetch: 'fatal: network down\n' });
      assert.equal(r.code, 1);
      assert.equal(r.stdout, '');
      assert.match(r.stderr, /network down/);
      assert.match(r.stderr, /stays assigned/i);
    } finally {
      p2.cleanup();
    }
  });

  test('branch_refuses_working_release_and_non_matching_and_pattern_without_issue', () => {
    const p = makeProject({ deliveryExtra: baseDelivery() });
    try {
      const rDev = runWorkOn(['26', '--branch', 'dev'], { cwd: p.root });
      assert.equal(rDev.code, 1);
      assert.equal(rDev.stdout, '');
      assert.match(rDev.stderr, /working branch|dev/i);

      const rMain = runWorkOn(['26', '--branch', 'main'], { cwd: p.root });
      assert.equal(rMain.code, 1);
      assert.equal(rMain.stdout, '');
      assert.match(rMain.stderr, /release branch|main/i);

      const rBad = runWorkOn(['26', '--branch', 'random-name'], { cwd: p.root });
      assert.equal(rBad.code, 1);
      assert.equal(rBad.stdout, '');
      assert.match(rBad.stderr, /branch_pattern/i);
    } finally {
      p.cleanup();
    }

    const p2 = makeProject({ deliveryExtra: 'branch_pattern: feature/<initials>-<slug>' });
    try {
      const rNoIssue = runWorkOn(['26'], { cwd: p2.root });
      assert.equal(rNoIssue.code, 1);
      assert.equal(rNoIssue.stdout, '');
      assert.match(rNoIssue.stderr, /<issue>/);
    } finally {
      p2.cleanup();
    }

    const p3 = makeProject({ deliveryExtra: 'branch_pattern: <slug>' });
    try {
      const r = runWorkOn(['26'], { cwd: p3.root });
      assert.equal(r.code, 1);
      assert.equal(r.stdout, '');
      assert.match(r.stderr, /<issue>/);
    } finally {
      p3.cleanup();
    }

    const p4 = makeProject({ deliveryExtra: 'branch_pattern: <slug>-<issue>' });
    try {
      // Rewrite working_branch to something matching the pattern so pushed branch equals working_branch.
      const d = fs.readFileSync(path.join(p4.root, 'delivery.yml'), 'utf8')
        .replace('working_branch: dev', 'working_branch: dev-26');
      fs.writeFileSync(path.join(p4.root, 'delivery.yml'), d);
      p4.git('branch', '-M', 'dev-26');
      p4.git('push', '-q', 'origin', 'dev-26');
      const r = runWorkOn(['26'], { cwd: p4.root });
      assert.equal(r.code, 1);
      assert.equal(r.stdout, '');
      assert.match(r.stderr, /working branch|release branch/i);
    } finally {
      p4.cleanup();
    }
  });

  test('attach_tmux_has_no_timeout_and_checks_version', () => {
    const p = makeProject({ deliveryExtra: baseDelivery() });
    try {
      const { defaultRun } = require(workOnPath);
      const gh = makeFakeGh({ user: 'dev1' });
      const seenTmuxOpts = [];
      const spySpawn = (cmd, args, opts) => {
        if (cmd === 'tmux') {
          if (args.length === 1 && args[0] === '-V') {
            return { status: 0, stdout: 'tmux 3.4\n', stderr: '' };
          }
          seenTmuxOpts.push(opts);
          return { status: 0, stdout: '', stderr: '' };
        }
        return spawnSync(cmd, args, opts);
      };
      const run = (cmd, args, opts) => {
        if (cmd === 'gh') return gh.handle(args);
        return defaultRun(cmd, args, opts, spySpawn);
      };
      const r = runWorkOn(['26', '--attach'], { cwd: p.root, gh, run });
      assert.equal(r.code, 0, r.stderr);
      assert.equal(seenTmuxOpts.length, 1);
      assert.ok(!seenTmuxOpts[0].timeout, `tmux must run without timeout, got ${seenTmuxOpts[0].timeout}`);
      assert.equal(seenTmuxOpts[0].stdio, 'inherit');

      const oldTmux = makeFakeTmux({ version: 'tmux 3.1c' });
      const rOld = runWorkOn(['26', '--attach'], { cwd: p.root, gh, tmux: oldTmux });
      assert.equal(rOld.code, 3);
      assert.match(rOld.stderr, /3\.2/);
      assert.match(rOld.stderr, /new-session -e/);
      assert.ok(!oldTmux.calls.some((c) => c[0] === 'new-session'), 'must not start old tmux');
      assert.equal(realPath(lastLine(rOld.stdout)), realPath(path.join(path.dirname(p.root), 'project-26')));
    } finally {
      p.cleanup();
    }
  });

  test('setup_command_no_limits_and_stdio_stderr', () => {
    const p = makeProject({ deliveryExtra: baseDelivery('setup_command: node -e "process.exit(0)"') });
    try {
      const { defaultRunShell } = require(workOnPath);
      const seenOpts = [];
      const spySpawn = (cmd, opts) => {
        seenOpts.push({ cmd, opts });
        return { status: 0, stdout: null, stderr: null };
      };
      const runShell = (cmd, opts) => defaultRunShell(cmd, opts, spySpawn);
      const r = runWorkOn(['26'], { cwd: p.root, runShell });
      assert.equal(r.code, 0, r.stderr);
      assert.equal(seenOpts.length, 1);
      assert.ok(!seenOpts[0].opts.timeout, `setup_command must have no timeout, got ${seenOpts[0].opts.timeout}`);
      assert.equal(seenOpts[0].opts.maxBuffer, Infinity, 'setup_command must have no output limit');
      assert.deepEqual(seenOpts[0].opts.stdio, ['ignore', 2, 2]);
    } finally {
      p.cleanup();
    }
  });

  test('branch_matcher_edge_cases', () => {
    const { branchMatcher } = require(workOnPath);
    const m = branchMatcher('feature/<initials>-<issue>-<slug>', 26);
    assert.ok(m.test('feature/ab-26-my_slug.v2'));
    assert.ok(m.test('feature/a.b-26-slug'));
    assert.ok(m.test('feature/ab-26'));
    assert.ok(m.test('feature/ab-26-a2'));
    assert.ok(!m.test('feature/ab-25-fix-26-thing'));
    assert.ok(!m.test('feature/ab-126-x'));
    assert.ok(!m.test('feature/ab-260-x'));
    assert.ok(!m.test('feature/a/b-26-x'));

    const m2 = branchMatcher('<type>/<initials>-<issue>-<slug>', 26);
    assert.ok(m2.test('fix/a.b-26-one_two.three'));
    assert.ok(m2.test('fix/ab-26'));
    assert.ok(!m2.test('fix-25/ab-26-x'));
    assert.ok(!m2.test('fix/ab-25-26-x'));
  });

  test('claim_remove_failure_and_second_read_missing', () => {
    const p1 = makeProject({ deliveryExtra: baseDelivery() });
    try {
      const gh = makeFakeGh({ user: 'dev1', raceAssignee: 'dev2', removeFails: true });
      const r = runWorkOn(['26'], { cwd: p1.root, gh });
      assert.equal(r.code, 1);
      assert.equal(r.stdout, '');
      assert.match(r.stderr, /dev2/);
      assert.match(r.stderr, /still assigned|still there/i);
    } finally {
      p1.cleanup();
    }

    const p2 = makeProject({ deliveryExtra: baseDelivery() });
    try {
      const gh = makeFakeGh({ user: 'dev1', dropAssigneeAfterAdd: true });
      const r = runWorkOn(['26'], { cwd: p2.root, gh });
      assert.equal(r.code, 1);
      assert.equal(r.stdout, '');
      assert.match(r.stderr, /dev1/);
      assert.match(r.stderr, /not.*assigned|does not show/i);
    } finally {
      p2.cleanup();
    }
  });

  test('returning_another_clone_at_path_refused', () => {
    const p = makeProject({ deliveryExtra: baseDelivery() });
    try {
      const wt = path.join(path.dirname(p.root), 'project-26');
      git(p.tmp, 'clone', '-q', p.remote, wt);
      const beforeEntries = fs.readdirSync(wt).sort();
      const wtGitDir = path.resolve(wt, git(wt, 'rev-parse', '--git-dir').trim());

      const r = runWorkOn(['26'], { cwd: p.root });
      assert.equal(r.code, 1);
      assert.equal(r.stdout, '');
      assert.match(r.stderr, /not a worktree|another repository/i);
      assert.deepEqual(fs.readdirSync(wt).sort(), beforeEntries);
      assert.ok(!fs.existsSync(path.join(wtGitDir, 'fleet-env')));
    } finally {
      p.cleanup();
    }
  });

  test('returning_during_rebase_accepted', () => {
    for (const rebaseDirName of ['rebase-merge', 'rebase-apply']) {
      const p = makeProject({ deliveryExtra: baseDelivery() });
      try {
        const gh = makeFakeGh({ user: 'dev1' });
        const first = runWorkOn(['26', '--initials', 'ab'], { cwd: p.root, gh });
        assert.equal(first.code, 0, first.stderr);
        const wt = lastLine(first.stdout);
        const wtGitDir = path.resolve(wt, git(wt, 'rev-parse', '--git-dir').trim());
        const headCommit = git(wt, 'rev-parse', 'HEAD').trim();
        git(wt, 'checkout', '-q', '--detach', headCommit);
        const rebaseDir = path.join(wtGitDir, rebaseDirName);
        fs.mkdirSync(rebaseDir, { recursive: true });
        fs.writeFileSync(path.join(rebaseDir, 'head-name'), 'refs/heads/feature/ab-26-add-work-on-script\n');

        const second = runWorkOn(['26'], { cwd: p.root, gh });
        assert.equal(second.code, 0, second.stderr);
        assert.equal(realPath(lastLine(second.stdout)), realPath(wt));
      } finally {
        p.cleanup();
      }
    }
  });

  test('setup_incomplete_marker_reported_without_rerunning', () => {
    const p = makeProject({ deliveryExtra: baseDelivery() });
    try {
      const countFile = path.join(p.outside, 'setup-count');
      const countPathPosix = countFile.replace(/\\/g, '/');
      const cmd = `node -e "const fs=require('fs');const p='${countPathPosix}';const n=(fs.existsSync(p)?Number(fs.readFileSync(p,'utf8')):0)+1;fs.writeFileSync(p,String(n));process.exit(n===1?2:0)"`;
      fs.appendFileSync(path.join(p.root, 'delivery.yml'), `setup_command: ${cmd}\n`);
      p.git('add', 'delivery.yml');
      p.git('commit', '-q', '-m', 'flaky setup');
      p.git('push', '-q', 'origin', 'dev');

      const gh = makeFakeGh({ user: 'dev1' });
      const first = runWorkOn(['26'], { cwd: p.root, gh });
      assert.equal(first.code, 1);
      const wt = lastLine(first.stdout);
      assert.equal(fs.readFileSync(countFile, 'utf8'), '1');

      const wtGitDir = path.resolve(wt, git(wt, 'rev-parse', '--git-dir').trim());
      const markerPath = path.join(wtGitDir, 'fleet-setup-incomplete');
      assert.ok(fs.existsSync(markerPath), 'incomplete marker must stay after setup failure');

      const second = runWorkOn(['26'], { cwd: p.root, gh });
      assert.equal(second.code, 0, second.stderr);
      assert.equal(realPath(lastLine(second.stdout)), realPath(wt));
      assert.equal(fs.readFileSync(countFile, 'utf8'), '1', 'setup must not rerun on return');
      assert.match(second.stderr, /setup.*did not finish/i);
      assert.match(second.stderr, /fleet-env/);
      assert.ok(fs.existsSync(markerPath), 'marker must remain until user clears it');
    } finally {
      p.cleanup();
    }

    const pOk = makeProject({ deliveryExtra: baseDelivery('setup_command: node -e "process.exit(0)"') });
    try {
      const r = runWorkOn(['26'], { cwd: pOk.root });
      assert.equal(r.code, 0, r.stderr);
      const wt = lastLine(r.stdout);
      const wtGitDir = path.resolve(wt, git(wt, 'rev-parse', '--git-dir').trim());
      assert.ok(!fs.existsSync(path.join(wtGitDir, 'fleet-setup-incomplete')), 'marker must be removed on success');
    } finally {
      pOk.cleanup();
    }
  });

  test('small_items_labels_claim_prune_dubious_unpushed', () => {
    const pNormal = makeProject({ deliveryExtra: baseDelivery() });
    try {
      // Labels case-insensitive
      for (const [label, pattern] of [['Fleet', /fleet/i], ['NEEDS-DECISION', /needs-decision/i]]) {
        const gh = makeFakeGh({ labels: [label] });
        const r = runWorkOn(['26'], { cwd: pNormal.root, gh });
        assert.equal(r.code, 1, `expected refusal for label ${label}`);
        assert.equal(r.stdout, '');
        assert.match(r.stderr, pattern);
      }

      // Registered worktree whose folder is gone names git worktree prune
      const goneWt = path.join(path.dirname(pNormal.root), 'project-26');
      pNormal.git('worktree', 'add', '-q', '-b', 'feature/ab-26-gone', goneWt);
      fs.rmSync(goneWt, { recursive: true, force: true });
      const rPrune = runWorkOn(['26'], { cwd: pNormal.root });
      assert.equal(rPrune.code, 1);
      assert.match(rPrune.stderr, /git worktree prune/);

      // Clean up pruned worktree, then test unpushed local branch note
      pNormal.git('worktree', 'prune');
      const rNew = runWorkOn(['26', '--initials', 'cd'], { cwd: pNormal.root });
      assert.equal(rNew.code, 0, rNew.stderr);
      assert.match(rNew.stderr, /feature\/ab-26-gone/);

      // "Not a git repository" shows git's own message
      const notRepo = runWorkOn(['26'], { cwd: pNormal.outside });
      assert.equal(notRepo.code, 1);
      assert.match(notRepo.stderr, /not a git repository/i);
      assert.match(notRepo.stderr, /fatal:/i);
    } finally {
      pNormal.cleanup();
    }
  });

  test('folder_owned_by_another_user_refused', () => {
    const p = makeProject({ deliveryExtra: baseDelivery() });
    try {
      const gh = makeFakeGh({ user: 'dev1' });
      const first = runWorkOn(['26'], { cwd: p.root, gh });
      assert.equal(first.code, 0, first.stderr);
      const wt = lastLine(first.stdout);
      const stat = fs.statSync(wt);
      const second = runWorkOn(['26'], { cwd: p.root, gh, getUid: () => stat.uid + 1 });
      assert.equal(second.code, 1);
      assert.equal(second.stdout, '');
      assert.match(second.stderr, /another user/i);
    } finally {
      p.cleanup();
    }
  });

  test('branch_checked_out_elsewhere_refused', () => {
    const p = makeProject({ deliveryExtra: baseDelivery() });
    try {
      pushRemoteBranch(p, 'feature/zz-26-elsewhere');
      p.git('fetch', 'origin', 'refs/heads/feature/zz-26-elsewhere:refs/heads/feature/zz-26-elsewhere');
      const otherWt = path.join(p.tmp, 'other-wt');
      p.git('worktree', 'add', '-q', otherWt, 'feature/zz-26-elsewhere');

      const r = runWorkOn(['26'], { cwd: p.root });
      assert.equal(r.code, 1);
      assert.equal(r.stdout, '');
      assert.match(r.stderr, /already checked out/i);
      assert.ok(r.stderr.includes('other-wt'));
    } finally {
      p.cleanup();
    }
  });

  test('another_branch_in_story_worktree_refused', () => {
    const p = makeProject({ deliveryExtra: baseDelivery() });
    try {
      const wt = path.join(path.dirname(p.root), 'project-26');
      p.git('worktree', 'add', '-q', '-b', 'feature/ab-99-wrong-story', wt);

      const r = runWorkOn(['26'], { cwd: p.root });
      assert.equal(r.code, 1);
      assert.equal(r.stdout, '');
      assert.match(r.stderr, /another branch|feature\/ab-99-wrong-story/i);
    } finally {
      p.cleanup();
    }
  });

  test('branch_option_differs_from_existing_worktree_refused', () => {
    const p = makeProject({ deliveryExtra: baseDelivery() });
    try {
      const gh = makeFakeGh({ user: 'dev1' });
      const first = runWorkOn(['26', '--initials', 'ab'], { cwd: p.root, gh });
      assert.equal(first.code, 0, first.stderr);

      const second = runWorkOn(['26', '--branch', 'feature/zz-26-different'], { cwd: p.root, gh });
      assert.equal(second.code, 1);
      assert.equal(second.stdout, '');
      assert.match(second.stderr, /already checked out/i);
      assert.match(second.stderr, /feature\/zz-26-different/);
    } finally {
      p.cleanup();
    }
  });

  test('setup_does_not_rerun_on_return', () => {
    const p = makeProject({ deliveryExtra: baseDelivery() });
    try {
      const countFile = path.join(p.outside, 'run-count');
      const countPathPosix = countFile.replace(/\\/g, '/');
      const cmd = `node -e "const fs=require('fs');const p='${countPathPosix}';const n=(fs.existsSync(p)?Number(fs.readFileSync(p,'utf8')):0)+1;fs.writeFileSync(p,String(n))"`;
      fs.appendFileSync(path.join(p.root, 'delivery.yml'), `setup_command: ${cmd}\n`);
      p.git('add', 'delivery.yml');
      p.git('commit', '-q', '-m', 'counting setup');
      p.git('push', '-q', 'origin', 'dev');

      const gh = makeFakeGh({ user: 'dev1' });
      const first = runWorkOn(['26'], { cwd: p.root, gh });
      assert.equal(first.code, 0, first.stderr);
      assert.equal(fs.readFileSync(countFile, 'utf8'), '1');

      const second = runWorkOn(['26'], { cwd: p.root, gh });
      assert.equal(second.code, 0, second.stderr);
      assert.equal(fs.readFileSync(countFile, 'utf8'), '1', 'setup must not rerun on return');
    } finally {
      p.cleanup();
    }
  });

  test('rebase_in_another_worktree_refused_without_moving_branch', () => {
    const p = makeProject({ deliveryExtra: baseDelivery() });
    try {
      fs.writeFileSync(path.join(p.root, 'conflict.txt'), 'base\n');
      p.git('add', 'conflict.txt');
      p.git('commit', '-q', '-m', 'add conflict file');
      p.git('push', '-q', 'origin', 'dev');

      const other = pushRemoteBranch(p, 'feature/zz-26-rebase', 'conflict.txt', 'branch\n');
      p.git('fetch', 'origin', 'refs/heads/feature/zz-26-rebase:refs/heads/feature/zz-26-rebase');
      const origSha = p.git('rev-parse', 'refs/heads/feature/zz-26-rebase').trim();

      fs.writeFileSync(path.join(p.root, 'conflict.txt'), 'dev\n');
      p.git('add', 'conflict.txt');
      p.git('commit', '-q', '-m', 'conflicting dev change');
      p.git('push', '-q', 'origin', 'dev');

      fs.writeFileSync(path.join(other, 'extra.txt'), 'newer\n');
      git(other, 'add', 'extra.txt');
      git(other, 'commit', '-q', '-m', 'newer remote commit');
      git(other, 'push', '-q', 'origin', 'feature/zz-26-rebase');

      const rebaseWt = path.join(p.tmp, 'rebase-wt');
      p.git('worktree', 'add', '-q', rebaseWt, 'feature/zz-26-rebase');
      const startRebase = spawnSync('git', ['-C', rebaseWt, '-c', 'user.name=test', '-c', 'user.email=test@example.invalid', 'rebase', 'origin/dev'], { encoding: 'utf8' });
      assert.notEqual(startRebase.status, 0, 'rebase must stop with a conflict');

      const r = runWorkOn(['26'], { cwd: p.root });
      assert.equal(r.code, 1);
      assert.equal(r.stdout, '');
      assert.match(r.stderr, /already checked out at/i);
      assert.ok(r.stderr.includes('rebase-wt'), `stderr should name rebase worktree: ${r.stderr}`);
      assert.equal(
        p.git('rev-parse', 'refs/heads/feature/zz-26-rebase').trim(),
        origSha,
        'branch commit must not move while rebase is stopped',
      );

      fs.writeFileSync(path.join(rebaseWt, 'conflict.txt'), 'resolved\n');
      git(rebaseWt, 'add', 'conflict.txt');
      const cont = spawnSync(
        'git',
        ['-C', rebaseWt, '-c', 'user.name=test', '-c', 'user.email=test@example.invalid', '-c', 'core.editor=true', 'rebase', '--continue'],
        { encoding: 'utf8', env: { ...process.env, GIT_EDITOR: 'true' } },
      );
      assert.equal(cont.status, 0, cont.stderr);
      assert.equal(git(rebaseWt, 'branch', '--show-current').trim(), 'feature/zz-26-rebase');
    } finally {
      p.cleanup();
    }
  });

  test('deleted_worktree_behind_link_prints_prune_hint', () => {
    const p = makeProject({ deliveryExtra: baseDelivery() });
    const linkDir = fs.mkdtempSync(path.join(os.tmpdir(), 'workon-link-'));
    const link = path.join(linkDir, 'parent-link');
    try {
      const gh = makeFakeGh({ user: 'dev1' });
      fs.symlinkSync(path.dirname(p.root), link, 'junction');
      const linkedRoot = path.join(link, path.basename(p.root));

      const first = runWorkOn(['26'], { cwd: linkedRoot, gh });
      assert.equal(first.code, 0, first.stderr);
      const wt = lastLine(first.stdout);
      fs.rmSync(wt, { recursive: true, force: true });

      const second = runWorkOn(['26'], { cwd: linkedRoot, gh });
      assert.equal(second.code, 1);
      assert.equal(second.stdout, '');
      assert.match(second.stderr, /git worktree prune/);
    } finally {
      fs.rmSync(linkDir, { recursive: true, force: true, maxRetries: 5 });
      p.cleanup();
    }
  });

  test('new_branch_warns_about_unrecognised_pushed_branches_for_issue', () => {
    const p = makeProject({ deliveryExtra: baseDelivery() });
    try {
      pushRemoteBranch(p, 'feature/a_b-26-x', 'u1.txt', '1\n');
      pushRemoteBranch(p, 'feature/ab-26-fix/login', 'u2.txt', '2\n');
      pushRemoteBranch(p, 'feature/é-26-x', 'u3.txt', '3\n');
      pushRemoteBranch(p, 'feature/ab-126-x', 'other1.txt', '4\n');
      pushRemoteBranch(p, 'feature/ab-260-x', 'other2.txt', '5\n');

      const r = runWorkOn(['26', '--initials', 'ab'], { cwd: p.root });
      assert.equal(r.code, 0, r.stderr);
      const wt = lastLine(r.stdout);
      assert.equal(git(wt, 'branch', '--show-current').trim(), 'feature/ab-26-add-work-on-script');

      const noteLines = r.stderr
        .split(/\r?\n/)
        .filter((line) => line.includes('feature/a_b-26-x'));
      assert.equal(noteLines.length, 1, `expected one stderr line naming unrecognised branches: ${r.stderr}`);
      const noteLine = noteLines[0];
      assert.ok(noteLine.includes('feature/ab-26-fix/login'), `missing slash branch in note: ${noteLine}`);
      assert.ok(noteLine.includes('feature/é-26-x'), `missing non-ASCII branch in note: ${noteLine}`);
      assert.doesNotMatch(r.stderr, /feature\/ab-126-x/);
      assert.doesNotMatch(r.stderr, /feature\/ab-260-x/);
    } finally {
      p.cleanup();
    }
  });

  test('registered_worktree_replaced_by_another_clone_refused', () => {
    const p = makeProject({ deliveryExtra: baseDelivery() });
    try {
      const wt = path.join(path.dirname(p.root), 'project-26');
      p.git('worktree', 'add', '-q', '-b', 'feature/ab-26-registered', wt);
      fs.rmSync(wt, { recursive: true, force: true });

      git(p.tmp, 'clone', '-q', p.remote, wt);
      const beforeEntries = fs.readdirSync(wt).sort();
      const wtGitDir = path.resolve(wt, git(wt, 'rev-parse', '--git-dir').trim());
      const beforeGitEntries = fs.readdirSync(wtGitDir).sort();

      const r = runWorkOn(['26'], { cwd: p.root });
      assert.equal(r.code, 1);
      assert.equal(r.stdout, '');
      assert.match(r.stderr, /another repository/i);
      assert.deepEqual(fs.readdirSync(wt).sort(), beforeEntries);
      assert.deepEqual(fs.readdirSync(wtGitDir).sort(), beforeGitEntries);
      assert.ok(!fs.existsSync(path.join(wtGitDir, 'fleet-env')));
    } finally {
      p.cleanup();
    }
  });

  test('behind_branch_in_moved_rebase_worktree_refused_without_moving', () => {
    const p = makeProject({ deliveryExtra: baseDelivery() });
    try {
      fs.writeFileSync(path.join(p.root, 'conflict.txt'), 'base\n');
      p.git('add', 'conflict.txt');
      p.git('commit', '-q', '-m', 'add conflict file');
      p.git('push', '-q', 'origin', 'dev');

      const other = pushRemoteBranch(p, 'feature/zz-26-moved', 'conflict.txt', 'branch\n');
      p.git('fetch', 'origin', 'refs/heads/feature/zz-26-moved:refs/heads/feature/zz-26-moved');
      const origSha = p.git('rev-parse', 'refs/heads/feature/zz-26-moved').trim();

      fs.writeFileSync(path.join(p.root, 'conflict.txt'), 'dev\n');
      p.git('add', 'conflict.txt');
      p.git('commit', '-q', '-m', 'conflicting dev change');
      p.git('push', '-q', 'origin', 'dev');

      fs.writeFileSync(path.join(other, 'extra.txt'), 'newer\n');
      git(other, 'add', 'extra.txt');
      git(other, 'commit', '-q', '-m', 'newer remote commit');
      git(other, 'push', '-q', 'origin', 'feature/zz-26-moved');

      const rebaseWt = path.join(p.tmp, 'rebase-wt');
      const movedWt = path.join(p.tmp, 'rebase-wt-moved');
      p.git('worktree', 'add', '-q', rebaseWt, 'feature/zz-26-moved');
      const startRebase = spawnSync(
        'git',
        ['-C', rebaseWt, '-c', 'user.name=test', '-c', 'user.email=test@example.invalid', 'rebase', 'origin/dev'],
        { encoding: 'utf8' },
      );
      assert.notEqual(startRebase.status, 0, 'rebase must stop with a conflict');

      fs.renameSync(rebaseWt, movedWt);

      const r = runWorkOn(['26'], { cwd: p.root });
      assert.equal(r.code, 1);
      assert.equal(r.stdout, '');
      assert.equal(
        p.git('rev-parse', 'refs/heads/feature/zz-26-moved').trim(),
        origSha,
        'branch commit must not move when git refuses the worktree',
      );
      assert.ok(!fs.existsSync(path.join(path.dirname(p.root), 'project-26')));
    } finally {
      p.cleanup();
    }
  });

  test('ff_only_merge_runs_inside_new_worktree_and_failure_keeps_worktree', () => {
    const p = makeProject({ deliveryExtra: baseDelivery() });
    try {
      const other = pushRemoteBranch(p, 'feature/zz-26-ff', 'file.txt', 'v1\n');
      p.git('fetch', 'origin', 'refs/heads/feature/zz-26-ff:refs/heads/feature/zz-26-ff');
      fs.writeFileSync(path.join(other, 'file.txt'), 'v2\n');
      git(other, 'add', 'file.txt');
      git(other, 'commit', '-q', '-m', 'second commit');
      git(other, 'push', '-q', 'origin', 'feature/zz-26-ff');

      const gitCalls = [];
      const gh = makeFakeGh({ user: 'dev1' });
      const failMergeRun = (cmd, args, opts) => {
        if (cmd === 'gh') return gh.handle(args);
        if (cmd === 'tmux') return makeFakeTmux().handle(args);
        if (cmd === 'git') {
          gitCalls.push(args);
          if (args.includes('merge') && args.includes('--ff-only')) {
            return { status: 1, stdout: '', stderr: 'fatal: Not possible to fast-forward, aborting.\n' };
          }
        }
        return spawnSync(cmd, args, { encoding: 'utf8', shell: false, ...opts });
      };

      const r = runWorkOn(['26'], { cwd: p.root, gh, run: failMergeRun });
      assert.equal(r.code, 1);
      const wt = path.join(path.dirname(p.root), 'project-26');
      assert.ok(fs.existsSync(wt), 'worktree must be kept when merge fails');
      assert.match(r.stderr, /fast-forward|merge/i);
      assert.ok(!gitCalls.some((a) => a.includes('update-ref')), 'must not use update-ref before worktree add');
      const addIdx = gitCalls.findIndex((a) => a.includes('worktree') && a.includes('add'));
      const mergeIdx = gitCalls.findIndex((a) => a.includes('merge') && a.includes('--ff-only'));
      assert.ok(addIdx >= 0 && mergeIdx > addIdx, 'merge --ff-only must run after worktree add');
      assert.ok(gitCalls[mergeIdx].includes('refs/remotes/origin/feature/zz-26-ff'));
    } finally {
      p.cleanup();
    }
  });

  test('returning_during_bisect_accepted', () => {
    const p = makeProject({ deliveryExtra: baseDelivery() });
    try {
      const gh = makeFakeGh({ user: 'dev1' });
      const first = runWorkOn(['26', '--initials', 'ab'], { cwd: p.root, gh });
      assert.equal(first.code, 0, first.stderr);
      const wt = lastLine(first.stdout);
      const c1 = git(wt, 'rev-parse', 'HEAD').trim();
      fs.writeFileSync(path.join(wt, 'b1.txt'), '1\n');
      git(wt, 'add', 'b1.txt');
      git(wt, 'commit', '-q', '-m', 'bisect 1');
      fs.writeFileSync(path.join(wt, 'b2.txt'), '2\n');
      git(wt, 'add', 'b2.txt');
      git(wt, 'commit', '-q', '-m', 'bisect 2');

      git(wt, 'bisect', 'start', 'HEAD', c1);
      const wtGitDir = path.resolve(wt, git(wt, 'rev-parse', '--git-dir').trim());
      assert.equal(
        fs.readFileSync(path.join(wtGitDir, 'BISECT_START'), 'utf8').trim(),
        'feature/ab-26-add-work-on-script',
      );

      const second = runWorkOn(['26'], { cwd: p.root, gh });
      assert.equal(second.code, 0, second.stderr);
      assert.equal(realPath(lastLine(second.stdout)), realPath(wt));
    } finally {
      p.cleanup();
    }
  });

  test('branch_in_other_worktree_update_refs_refused', (t) => {
    const verOut = spawnSync('git', ['--version'], { encoding: 'utf8' }).stdout || '';
    const verMatch = /(\d+)\.(\d+)/.exec(verOut);
    if (!verMatch || Number(verMatch[1]) < 2 || (Number(verMatch[1]) === 2 && Number(verMatch[2]) < 38)) {
      t.skip(`installed git (${verOut.trim()}) has no rebase --update-refs (needs 2.38+)`);
      return;
    }

    const p = makeProject({ deliveryExtra: baseDelivery() });
    try {
      fs.writeFileSync(path.join(p.root, 'conflict.txt'), 'base\n');
      p.git('add', 'conflict.txt');
      p.git('commit', '-q', '-m', 'base conflict file');
      p.git('push', '-q', 'origin', 'dev');

      const other = pushRemoteBranch(p, 'feature/zz-26-mid', 'mid.txt', 'mid\n');
      p.git('fetch', 'origin', 'refs/heads/feature/zz-26-mid:refs/heads/feature/zz-26-mid');
      const midSha = p.git('rev-parse', 'refs/heads/feature/zz-26-mid').trim();

      git(other, 'checkout', '-q', '-b', 'feature/top-stack');
      fs.writeFileSync(path.join(other, 'conflict.txt'), 'top\n');
      git(other, 'add', 'conflict.txt');
      git(other, 'commit', '-q', '-m', 'top conflict commit');
      git(other, 'push', '-q', 'origin', 'feature/top-stack');
      p.git('fetch', 'origin', 'refs/heads/feature/top-stack:refs/heads/feature/top-stack');

      fs.writeFileSync(path.join(p.root, 'conflict.txt'), 'dev\n');
      p.git('add', 'conflict.txt');
      p.git('commit', '-q', '-m', 'dev conflict commit');
      p.git('push', '-q', 'origin', 'dev');

      const rebaseWt = path.join(p.tmp, 'update-refs-wt');
      p.git('worktree', 'add', '-q', rebaseWt, 'feature/top-stack');
      const startRebase = spawnSync(
        'git',
        [
          '-C', rebaseWt,
          '-c', 'user.name=test',
          '-c', 'user.email=test@example.invalid',
          'rebase', '--update-refs', 'origin/dev',
        ],
        { encoding: 'utf8' },
      );
      assert.notEqual(startRebase.status, 0, 'rebase --update-refs must stop with a conflict');

      const rebaseWtGitDir = path.resolve(rebaseWt, git(rebaseWt, 'rev-parse', '--git-dir').trim());
      const updateRefsFile = path.join(rebaseWtGitDir, 'rebase-merge', 'update-refs');
      assert.ok(fs.existsSync(updateRefsFile), 'git should have written rebase-merge/update-refs');

      const r = runWorkOn(['26'], { cwd: p.root });
      assert.equal(r.code, 1);
      assert.equal(r.stdout, '');
      assert.match(r.stderr, /already checked out at/i);
      assert.ok(r.stderr.includes('update-refs-wt'), `stderr should name rebase worktree: ${r.stderr}`);
      assert.equal(p.git('rev-parse', 'refs/heads/feature/zz-26-mid').trim(), midSha);
    } finally {
      p.cleanup();
    }
  });

  test('failed_ff_merge_keeps_upstream_and_marker_and_return_warns', () => {
    const p = makeProject({ deliveryExtra: baseDelivery() });
    try {
      const ranFile = path.join(p.outside, 'setup-ran');
      const ranPathPosix = ranFile.replace(/\\/g, '/');
      fs.appendFileSync(
        path.join(p.root, 'delivery.yml'),
        `setup_command: node -e "require('fs').writeFileSync('${ranPathPosix}', 'yes')"\n`,
      );
      p.git('add', 'delivery.yml');
      p.git('commit', '-q', '-m', 'add setup_command');
      p.git('push', '-q', 'origin', 'dev');

      const other = pushRemoteBranch(p, 'feature/zz-26-behind', 'file.txt', 'v1\n');
      p.git('fetch', 'origin', 'refs/heads/feature/zz-26-behind:refs/heads/feature/zz-26-behind');
      const behindSha = p.git('rev-parse', 'refs/heads/feature/zz-26-behind').trim();

      fs.writeFileSync(path.join(other, 'file.txt'), 'v2\n');
      git(other, 'add', 'file.txt');
      git(other, 'commit', '-q', '-m', 'unsigned remote commit');
      git(other, 'push', '-q', 'origin', 'feature/zz-26-behind');

      p.git('config', 'merge.verifySignatures', 'true');

      const gh = makeFakeGh({ user: 'dev1' });
      const first = runWorkOn(['26'], { cwd: p.root, gh });
      assert.equal(first.code, 1, first.stderr);
      const wt = path.join(path.dirname(p.root), 'project-26');
      assert.ok(fs.existsSync(wt), 'worktree must be kept');
      assert.equal(git(wt, 'rev-parse', 'HEAD').trim(), behindSha);
      assert.equal(git(wt, 'config', '--get', 'branch.feature/zz-26-behind.remote').trim(), 'origin');
      assert.equal(git(wt, 'config', '--get', 'branch.feature/zz-26-behind.merge').trim(), 'refs/heads/feature/zz-26-behind');
      const wtGitDir = path.resolve(wt, git(wt, 'rev-parse', '--git-dir').trim());
      const markerPath = path.join(wtGitDir, 'fleet-setup-incomplete');
      assert.ok(fs.existsSync(markerPath), 'setup marker must be written before merge');
      assert.ok(!fs.existsSync(ranFile), 'setup_command must not run when merge fails');
      assert.match(first.stderr, /fast-forward/i);

      const second = runWorkOn(['26'], { cwd: p.root, gh });
      assert.equal(second.code, 0, second.stderr);
      assert.equal(realPath(lastLine(second.stdout)), realPath(wt));
      assert.equal(git(wt, 'rev-parse', 'HEAD').trim(), behindSha, 'HEAD must stay unchanged on return');
      assert.match(second.stderr, /setup_command did not finish/i);
      const behindLines = second.stderr.split(/\r?\n/).filter((l) => /behind origin/i.test(l));
      assert.equal(behindLines.length, 1, `expected one behind-origin line: ${second.stderr}`);
      assert.ok(
        behindLines[0].includes('git merge --ff-only origin/feature/zz-26-behind'),
        `missing ff-only command in note: ${behindLines[0]}`,
      );
      assert.ok(fs.existsSync(markerPath), 'setup marker must remain');
      assert.ok(!fs.existsSync(ranFile), 'setup_command must not rerun on return');
    } finally {
      p.cleanup();
    }
  });

  test('returning_level_or_ahead_prints_no_behind_note', () => {
    const p = makeProject({ deliveryExtra: baseDelivery() });
    try {
      pushRemoteBranch(p, 'feature/zz-26-level', 'file.txt', 'v1\n');
      const gh = makeFakeGh({ user: 'dev1' });

      const first = runWorkOn(['26'], { cwd: p.root, gh });
      assert.equal(first.code, 0, first.stderr);
      const wt = lastLine(first.stdout);

      const levelReturn = runWorkOn(['26'], { cwd: p.root, gh });
      assert.equal(levelReturn.code, 0, levelReturn.stderr);
      assert.doesNotMatch(levelReturn.stderr, /behind origin/i);

      fs.writeFileSync(path.join(wt, 'ahead.txt'), 'local\n');
      git(wt, 'add', 'ahead.txt');
      git(wt, 'commit', '-q', '-m', 'local ahead commit');

      const aheadReturn = runWorkOn(['26'], { cwd: p.root, gh });
      assert.equal(aheadReturn.code, 0, aheadReturn.stderr);
      assert.doesNotMatch(aheadReturn.stderr, /behind origin/i);
    } finally {
      p.cleanup();
    }
  });
});
