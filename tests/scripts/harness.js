'use strict';
// Runs wait-and-merge (bash and PowerShell) against a throwaway git project, with a fake gh that answers from rules.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const scripts = path.resolve(__dirname, '../../skill/parallel-delivery/scripts');
const posix = (p) => p.replace(/\\/g, '/');

// No stdin, and a time limit, so a command that waits for input fails the test instead of hanging the run.
function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 120000, ...opts });
  if (r.error) throw new Error(`${cmd} ${args.join(' ')}: ${r.error.message}`);
  return r;
}
function git(cwd, ...args) {
  const r = run('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', ...args], { cwd });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
  return r.stdout;
}

// On Windows, "bash" on PATH is often WSL's: use the bash that ships with Git for Windows.
function findBash() {
  if (process.env.HARNESS_BASH) return process.env.HARNESS_BASH;
  // The full path: a test may put a fake bash first on PATH, and the fake must not find itself.
  if (process.platform !== 'win32') return run('sh', ['-c', 'command -v bash']).stdout.trim();
  // git.exe sits in <Git>\cmd or <Git>\mingw64\bin; bash.exe in <Git>\bin.
  for (const gitExe of run('where', ['git']).stdout.split(/\r?\n/).filter(Boolean)) {
    for (let dir = path.dirname(gitExe), i = 0; i < 3; i++, dir = path.dirname(dir)) {
      const bash = path.join(dir, 'bin', 'bash.exe');
      if (fs.existsSync(bash)) return bash;
    }
  }
  throw new Error('No Git for Windows bash found next to git: set HARNESS_BASH.');
}

function makeProject({ deliveryExtra = '', checkCommand = 'node check.js', dirName = 'project' } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wam-'));
  const remote = path.join(tmp, 'remote.git');
  const root = path.join(tmp, dirName);
  const outside = path.join(tmp, 'outside');
  fs.mkdirSync(root);
  fs.mkdirSync(outside);
  git(tmp, 'init', '-q', '--bare', '-b', 'dev', remote);
  git(root, 'init', '-q', '-b', 'dev');
  const o = JSON.stringify(posix(outside));
  const files = {
    'delivery.yml': [
      'project: Test',
      'working_branch: dev',
      'release_branch: main',
      'release_branch_by: product owner',
      'merge_working_branch_by: coordinator',
      `check_command: ${checkCommand}`,
      'deploy_command: node deploy.js',
      'health_url:',
      deliveryExtra,
      '',
    ].join('\n'),
    'check.js': `const fs = require('fs'); const o = ${o};\n` +
      `fs.appendFileSync(o + '/check-log', fs.existsSync('merged.txt') ? 'ran on merged\\n' : 'ran\\n');\n` +
      `const f = o + '/check-exit'; process.exit(fs.existsSync(f) ? Number(fs.readFileSync(f, 'utf8')) : 0);\n`,
    'deploy.js': `require('fs').appendFileSync(${o} + '/deploy-log', 'deployed\\n');\n`,
    'README.md': '# Test\n',
  };
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(root, name), text);
  git(root, 'add', '.');
  git(root, 'commit', '-q', '-m', 'start');
  git(root, 'remote', 'add', 'origin', remote);
  git(root, 'push', '-q', '-u', 'origin', 'dev');
  return {
    tmp,
    root,
    remote,
    outside,
    git: (...args) => git(root, ...args),
    read: (name) => (fs.existsSync(path.join(outside, name)) ? fs.readFileSync(path.join(outside, name), 'utf8') : ''),
    write: (name, text) => fs.writeFileSync(path.join(outside, name), text),
    // Another clone pushes a commit to the remote's dev, as a merge on GitHub would.
    advanceRemote: (file) => {
      const other = fs.mkdtempSync(path.join(tmp, 'other-'));
      git(tmp, 'clone', '-q', '-b', 'dev', remote, other);
      fs.writeFileSync(path.join(other, file), 'x\n');
      git(other, 'add', file);
      git(other, 'commit', '-q', '-m', `add ${file}`);
      git(other, 'push', '-q', 'origin', 'dev');
    },
    cleanup: () => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 }),
  };
}

