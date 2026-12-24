'use strict';
// Shared test helpers for fleet-job*.test.js. Each test file gets its own temp folders and template repo.
const { after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { fakeTool, findBash, git } = require('./harness');

const scriptsDir = path.resolve(__dirname, '../../skill/parallel-delivery/scripts');
const jobScript = path.join(scriptsDir, 'fleet-job.cjs');
const board = require(path.join(scriptsDir, 'fleet', 'board.cjs'));
const act = require(path.join(scriptsDir, 'fleet', 'act.cjs'));
const rules = require(path.join(scriptsDir, 'fleet', 'rules.cjs'));
const settings = require(path.join(scriptsDir, 'fleet', 'settings.cjs'));

const posix = (p) => p.replace(/\\/g, '/');
const ME = 'fleet-bot';
const HEAD = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
const RUNNER = ['fleet', 'server-one', 'agent-claude'];
const GUARDED_TOOLS = ['gh', 'claude', 'codex', 'agy', 'npm'];

// Lazy template repo per test file so every setupJob does not run git init/add/commit/push from scratch.
let templateRepo = null;
function getTemplateRepo() {
  if (templateRepo) return templateRepo;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fj-tpl-'));
  const remote = path.join(tmp, 'remote.git');
  const root = path.join(tmp, 'project');
  fs.mkdirSync(root);
  git(tmp, 'init', '-q', '--bare', '-b', 'dev', remote);
  git(root, 'init', '-q', '-b', 'dev');
  const defaultDelivery = [
    'project: Test',
    'working_branch: dev',
    'release_branch: main',
    'release_branch_by: product owner',
    'merge_working_branch_by: coordinator',
    'check_command: node check.js',
    'deploy_command: node deploy.js',
    'health_url:',
    '',
  ].join('\n');
  fs.writeFileSync(path.join(root, 'delivery.yml'), defaultDelivery);
  // Resolve ../outside relative to the project copy so the template needs no rewrite.
  fs.writeFileSync(path.join(root, 'check.js'),
    "const fs = require('node:fs'); const path = require('node:path');\n" +
    "const o = path.resolve(__dirname, '../outside');\n" +
    "fs.appendFileSync(path.join(o, 'check-log'), fs.existsSync('merged.txt') ? 'ran on merged\\n' : 'ran\\n');\n" +
    "const f = path.join(o, 'check-exit'); process.exit(fs.existsSync(f) ? Number(fs.readFileSync(f, 'utf8')) : 0);\n");
  fs.writeFileSync(path.join(root, 'deploy.js'),
    "const fs = require('node:fs'); const path = require('node:path');\n" +
    "fs.appendFileSync(path.resolve(__dirname, '../outside/deploy-log'), 'deployed\\n');\n");
  fs.writeFileSync(path.join(root, 'README.md'), '# Test\n');
  git(root, 'add', '.');
  git(root, 'commit', '-q', '-m', 'start');
  git(root, 'remote', 'add', 'origin', remote);
  git(root, 'push', '-q', '-u', 'origin', 'dev');
  templateRepo = { tmp, remote, root, defaultDelivery };
  return templateRepo;
}
after(() => {
  if (templateRepo) fs.rmSync(templateRepo.tmp, { recursive: true, force: true, maxRetries: 5 });
  templateRepo = null;
});

function makeFastProject({ deliveryExtra = '', checkCommand = 'node check.js' } = {}) {
  const tpl = getTemplateRepo();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fj-'));
  const remote = path.join(tmp, 'remote.git');
  const root = path.join(tmp, 'project');
  const outside = path.join(tmp, 'outside');
  fs.cpSync(tpl.remote, remote, { recursive: true });
  fs.cpSync(tpl.root, root, { recursive: true });
  fs.mkdirSync(outside);
  git(root, 'remote', 'set-url', 'origin', remote);
  if (deliveryExtra || checkCommand !== 'node check.js') {
    fs.writeFileSync(path.join(root, 'delivery.yml'), [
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
    ].join('\n'));
    git(root, 'add', 'delivery.yml');
    git(root, 'commit', '-q', '-m', 'delivery settings');
    git(root, 'push', '-q', 'origin', 'dev');
  }
  return {
    tmp,
    root,
    remote,
    outside,
    git: (...args) => git(root, ...args),
    read: (name) => (fs.existsSync(path.join(outside, name)) ? fs.readFileSync(path.join(outside, name), 'utf8') : ''),
    write: (name, text) => fs.writeFileSync(path.join(outside, name), text),
    cleanup: () => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 }),
  };
}

