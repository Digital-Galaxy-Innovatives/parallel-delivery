'use strict';
// Every gh and git call. Programs are started with an argument array, never through a shell.
const fs = require('node:fs');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const REPO = 'repos/{owner}/{repo}';

function read(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

// How to start a program by name. On Windows an npm command is a .cmd or sh shim, which only a shell could run:
// its script is read out of it and started with node instead.
function command(name) {
  if (process.platform !== 'win32') return [name];
  for (const dir of (process.env.PATH || '').split(path.delimiter).filter(Boolean)) {
    for (const ext of ['.exe', '.com']) if (fs.existsSync(path.join(dir, name + ext))) return [path.join(dir, name + ext)];
    const cmd = path.join(dir, `${name}.cmd`);
    const sh = path.join(dir, name);
    let target = null;
    if (fs.existsSync(cmd)) {
      const found = [...read(cmd).matchAll(/"%(?:~dp0|dp0%)\\?([^"%]+\.(?:exe|js|cjs|mjs))"/g)].map((m) => m[1])
        .filter((f) => path.win32.basename(f).toLowerCase() !== 'node.exe').pop();
      if (found) target = path.join(dir, found);
    }
    if (!target && fs.existsSync(sh) && fs.statSync(sh).isFile()) {
      target = /^#!.*[\s\S]*?\bnode"?\s+"([A-Za-z]:[^"$]+\.(?:js|cjs|mjs))"/.exec(read(sh))?.[1] ?? null;
    }
    if (target) return target.endsWith('.exe') ? [target] : [process.execPath, target];
    if (fs.existsSync(cmd)) throw new Error(`Cannot start ${name} without a shell: ${cmd} is not a shim this reads.`);
  }
  return [name];
}

function run(name, args, opts = {}) {
  const [cmd, ...first] = command(name);
  const r = spawnSync(cmd, [...first, ...args], { encoding: 'utf8', stdio: [opts.input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'], timeout: 120000,
    maxBuffer: 64 * 1024 * 1024, windowsHide: true, ...opts });
  return { code: r.error ? null : r.status, stdout: r.stdout || '', stderr: r.error ? r.error.message : r.stderr || '' };
}

function killTree(child) {
  if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
  else {
    try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
  }
}

// As run, for what may hang: the whole process tree is stopped at the time limit.
function runLong(argv, { cwd, env = process.env, timeoutMs }) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(argv[0], argv.slice(1), { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32', windowsHide: true });
    } catch (e) {
      resolve({ code: null, stdout: '', error: e.code || 'could not start' });
      return;
    }
    let stdout = '';
    let timedOut = false;
    child.stdout.setEncoding('utf8').on('data', (d) => { if (stdout.length < 8e6) stdout += d; });
    child.stderr.resume();
    const timer = setTimeout(() => { timedOut = true; killTree(child); }, timeoutMs);
    child.once('error', (e) => { clearTimeout(timer); resolve({ code: null, stdout, error: e.code || 'could not start' }); });
    child.once('close', (code) => { clearTimeout(timer); resolve({ code: timedOut ? null : code, stdout, timedOut }); });
  });
}