// A fake command: <bin>/<name>.js, run through a sh wrapper (bash) and a .ps1 wrapper (PowerShell).
function fakeTool(bin, name, js) {
  const file = path.join(bin, `${name}.js`);
  fs.writeFileSync(file, js);
  fs.writeFileSync(path.join(bin, name), `#!/bin/sh\nexec node "${posix(file)}" "$@"\n`, { mode: 0o755 });
  // Splatted to a native exe, an array argument (an unquoted state,baseRefName) becomes separate arguments: do the
  // same, so a script that relies on it fails here as it would against the real tool.
  fs.writeFileSync(path.join(bin, `${name}.ps1`),
    `$flat = @(foreach ($a in $args) { foreach ($x in @($a)) { "$x" } })\n` +
    `& node "${file}" @flat\nexit $LASTEXITCODE\n`);
  return file;
}

// The fake gh: logs each call to <outside>/gh-log and answers with the first rule whose regex matches the joined args.
function fakeGh(outside, rules) {
  const bin = fs.mkdtempSync(path.join(outside, 'bin-'));
  fs.writeFileSync(path.join(outside, 'gh-rules.json'),
    JSON.stringify(rules.map((r) => ({ source: r.match.source, flags: r.match.flags, out: r.out ?? '', code: r.code ?? 0 }))));
  // A rule's out may be a list: successive calls get its answers in turn, and the last one repeats.
  fakeTool(bin, 'gh', `const fs = require('fs'); const o = ${JSON.stringify(posix(outside))};
const line = process.argv.slice(2).join(' ');
fs.appendFileSync(o + '/gh-log', line + '\\n');
const rules = JSON.parse(fs.readFileSync(o + '/gh-rules.json', 'utf8'));
const i = rules.findIndex((r) => new RegExp(r.source, r.flags).test(line));
if (i < 0) { process.stderr.write('fake gh: no rule for: ' + line + '\\n'); process.exit(1); }
const rule = rules[i];
let out = rule.out;
if (Array.isArray(out)) {
  const f = o + '/gh-calls-' + i; const n = fs.existsSync(f) ? Number(fs.readFileSync(f, 'utf8')) : 0;
  fs.writeFileSync(f, String(n + 1)); out = out[Math.min(n, out.length - 1)];
}
if (out) process.stdout.write(out.endsWith('\\n') ? out : out + '\\n');
process.exit(rule.code);
`);
  return bin;
}