function baseBrief(over = {}) {
  return {
    issue: 12,
    attempt: 1,
    kind: 'build',
    branch: 'feature/fleet-12-story-a1',
    from: 'dev',
    tool: 'claude',
    model: 'model-a',
    effort: 'high',
    runner: RUNNER,
    counts: true,
    ...over,
  };
}

function briefComment(brief, text = 'Build the story.', { id = 900, issue = brief.issue, author = ME } = {}) {
  return {
    id,
    issue_url: `https://api.github.com/repos/owner/repo/issues/${issue}`,
    user: { login: author },
    body: `<!-- fleet:brief ${JSON.stringify(brief).replace(/>/g, '\\u003e')} -->\n${text}`,
    created_at: '2026-12-24T00:00:00Z',
  };
}

function inputsForBuild(brief, briefId = 900) {
  return {
    FLEET_INPUT_ISSUE: String(brief.issue),
    FLEET_INPUT_ATTEMPT: String(brief.attempt),
    FLEET_INPUT_KIND: brief.kind,
    FLEET_INPUT_TOOL: brief.tool,
    FLEET_INPUT_MODEL: brief.model,
    FLEET_INPUT_EFFORT: brief.effort,
    FLEET_INPUT_RUNNER: JSON.stringify(brief.runner),
    FLEET_INPUT_BRIEF: String(briefId),
    FLEET_INPUT_BRANCH: brief.branch,
    FLEET_INPUT_FROM: brief.from,
  };
}

function inputsForReview(over = {}) {
  return {
    FLEET_INPUT_PR: '34',
    FLEET_INPUT_ISSUE: '12',
    FLEET_INPUT_TOOL: 'codex',
    FLEET_INPUT_MODEL: 'model-b',
    FLEET_INPUT_EFFORT: 'medium',
    FLEET_INPUT_RUNNER: JSON.stringify(['fleet', 'server-one', 'agent-codex']),
    FLEET_INPUT_HEAD: HEAD,
    FLEET_INPUT_ROUND: '1',
    ...over,
  };
}

