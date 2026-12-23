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
        const login = args[remIdx + 1];
        state.issue.assignees = state.issue.assignees.filter((a) => a.login !== login);
      }
      return { status: 0, stdout: '', stderr: '' };
    }
    return { status: 1, stdout: '', stderr: `fake gh: unexpected args: ${args.join(' ')}\n` };
  }

  return { state, handle };
}

function makeFakeTmux({ missing = false } = {}) {
  const calls = [];
  function handle(args) {
    if (missing) {
      const err = new Error('spawn tmux ENOENT');
      err.code = 'ENOENT';
      return { status: null, stdout: '', stderr: '', error: err };
    }
    calls.push(args);
    return { status: 0, stdout: '', stderr: '' };
  }
  return { calls, handle };
}

function makeRunner({ gh, tmux }) {
  return (cmd, args, opts) => {
    if (cmd === 'gh') return gh.handle(args);
    if (cmd === 'tmux') return tmux.handle(args);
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
}

function runWorkOn(args, { cwd, gh, tmux, env, getUid } = {}) {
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
    run: makeRunner({ gh: usedGh, tmux: usedTmux }),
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

  test('common_repository', () => {
    const p = makeProject({ deliveryExtra: baseDelivery('work_modes: server-common') });
    try {
      p.git('add', 'delivery.yml');
      p.git('commit', '-q', '-m', 'allow server-common');
      p.git('push', '-q', 'origin', 'dev');
      const commonDir = path.join(p.tmp, 'shared');
      fs.mkdirSync(commonDir);
      const commonRepo = path.join(commonDir, 'demo.git');
      git(commonDir, 'clone', '-q', '--bare', p.remote, commonRepo);

      const r = runWorkOn(['26', '--common', commonRepo, '--initials', 'ab'], { cwd: p.tmp });
      assert.equal(r.code, 0, r.stderr);
      const expectedWt = path.join(commonDir, 'demo-26');
      assert.equal(r.stdout.trim(), expectedWt);
      assert.ok(fs.existsSync(expectedWt));
      assert.equal(git(expectedWt, 'branch', '--show-current').trim(), 'feature/ab-26-add-work-on-script');
    } finally {
      p.cleanup();
    }
  });

  test('work_mode_not_allowed', () => {
    const p = makeProject({ deliveryExtra: baseDelivery('work_modes: server-common') });
    try {
      const r = runWorkOn(['26'], { cwd: p.root });
      assert.equal(r.code, 1);
      assert.equal(r.stdout, '');
      assert.match(r.stderr, /server-user|local/);
    } finally {
      p.cleanup();
    }

    const p2 = makeProject({ deliveryExtra: baseDelivery('work_modes: local') });
    try {
      p2.git('add', 'delivery.yml');
      p2.git('commit', '-q', '-m', 'local only');
      p2.git('push', '-q', 'origin', 'dev');
      const commonRepo = path.join(p2.tmp, 'only-common.git');
      git(p2.tmp, 'clone', '-q', '--bare', p2.remote, commonRepo);
      const r2 = runWorkOn(['26', '--common', commonRepo], { cwd: p2.tmp });
      assert.equal(r2.code, 1);
      assert.equal(r2.stdout, '');
      assert.match(r2.stderr, /server-common/);
    } finally {
      p2.cleanup();
    }
  });

  test('attach_uses_tmux', () => {
    const p = makeProject({ deliveryExtra: baseDelivery() });
    try {
      const tmux = makeFakeTmux();
      const r = runWorkOn(['26', '--attach'], { cwd: p.root, tmux });
      assert.equal(r.code, 0, r.stderr);
      const wt = lastLine(r.stdout);
      assert.equal(tmux.calls.length, 1);
      const args = tmux.calls[0];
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
      assert.equal(tmux.calls.length, 2);
      assert.deepEqual(tmux.calls[0], tmux.calls[1]);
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
});