const AGENT_JS = String.raw`const fs = require('fs'); const cp = require('child_process');
const [o, tool, beh, ghJs] = JSON.parse(process.env.FAKE_AGENT || 'null') || __CFG__;
const args = process.argv.slice(2); const line = args.join(' ');
if (args[0] === '--version') {
  if (beh === 'versionhang') { setInterval(() => {}, 1000); return; }
  console.log(tool + ' 9.9.9'); process.exit(0);
}
if (tool === 'agy' && args[0] === 'login' && args[1] === '--status') {
  if (beh === 'signedout') { console.log('Not logged in'); process.exit(1); }
  console.log('Logged in'); process.exit(0);
}
if (tool === 'agy' && args[0] === 'models') {
  if (beh === 'modelsfail') { console.error('could not read models'); process.exit(1); }
  if (beh === 'modelsempty') { process.exit(0); }
  if (beh === 'modelswarn') { console.error('warning: something on stderr'); process.exit(0); }
  if (beh === 'modelsokwarn') { console.error('warning: something on stderr'); }
  console.log('agy-test\tTest model\nagy-other\tOther model');
  process.exit(0);
}
if (/^(auth status|login status|providers list)/.test(line)) {
  if (beh === 'signedout') { console.log('Not logged in'); process.exit(1); }
  console.log(tool === 'claude' ? JSON.stringify({ loggedIn: true }, null, 2) : 'Logged in'); process.exit(0);
}
fs.appendFileSync(o + '/' + tool + '-log', JSON.stringify(args) + String.fromCharCode(10));
fs.writeFileSync(o + '/' + tool + '-pid', String(process.pid));
const prompt = args[args.length - 1] || '';
const git = (...a) => cp.execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...a], { encoding: 'utf8' });
switch (beh) {
  case 'modelsfail':
  case 'modelsempty':
  case 'modelswarn':
  case 'modelsokwarn':
  case 'ok': {
    const branch = /HEAD:refs\/heads\/([^\x60\s]+)/.exec(prompt)[1];
    git('status', '--short');
    fs.writeFileSync('preflight-probe.txt', 'OK');
    git('add', 'preflight-probe.txt'); git('commit', '-q', '-m', 'preflight probe');
    git('ls-remote', 'origin');
    cp.execFileSync(process.execPath, [ghJs, 'auth', 'status']);
    git('push', '--dry-run', '-q', 'origin', 'HEAD:refs/heads/' + branch);
    console.log('PREFLIGHT-OK'); process.exit(0);
  }
  case 'sandbox': console.log('exec error: CreateProcessAsUserW failed: 5 (Access is denied.)'); process.exit(1);
  case 'network':
    console.log("fatal: unable to access 'https://github.com/x/y/': Could not resolve host: github.com");
    console.log('PREFLIGHT-FAILED git ls-remote origin'); process.exit(0);
  case 'credits': console.log("ERROR: You've hit your usage limit. Try again later."); process.exit(1);
  case 'model': console.log("ERROR: The model 'gpt-test' does not exist or you do not have access to it."); process.exit(1);
  case 'lazy': console.log('PREFLIGHT-OK'); process.exit(0);
  case 'token': console.log('request failed: token ghp_' + 'a'.repeat(36) + ' rejected'); process.exit(1);
  // The texts below are what the real tools printed in the pre-flight runs of 7 December 2026.
  case 'approval':
    console.log('PREFLIGHT-FAILED');
    console.log('The commit step failed because \x60git add preflight-probe.txt\x60 needs approval in this session, and the run stopped there: "This command requires approval".');
    process.exit(0);
  case 'gitdir':
    console.log('PREFLIGHT-FAILED');
    console.log('- \x60git add\x60: Permission denied creating the worktree \x60index.lock\x60. The escalation request failed.');
    console.log('- \x60git ls-remote origin\x60 and \x60git push --dry-run\x60: Could not connect to \x60github.com:443\x60 through proxy \x60127.0.0.1\x60.');
    process.exit(0);
  case 'proxy':
    console.log('PREFLIGHT-FAILED');
    console.log('- \x60git ls-remote origin\x60: Could not connect to \x60github.com:443\x60 through proxy \x60127.0.0.1\x60.');
    process.exit(0);
  case 'noisy': {
    // Ordinary output that names no cause: ref hashes holding 401 and 429, a branch named credit-limit, gh signed out.
    const h = (s) => (s + '0'.repeat(40)).slice(0, 40);
    console.log(h('b1f3a401c9e2d') + '\trefs/heads/dev');
    console.log(h('3a429bc') + '\trefs/heads/feature/credit-limit');
    console.log('You are not logged into any GitHub hosts. To log in, run: gh auth login');
    console.log('PREFLIGHT-FAILED gh auth status');
    process.exit(0);
  }
  case 'ansi': console.log('\x1b[31mGemini CLI is not running in a trusted directory.\x1b[0m'); process.exit(1);
  case 'ghsignin':
    console.log('github.com');
    console.log('  X Failed to log in to github.com account someone (keyring)');
    console.log('  - The token in the keyring is invalid.');
    console.log('PREFLIGHT-FAILED gh auth status');
    process.exit(0);
  case 'hang': {
    const child = cp.spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    fs.writeFileSync(o + '/' + tool + '-childpid', String(child.pid));
    setInterval(() => {}, 1000); break;
  }
  default: console.log('fake agent: unknown behaviour ' + beh); process.exit(2);
}
`;