function makeFakeGh(bin, outside, stateFile) {
  const js = `
const fs = require('node:fs');
const o = ${JSON.stringify(posix(outside))};
const statePath = ${JSON.stringify(posix(stateFile))};
const args = process.argv.slice(2);
const stdin = args.includes('-') ? fs.readFileSync(0, 'utf8') : '';
const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
fs.appendFileSync(o + '/gh-calls.jsonl', JSON.stringify({ args, stdin, env: {
  GH_TOKEN: process.env.GH_TOKEN,
  GITHUB_TOKEN: process.env.GITHUB_TOKEN,
  GH_ENTERPRISE_TOKEN: process.env.GH_ENTERPRISE_TOKEN,
  GITHUB_ENTERPRISE_TOKEN: process.env.GITHUB_ENTERPRISE_TOKEN,
  FLEET_HUB_TOKEN: process.env.FLEET_HUB_TOKEN,
  ACTIONS_RUNTIME_TOKEN: process.env.ACTIONS_RUNTIME_TOKEN,
  actions_custom: process.env.actions_custom,
  GITHUB_ENV: process.env.GITHUB_ENV,
  GITHUB_PATH: process.env.GITHUB_PATH,
  GITHUB_OUTPUT: process.env.GITHUB_OUTPUT,
  GITHUB_STATE: process.env.GITHUB_STATE,
  GITHUB_STEP_SUMMARY: process.env.GITHUB_STEP_SUMMARY,
}}) + '\\n');
const line = args.join(' ');
function reply(obj, code = 0) {
  // Written at once: on macOS process.exit cuts off what process.stdout has not yet sent down a pipe.
  if (obj !== undefined) fs.writeFileSync(1, typeof obj === 'string' ? obj : JSON.stringify(obj));
  process.exit(code);
}
if (args[0] === 'auth' && args[1] === 'status') {
  if (state.authFail) { process.stderr.write('not logged in\\n'); process.exit(1); }
  reply('Logged in to github.com\\n');
}
if (line === 'api user') reply({ login: state.me || 'fleet-bot' });
const permissionGet = /^api repos\\/\\{owner\\}\\/\\{repo\\}\\/collaborators\\/([^/]+)\\/permission$/.exec(line);
if (permissionGet) {
  if (state.permissions?.[permissionGet[1]]) reply({ permission: state.permissions[permissionGet[1]] });
  process.stderr.write('gh: Must have push access to view collaborator permission. (HTTP 403)\\n');
  process.exit(1);
}
if (args[0] === 'api' && args[1] === 'repos/{owner}/{repo}/issues/comments/' + state.briefId) {
  reply(state.briefComment);
}
const commentMatch = /^api repos\\/\\{owner\\}\\/\\{repo\\}\\/issues\\/comments\\/(\\d+)$/.exec(line);
if (commentMatch) reply(state.commentsById?.[commentMatch[1]] || {}, state.commentsById?.[commentMatch[1]] ? 0 : 1);
const issueGet = /^api repos\\/\\{owner\\}\\/\\{repo\\}\\/issues\\/(\\d+)$/.exec(line);
if (issueGet) reply(state.issuesById?.[issueGet[1]] || { number: Number(issueGet[1]), title: 'Test story', body: 'Story body.' });
const prGet = /^api repos\\/\\{owner\\}\\/\\{repo\\}\\/pulls\\/(\\d+)$/.exec(line);
if (prGet) reply(state.prsById?.[prGet[1]] || {}, state.prsById?.[prGet[1]] ? 0 : 1);
if (args[0] === 'api' && args[1] === '--paginate' && args[3].includes('/issues?state=open')) {
  reply([state.openIssues || []]);
}
if (args[0] === 'api' && args[1] === '-X' && args[2] === 'POST' && args[3].endsWith('/issues')) {
  const payload = JSON.parse(stdin || '{}');
  state.createdIssues = state.createdIssues || [];
  const num = 500 + state.createdIssues.length;
  state.createdIssues.push({ number: num, ...payload });
  fs.writeFileSync(statePath, JSON.stringify(state));
  reply({ number: num, ...payload });
}
const postComment = /^api -X POST repos\\/\\{owner\\}\\/\\{repo\\}\\/issues\\/(\\d+)\\/comments --input -$/.exec(line);
if (postComment) {
  if (state.postCommentFail) {
    process.stderr.write('simulated comment post failure\\n');
    process.exit(1);
  }
  const payload = JSON.parse(stdin || '{}');
  const rec = { id: 1000 + (state.postedComments || []).length, issue: Number(postComment[1]), body: payload.body };
  state.postedComments = [...(state.postedComments || []), rec];
  fs.writeFileSync(statePath, JSON.stringify(state));
  reply({ id: rec.id });
}
if (args[0] === 'pr' && args[1] === 'list') {
  reply(state.openPrsForBranch || []);
}
if (line === 'api -X POST repos/{owner}/{repo}/pulls --input -') {
  const payload = JSON.parse(stdin || '{}');
  const rec = { number: 700 + (state.createdPrs || []).length, ...payload };
  state.createdPrs = [...(state.createdPrs || []), rec];
  fs.writeFileSync(statePath, JSON.stringify(state));
  reply(rec);
}
process.stderr.write('fake gh: unexpected call: ' + line + '\\n');
process.exit(1);
`;
  fakeTool(bin, 'gh', js);
}

function makeFakeBash(bin, outside, config = {}) {
  const realBash = findBash();
  const js = `
const fs = require('node:fs');
const path = require('node:path');
const cp = require('node:child_process');
const o = ${JSON.stringify(posix(outside))};
const cfg = ${JSON.stringify(config)};
const realBash = ${JSON.stringify(posix(realBash))};
const args = process.argv.slice(2);
const script = args[0] || '';
if (script.endsWith('usage.sh')) {
  const countFile = o + '/usage-calls';
  const n = fs.existsSync(countFile) ? Number(fs.readFileSync(countFile, 'utf8')) : 0;
  fs.writeFileSync(countFile, String(n + 1));
  const out = Array.isArray(cfg.usage) ? cfg.usage[Math.min(n, cfg.usage.length - 1)] : (cfg.usage || 'claude ok  5h 10% (resets 2026-12-24T12:00:00Z)  week 20% (resets 2026-12-28T00:00:00Z)\\n');
  const deliveryPath = path.join(process.cwd(), 'delivery.yml');
  fs.appendFileSync(o + '/usage-log.jsonl', JSON.stringify({
    args,
    cwd: process.cwd(),
    call: n,
    deliveryExists: fs.existsSync(deliveryPath),
    deliveryText: fs.existsSync(deliveryPath) ? fs.readFileSync(deliveryPath, 'utf8') : '',
    envTokens: {
      GH_TOKEN: process.env.GH_TOKEN,
      GITHUB_TOKEN: process.env.GITHUB_TOKEN,
      ACTIONS_ID_TOKEN: process.env.ACTIONS_ID_TOKEN,
    },
  }) + '\\n');
  process.stdout.write(out);
  process.exit(cfg.usageCode ?? 0);
}
if (script.endsWith('preflight.sh')) {
  if (cfg.preflightOut) process.stdout.write(cfg.preflightOut);
  process.exit(cfg.preflightCode ?? 0);
}
// For bash -c (setup_command / check_command), delegate to the real bash with stdin closed.
fs.appendFileSync(o + '/bash-log.jsonl', JSON.stringify({
  args,
  env: {
    FLEET_SLOT: process.env.FLEET_SLOT,
    FLEET_PORT_BASE: process.env.FLEET_PORT_BASE,
    FLEET_DB_SUFFIX: process.env.FLEET_DB_SUFFIX,
    GH_TOKEN: process.env.GH_TOKEN,
    GITHUB_TOKEN: process.env.GITHUB_TOKEN,
    GITHUB_ENV: process.env.GITHUB_ENV,
    GITHUB_PATH: process.env.GITHUB_PATH,
    GITHUB_OUTPUT: process.env.GITHUB_OUTPUT,
    GITHUB_STATE: process.env.GITHUB_STATE,
    GITHUB_STEP_SUMMARY: process.env.GITHUB_STEP_SUMMARY,
    ACTIONS_RUNTIME_TOKEN: process.env.ACTIONS_RUNTIME_TOKEN,
    FLEET_HUB_TOKEN: process.env.FLEET_HUB_TOKEN,
  },
}) + '\\n');
const r = cp.spawnSync(realBash, args, { stdio: ['ignore', 'inherit', 'inherit'], env: process.env });
process.exit(r.status === null ? 1 : r.status);
`;
  fakeTool(bin, 'bash', js);
}