function connect(root) {
  function call(name, args, input) {
    const r = run(name, args, { cwd: root, input });
    if (r.code !== 0) {
      const error = new Error(`${name} ${args.slice(0, 2).join(' ')} failed: ${(r.stderr.trim().split('\n')[0] || 'no answer').slice(0, 200)}`);
      throw Object.assign(error, { stderr: r.stderr });
    }
    return r.stdout;
  }
  const json = (args) => JSON.parse(call('gh', args) || 'null');
  const pages = (url) => json(['api', '--paginate', '--slurp', url]).flat();
  const fields = (pairs) => pairs.flatMap(([k, v]) => ['-f', `${k}=${v}`]);
  const send = (method, url, pairs = []) => json(['api', '-X', method, url, ...fields(pairs)]);
  // Text goes on standard input: a long one does not fit on a command line.
  const post = (method, url, body) => JSON.parse(call('gh', ['api', '-X', method, url, '--input', '-'], JSON.stringify(body)) || 'null');
  const git = (...args) => call('git', ['-c', 'core.quotepath=off', ...args]);
  const gitFile = (name) => path.join(path.resolve(root, git('rev-parse', '--git-common-dir').trim()), name);
  const PR_FIELDS = 'number,headRefName,headRefOid,baseRefName,body,mergeable,isDraft,isCrossRepository,createdAt,statusCheckRollup';

  return {
    me: () => json(['api', 'user']).login,
    // What an account may do here: admin, write, read or none. GitHub tells it only to an account that can push itself.
    permission: (login) => json(['api', `${REPO}/collaborators/${login}/permission`]).permission,
    openIssues: () => pages(`${REPO}/issues?state=open&per_page=100`),
    comments: (n) => pages(`${REPO}/issues/${n}/comments?per_page=100`),
    issue: (n) => json(['api', `${REPO}/issues/${n}`]),
    openPrs: () => json(['pr', 'list', '--state', 'open', '--limit', '200', '--json', PR_FIELDS]),
    mergedPrs: (base) => json(['pr', 'list', '--state', 'merged', '--base', base, '--limit', '100', '--json', 'number,headRefName,body,mergedAt']),
    // Every workflow_dispatch run made since the given time, and every one still going however old, each once. Not
    // GitHub's own filter for the event: a filtered list stops at 1000 runs. The lists by status are short.
    jobRuns: (since) => {
      const list = (query) => json(['api', `${REPO}/actions/runs?${query}`]).workflow_runs;
      // In the order a run moves through them, so one that moves on between two calls is still seen.
      const runs = ['requested', 'waiting', 'pending', 'queued', 'in_progress'].flatMap((status) => list(`status=${status}&per_page=100`));
      for (let page = 1; ; page++) {
        const batch = list(`per_page=100&page=${page}`);
        runs.push(...batch);
        if (batch.length < 100 || Date.parse(batch[batch.length - 1].created_at) < since) break;
      }
      // By id, the list by time last: it was read last, so it knows best how a run stands.
      return [...new Map(runs.filter((r) => r.event === 'workflow_dispatch').map((r) => [r.id, r])).values()];
    },
    headRuns: (sha) => json(['api', `${REPO}/actions/runs?head_sha=${sha}&per_page=100`]).workflow_runs,

    fetch: () => git('fetch', '-q', '--prune', 'origin'),
    // deploy_command may build from this checkout, so it must stand at the commit being deployed. Brings the working
    // branch up to it; returns why the checkout is not there, or null.
    catchUp: (branch, sha) => {
      const on = git('branch', '--show-current').trim();
      if (on === branch) run('git', ['merge', '-q', '--ff-only', sha], { cwd: root });
      const head = git('rev-parse', 'HEAD').trim();
      return head === sha ? null : `the checkout is ${on ? `on ${on}` : 'detached'} at ${head.slice(0, 7)}, not at ${sha.slice(0, 7)}`;
    },
    head: (branch) => git('rev-parse', '--verify', `refs/remotes/origin/${branch}`).trim(),
    remoteBranches: () => git('for-each-ref', 'refs/remotes/origin', '--format=%(refname:strip=3)').split('\n').filter((b) => b && b !== 'HEAD'),
    changedFiles: (base, branch) => git('diff', '--name-only', '-z', `origin/${base}...origin/${branch}`).split('\0').filter(Boolean),
    lockFile: () => gitFile('parallel-delivery-check.lock'),
    passLockFile: () => gitFile('parallel-delivery-fleet-pass.lock'),

    createIssue: (title, body) => post('POST', `${REPO}/issues`, { title, body }).number,
    comment: (n, body) => post('POST', `${REPO}/issues/${n}/comments`, { body }).id,
    editComment: (id, body) => post('PATCH', `${REPO}/issues/comments/${id}`, { body }),
    addLabels: (n, labels) => send('POST', `${REPO}/issues/${n}/labels`, labels.map((l) => ['labels[]', l])),
    // Removing a label that is not there is an error to GitHub and nothing to the pass.
    removeLabel: (n, label) => {
      try {
        send('DELETE', `${REPO}/issues/${n}/labels/${label}`);
      } catch (e) {
        if (!e.stderr?.includes('HTTP 404')) throw e;
      }
    },
    assign: (n, login) => send('POST', `${REPO}/issues/${n}/assignees`, [['assignees[]', login]]),
    unassign: (n, login) => send('DELETE', `${REPO}/issues/${n}/assignees`, [['assignees[]', login]]),
    closePr: (n) => call('gh', ['pr', 'close', String(n)]),
    deleteBranch: (branch) => send('DELETE', `${REPO}/git/refs/heads/${branch}`),
    startWorkflow: (file, inputs) => call('gh', ['workflow', 'run', file, ...fields(Object.entries(inputs))]),
    cancelRun: (id) => call('gh', ['run', 'cancel', String(id)]),
  };
}

module.exports = { connect, command, run, runLong };