// A fake agent tool on PATH. behaviour: ok | sandbox | network | signedout | credits | model | hang | lazy | token |
// approval | gitdir | proxy | ghsignin.
// It answers --version and its sign-in status command; any other call is a probe run, logged to <outside>/<tool>-log
// (one JSON array of args per line), with its pid in <outside>/<tool>-pid. "ok" really does the probe's steps.
function fakeAgent(bin, outside, tool, behaviour) {
  const cfg = JSON.stringify([posix(outside), tool, behaviour, posix(path.join(bin, 'gh.js'))]);
  return fakeTool(bin, tool, AGENT_JS.replace('__CFG__', cfg));
}

// A web server in its own process (spawnSync blocks this process's event loop, so it could not answer from here).
function startHealthServer(status) {
  const child = require('node:child_process').spawn(process.execPath, ['-e',
    `const s = require('http').createServer((q, r) => { r.statusCode = ${status}; r.end('x'); });
     s.listen(0, '127.0.0.1', () => console.log(s.address().port));`], { stdio: ['ignore', 'pipe', 'inherit'] });
  return new Promise((resolve, reject) => {
    child.stdout.once('data', (d) => resolve({ url: `http://127.0.0.1:${String(d).trim()}/health`, stop: () => child.kill() }));
    child.once('error', reject);
  });
}

// PATH with only the fake tools, git (and Git for Windows' usr/bin), node and PowerShell: no real agent tool on it.
function minimalPath(bin) {
  const dirs = [bin];
  const find = (cmd) => run(process.platform === 'win32' ? 'where' : 'which', [cmd]).stdout.split(/\r?\n/).filter(Boolean);
  for (const g of find('git')) {
    dirs.push(path.dirname(g));
    for (let d = path.dirname(g), i = 0; i < 3; i++, d = path.dirname(d)) if (fs.existsSync(path.join(d, 'usr', 'bin'))) { dirs.push(path.join(d, 'usr', 'bin')); break; }
  }
  for (const c of ['node', 'pwsh']) for (const f of find(c)) dirs.push(path.dirname(f));
  if (process.platform === 'win32') dirs.push(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32'));
  else dirs.push('/usr/bin', '/bin');
  return [...new Set(dirs)].join(path.delimiter);
}

// The command line that runs one of the skill's scripts: [command, args, options]. env entries set to undefined are
// removed from the environment.
function scriptCommand(kind, args, { root, bin, script = 'wait-and-merge', env = {} }) {
  const e = { ...process.env, PATH: bin + path.delimiter + process.env.PATH, ...env };
  for (const [k, v] of Object.entries(e)) if (v === undefined) delete e[k];
  return kind === 'sh'
    ? [findBash(), [posix(path.join(scripts, `${script}.sh`)), ...args], { cwd: root, env: e }]
    : ['pwsh', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File',
      path.join(scripts, `${script}.ps1`), ...args], { cwd: root, env: e }];
}

function runScript(kind, args, opts) {
  const [cmd, a, o] = scriptCommand(kind, args, opts);
  const r = run(cmd, a, opts.timeout ? { ...o, timeout: opts.timeout } : o);
  return { code: r.status, stdout: r.stdout, stderr: r.stderr, all: r.stdout + r.stderr };
}