function makeFakeAgentTool(bin, outside, tool, code) {
  const js = `
const fs = require('node:fs');
const cp = require('node:child_process');
const o = ${JSON.stringify(posix(outside))};
const args = process.argv.slice(2);
const envSnap = {
  FLEET_SLOT: process.env.FLEET_SLOT,
  FLEET_PORT_BASE: process.env.FLEET_PORT_BASE,
  FLEET_DB_SUFFIX: process.env.FLEET_DB_SUFFIX,
  GH_TOKEN: process.env.GH_TOKEN,
  GITHUB_TOKEN: process.env.GITHUB_TOKEN,
  GH_ENTERPRISE_TOKEN: process.env.GH_ENTERPRISE_TOKEN,
  GITHUB_ENTERPRISE_TOKEN: process.env.GITHUB_ENTERPRISE_TOKEN,
  FLEET_HUB_TOKEN: process.env.FLEET_HUB_TOKEN,
  ACTIONS_RUNTIME_TOKEN: process.env.ACTIONS_RUNTIME_TOKEN,
  actions_lower: process.env.actions_lower,
  GITHUB_ENV: process.env.GITHUB_ENV,
  GITHUB_PATH: process.env.GITHUB_PATH,
  GITHUB_OUTPUT: process.env.GITHUB_OUTPUT,
  GITHUB_STATE: process.env.GITHUB_STATE,
  GITHUB_STEP_SUMMARY: process.env.GITHUB_STEP_SUMMARY,
};
fs.appendFileSync(o + '/agent-log.jsonl', JSON.stringify({ tool: ${JSON.stringify(tool)}, args, env: envSnap }) + '\\n');
const git = (...a) => cp.execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...a], { encoding: 'utf8' });
${code}
`;
  fakeTool(bin, tool, js);
}

function makeGuardFake(bin, tool) {
  fakeTool(bin, tool, `process.stderr.write('guard: unexpected call to ${tool}\\n'); process.exit(99);\n`);
}

function makeEnv(p, extra = {}) {
  return {
    ...process.env,
    // Fake bin first, then the full present PATH so git finds sh on Windows.
    PATH: p.bin + path.delimiter + (process.env.PATH || ''),
    GH_TOKEN: 'secret-gh-token',
    GITHUB_TOKEN: 'secret-github-token',
    GH_ENTERPRISE_TOKEN: 'secret-ghe-token',
    GITHUB_ENTERPRISE_TOKEN: 'secret-githube-token',
    FLEET_HUB_TOKEN: 'secret-hub-token',
    ACTIONS_RUNTIME_TOKEN: 'secret-actions-token',
    actions_lower: 'secret-actions-lower',
    GITHUB_ENV: '/tmp/fake-env',
    GITHUB_PATH: '/tmp/fake-path',
    GITHUB_OUTPUT: '/tmp/fake-output',
    GITHUB_STATE: '/tmp/fake-state',
    GITHUB_STEP_SUMMARY: '/tmp/fake-summary',
    ...extra,
  };
}

