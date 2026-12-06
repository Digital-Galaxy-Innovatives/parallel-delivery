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
  if (process.platform !== 'win32') return 'bash';
  // git.exe sits in <Git>\cmd or <Git>\mingw64\bin; bash.exe in <Git>\bin.
  for (const gitExe of run('where', ['git']).stdout.split(/\r?\n/).filter(Boolean)) {
    for (let dir = path.dirname(gitExe), i = 0; i < 3; i++, dir = path.dirname(dir)) {
      const bash = path.join(dir, 'bin', 'bash.exe');
      if (fs.existsSync(bash)) return bash;
    }
  }
  throw new Error('No Git for Windows bash found next to git: set HARNESS_BASH.');
}

function makeProject({ deliveryExtra = '', checkCommand = 'node check.js' } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wam-'));
  const remote = path.join(tmp, 'remote.git');
  const root = path.join(tmp, 'project');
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
    root,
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

// The fake gh: logs each call to <outside>/gh-log and answers with the first rule whose regex matches the joined args.
function fakeGh(outside, rules) {
  const bin = fs.mkdtempSync(path.join(outside, 'bin-'));
  fs.writeFileSync(path.join(outside, 'gh-rules.json'),
    JSON.stringify(rules.map((r) => ({ source: r.match.source, flags: r.match.flags, out: r.out ?? '', code: r.code ?? 0 }))));
  const js = path.join(bin, 'gh.js');
  // A rule's out may be a list: successive calls get its answers in turn, and the last one repeats.
  fs.writeFileSync(js, `const fs = require('fs'); const o = ${JSON.stringify(posix(outside))};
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
  fs.writeFileSync(path.join(bin, 'gh'), `#!/bin/sh\nexec node "${posix(js)}" "$@"\n`, { mode: 0o755 });
  // Splatted to a native gh.exe, an array argument (an unquoted state,baseRefName) becomes separate arguments: do the
  // same, so a script that relies on it fails here as it would against the real gh.
  fs.writeFileSync(path.join(bin, 'gh.ps1'),
    `$flat = foreach ($a in $args) { foreach ($x in @($a)) { "$x" } }\n` +
    `& node "${js}" @flat\nexit $LASTEXITCODE\n`);
  return bin;
}

function runScript(kind, args, { root, bin }) {
  const env = { ...process.env, PATH: bin + path.delimiter + process.env.PATH };
  const r = kind === 'sh'
    ? run(findBash(), [posix(path.join(scripts, 'wait-and-merge.sh')), ...args], { cwd: root, env })
    : run('pwsh', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File',
      path.join(scripts, 'wait-and-merge.ps1'), ...args], { cwd: root, env });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr, all: r.stdout + r.stderr };
}

// Option spelling differs between the scripts: --deploy / -Deploy.
function opt(kind, name) {
  return kind === 'sh' ? `--${name}` : `-${name.replace(/(^|-)(\w)/g, (_, __, c) => c.toUpperCase())}`;
}

// One scenario, answered the way each script asks: the bash script reads gh --jq lines, the PowerShell script JSON.
function rulesFor(kind, s) {
  const sc = { pr: 7, base: 'dev', state: 'OPEN', head: 'abc', checks: 'green', mergeable: 'MERGEABLE',
    mergeState: 'CLEAN', files: ['README.md'], open: [], listFails: false, mergeFails: false, ...s };
  const pr = sc.pr;
  const sh = kind === 'sh';
  const bad = sc.checks === 'green' ? 'BAD ' : 'BAD lint: fail';
  return [
    { match: new RegExp(`^pr view ${pr} --json state,baseRefName,headRefOid`),
      out: sh ? `${sc.state} ${sc.base} ${sc.head}` : JSON.stringify({ state: sc.state, baseRefName: sc.base, headRefOid: sc.head }) },
    { match: new RegExp(`^pr checks ${pr} .*COUNT`), out: 'COUNT 1' },
    { match: new RegExp(`^pr checks ${pr} .*BAD`), out: bad },
    { match: new RegExp(`^pr checks ${pr} --watch`), code: sc.checks === 'green' ? 0 : 1 },
    // mergeable and mergeState may be lists, one entry per read, as GitHub answers UNKNOWN until it has worked it out.
    { match: new RegExp(`^pr view ${pr} --json headRefOid,mergeable,mergeStateStatus`),
      out: [].concat(sc.mergeable).map((m, i) => {
        const st = [].concat(sc.mergeState); const ms = st[Math.min(i, st.length - 1)];
        return sh ? `${sc.head} ${m} ${ms}` : JSON.stringify({ headRefOid: sc.head, mergeable: m, mergeStateStatus: ms });
      }) },
    { match: new RegExp(`^pr view ${pr} --json headRefOid,mergeable`),
      out: sh ? `${sc.head} ${sc.mergeable}` : JSON.stringify({ headRefOid: sc.head, mergeable: sc.mergeable }) },
    { match: new RegExp(`^pr view ${pr} --json files`),
      out: sh ? sc.files.join('\n') : JSON.stringify({ files: sc.files.map((p) => ({ path: p })) }) },
    { match: new RegExp(`^pr merge ${pr} `), code: sc.mergeFails ? 1 : 0 },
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

module.exports = { makeProject, fakeGh, runScript, rulesFor, setup, opt };