// As runScript, but in the background, so that two runs can overlap. Returns { done, output }: done resolves to what
// runScript returns, and output() is what the run has printed so far.
function startScript(kind, args, opts) {
  const [cmd, a, o] = scriptCommand(kind, args, opts);
  const child = require('node:child_process').spawn(cmd, a, { ...o, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = ''; let stderr = '';
  child.stdout.setEncoding('utf8').on('data', (d) => { stdout += d; });
  child.stderr.setEncoding('utf8').on('data', (d) => { stderr += d; });
  const timer = setTimeout(() => child.kill(), 180000);
  const done = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code) => { clearTimeout(timer); resolve({ code, stdout, stderr, all: stdout + stderr }); });
  });
  return { done, output: () => stdout + stderr };
}

// gh answers for preflight: the bash script reads --jq lines, the PowerShell script JSON.
function preflightRules(kind, { permission = 'WRITE', labels = ['agent-ready', 'human-only', 'needs-decision'], auth = true } = {}) {
  const sh = kind === 'sh';
  return [
    { match: /^auth status/, code: auth ? 0 : 1, out: auth ? 'Logged in to github.com' : 'You are not logged into any GitHub hosts.' },
    { match: /^repo view --json viewerPermission/, out: sh ? permission : JSON.stringify({ viewerPermission: permission }) },
    { match: /^label list/, out: sh ? labels.join('\n') : JSON.stringify(labels.map((name) => ({ name }))) },
  ];
}

// Option spelling differs between the scripts: --deploy / -Deploy.
function opt(kind, name) {
  return kind === 'sh' ? `--${name}` : `-${name.replace(/(^|-)(\w)/g, (_, __, c) => c.toUpperCase())}`;
}

// What both scripts ask of each comment: whether the running account wrote it, who did ("-" when that is no person's
// account), and its first line. Matched whole, so that the fake never answers a question the script did not ask.
const COMMENTS_QUERY = 'query($owner: String!, $repo: String!, $pr: Int!, $endCursor: String) { repository(owner: $owner, name: $repo) '
  + '{ pullRequest(number: $pr) { comments(first: 100, after: $endCursor) { pageInfo { hasNextPage endCursor } '
  + 'nodes { viewerDidAuthor author { __typename login } body } } } } }';