function setupJob(t, {
  deliveryExtra = '',
  checkCommand = 'node check.js',
  gh = true,
  ghState = {},
  bashCfg = {},
  agents = {},
  gitUser = true,
} = {}) {
  const p = makeFastProject({ deliveryExtra, checkCommand });
  t.after(() => p.cleanup());
  const bin = fs.mkdtempSync(path.join(p.outside, 'bin-'));
  const stateFile = path.join(p.outside, 'gh-state.json');
  const writeState = (next) => fs.writeFileSync(stateFile, JSON.stringify(next));
  writeState({ me: ME, briefId: 900, ...ghState });
  if (gh) makeFakeGh(bin, p.outside, stateFile);
  else makeGuardFake(bin, 'gh');
  makeFakeBash(bin, p.outside, bashCfg);
  for (const [tool, code] of Object.entries(agents)) makeFakeAgentTool(bin, p.outside, tool, code);
  // Guard fakes so no test can ever reach the real gh, claude, codex, agy or npm.
  for (const tool of ['claude', 'codex', 'agy', 'npm']) {
    if (!(tool in agents)) makeGuardFake(bin, tool);
  }
  if (gitUser) {
    p.git('config', '--local', 'user.name', 'Fleet Bot');
    p.git('config', '--local', 'user.email', 'fleet@example.invalid');
  }
  const readJsonl = (name) => {
    const file = path.join(p.outside, name);
    if (!fs.existsSync(file)) return [];
    return fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  };
  const state = () => JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  const runCli = (mode, extraEnv = {}) => spawnSync(process.execPath, [jobScript, mode], {
    cwd: p.root,
    env: makeEnv({ bin }, extraEnv),
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 30000,
  });
  // Runs runJob in a child process so process.env.PATH inside the job always has bin first.
  const runJobChild = (mode, extraEnv = {}, optsExpr = '{}', spawnTimeout = 30000) => spawnSync(process.execPath, [
    '-e',
    `const { runJob } = require(${JSON.stringify(jobScript)});\n` +
    `runJob(${JSON.stringify(mode)}, { cwd: process.cwd(), env: process.env, ...(${optsExpr}) }).then((c) => { process.exitCode = c; });\n`,
  ], {
    cwd: p.root,
    env: makeEnv({ bin }, extraEnv),
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: spawnTimeout,
  });
  return { ...p, bin, stateFile, state, writeState, readJsonl, runCli, runJobChild, env: (extra = {}) => makeEnv({ bin }, extra) };
}

function parseResult(body) {
  const first = String(body || '').split(/\r?\n/)[0];
  const m = /^<!-- fleet:result (.*) -->$/.exec(first);
  assert.ok(m, `expected fleet:result marker on first line, got: ${first}`);
  return JSON.parse(m[1]);
}

function pushBranchFromClone(p, branch, file, content = 'hello\n') {
  const other = fs.mkdtempSync(path.join(p.tmp, 'clone-'));
  git(p.tmp, 'clone', '-q', '-b', 'dev', p.remote, other);
  git(other, 'checkout', '-q', '-b', branch);
  fs.writeFileSync(path.join(other, file), content);
  git(other, 'add', file);
  git(other, 'commit', '-q', '-m', `add ${file}`);
  git(other, 'push', '-q', '-u', 'origin', branch);
  return git(other, 'rev-parse', 'HEAD').trim();
}

function advanceDev(p, file, content = 'dev change\n') {
  const other = fs.mkdtempSync(path.join(p.tmp, 'dev-'));
  git(p.tmp, 'clone', '-q', '-b', 'dev', p.remote, other);
  fs.writeFileSync(path.join(other, file), content);
  git(other, 'add', file);
  git(other, 'commit', '-q', '-m', `dev ${file}`);
  git(other, 'push', '-q', 'origin', 'dev');
  return git(other, 'rev-parse', 'HEAD').trim();
}

function realGitPath() {
  const out = spawnSync(process.platform === 'win32' ? 'where' : 'which', ['git'], { encoding: 'utf8' }).stdout;
  return out.split(/\r?\n/).map((l) => l.trim()).find(Boolean);
}

module.exports = {
  scriptsDir,
  jobScript,
  board,
  act,
  rules,
  settings,
  posix,
  ME,
  HEAD,
  RUNNER,
  GUARDED_TOOLS,
  makeFastProject,
  baseBrief,
  briefComment,
  inputsForBuild,
  inputsForReview,
  makeFakeGh,
  makeFakeBash,
  makeFakeAgentTool,
  makeGuardFake,
  makeEnv,
  setupJob,
  parseResult,
  pushBranchFromClone,
  advanceDev,
  realGitPath,
  fakeTool,
  findBash,
  git,
};