const COMMENTS_JQ = String.raw`.data.repository.pullRequest.comments.nodes[] | "\(.viewerDidAuthor) \(if .author.__typename == "User" then .author.login else "-" end) " + (.body + "\n" | gsub("\r"; "") | split("\n")[0])`;
const literal = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// One scenario, answered the way each script asks: the bash script reads gh --jq lines, the PowerShell script JSON.
function rulesFor(kind, s) {
  const sc = { pr: 7, base: 'dev', state: 'OPEN', head: 'abc1234567890abcdef1234567890abcdef12345', checks: 'green', mergeable: 'MERGEABLE',
    mergeState: 'CLEAN', files: ['README.md'], open: [], listFails: false, mergeFails: false, mergedAnyway: false,
    // Not on github.com: gh api would ask there, whatever the project's own host is, unless it is told.
    url: `https://git.example.invalid/the-org/the-repo/pull/${s.pr ?? 7}`, ...s };
  // A comment is its text, written by the repository's owner, or { body, by, type, own }: by is its author's login (null
  // for a deleted account), type what GitHub calls the account, own is true when the account gh runs as wrote it.
  const comments = (sc.comments ?? [`Review: pass at ${sc.head.slice(0, 7)}\n\nnone`])
    .map((c) => ({ by: 'the-owner', type: 'User', own: false, ...(typeof c === 'string' ? { body: c } : c) }));
  // GitHub's word on what an account may do here; a login that is not listed cannot be asked for (an HTTP error, for
  // which gh prints GitHub's JSON on its standard output all the same).
  const permissions = { 'the-owner': 'admin', ...sc.permissions };
  const pr = sc.pr;
  const sh = kind === 'sh';
  // checks: green | red | pending (still running when the wait ends)
  const bad = { green: 'BAD ', red: 'BAD lint: fail', pending: 'BAD lint: pending' }[sc.checks];
  const waiting = { green: 'WAIT 0 0', red: 'WAIT 0 1', pending: 'WAIT 1 0' }[sc.checks];
  return [
    { match: new RegExp(`^pr view ${pr} --json state,baseRefName,headRefOid`),
      out: sh ? `${sc.state} ${sc.base} ${sc.head} ${sc.url}` : JSON.stringify({ state: sc.state, baseRefName: sc.base, headRefOid: sc.head, url: sc.url }) },
    { match: new RegExp(`^pr checks ${pr} .*COUNT`), out: 'COUNT 1' },
    { match: new RegExp(`^pr checks ${pr} .*BAD`), out: bad },
    { match: new RegExp(`^pr checks ${pr} .*WAIT`), out: waiting },
    // mergeable and mergeState may be lists, one entry per read, as GitHub answers UNKNOWN until it has worked it out.
    { match: new RegExp(`^pr view ${pr} --json headRefOid,mergeable,mergeStateStatus`),
      out: [].concat(sc.mergeable).map((m, i) => {
        const st = [].concat(sc.mergeState); const ms = st[Math.min(i, st.length - 1)];
        return sh ? `${sc.head} ${m} ${ms}` : JSON.stringify({ headRefOid: sc.head, mergeable: m, mergeStateStatus: ms });
      }) },
    { match: new RegExp(`^pr view ${pr} --json headRefOid,mergeable`),
      out: sh ? `${sc.head} ${sc.mergeable}` : JSON.stringify({ headRefOid: sc.head, mergeable: sc.mergeable }) },
    { match: new RegExp(`^api graphql --hostname git\\.example\\.invalid --paginate -f owner=the-org -f repo=the-repo -F pr=${pr} -f query=${literal(COMMENTS_QUERY)} --jq ${literal(COMMENTS_JQ)}$`),
      code: sc.commentsFail ? 1 : 0,
      out: sc.commentsFail ? '' : comments.map((c) => `${c.own} ${c.type === 'User' && c.by ? c.by : '-'} ${c.body.replace(/\r/g, '').split('\n')[0]}`).join('\n') },
    ...Object.entries(permissions).map(([login, permission]) => ({
      match: new RegExp(`^api --hostname git\\.example\\.invalid repos/the-org/the-repo/collaborators/${login}/permission --jq \\.permission$`), out: permission })),
    { match: /^api --hostname git\.example\.invalid repos\/the-org\/the-repo\/collaborators\//, code: 1,
      out: '{"message":"Must have push access to view collaborator permission.","status":"403"}' },
    { match: new RegExp(`^pr view ${pr} --json files`),
      out: sh ? sc.files.join('\n') : JSON.stringify({ files: sc.files.map((p) => ({ path: p })) }) },
    // mergedAnyway: gh fails after the merge (deleting a branch a worktree holds), and GitHub shows it merged.
    { match: new RegExp(`^pr merge ${pr} `), code: sc.mergeFails || sc.mergedAnyway ? 1 : 0 },
    { match: new RegExp(`^pr view ${pr} --json state --jq`), out: sc.mergedAnyway ? 'STATE MERGED' : 'STATE OPEN' },
    { match: /^pr list /, code: sc.listFails ? 1 : 0,
      out: sc.listFails ? '' : sh
        ? sc.open.flatMap((p) => p.files.map((f) => `${p.number}\t${f}`)).join('\n')
        : JSON.stringify(sc.open.map((p) => ({ number: p.number, files: p.files.map((f) => ({ path: f })) }))) },
  ];
}

// A project plus a fake gh for one scenario; returns what a test needs.
function setup(kind, scenario = {}, projectOpts = {}) {
  const p = makeProject(projectOpts);
  const bin = fakeGh(p.outside, rulesFor(kind, scenario));
  return { ...p, bin, run: (...args) => runScript(kind, args, { root: p.root, bin }) };
}

module.exports = { makeProject, fakeGh, fakeTool, fakeAgent, startHealthServer, minimalPath, preflightRules, runScript,
  startScript,
  rulesFor, setup, opt, findBash, git };
