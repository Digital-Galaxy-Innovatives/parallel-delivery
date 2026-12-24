'use strict';
// The Node programs read the keys of delivery.yml as "key:" exactly, as the shell scripts do (delivery-keys.test.js).
// Each refuses a line that has one of its settings in other letter case or with a space before the colon, in the words
// of wait-and-merge, before it does anything.
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { makeProject, fakeTool, findBash } = require('./harness');
const fleet = require('./fleet-pass-helpers');

const { workOn } = require(path.join(fleet.scripts, 'work-on.cjs'));
const { fleetServer } = require(path.join(fleet.scripts, 'fleet-server.cjs'));
const jobScript = path.join(fleet.scripts, 'fleet-job.cjs');
const workflowsScript = path.join(fleet.scripts, 'fleet-workflows.cjs');
const source = (name) => fs.readFileSync(path.join(fleet.scripts, name), 'utf8');
const all = (text, re) => [...text.matchAll(re)].map((m) => m[1]);
const posix = (p) => p.replace(/\\/g, '/');

const buffer = () => { let text = ''; return { write: (chunk) => { text += chunk; }, text: () => text }; };

// Runs fleet-pass on a board with nothing to do.
async function fleetPass(text, args = []) {
  const p = fleet.project({ board: {} });
  try {
    fs.writeFileSync(path.join(p.root, 'delivery.yml'), text);
    const r = await p.run(args);
    return { code: r.code, stdout: r.stdout, stderr: r.all.slice(r.stdout.length), done: p.gh() };
  } finally { p.cleanup(); }
}

// Runs work-on for a story nobody has yet, with the real git and a fake gh.
function workOnStory(text) {
  const p = makeProject();
  try {
    fs.writeFileSync(path.join(p.root, 'delivery.yml'), text);
    const calls = [];
    const assignees = [];
    const run = (cmd, args, opts) => {
      if (cmd !== 'gh') return spawnSync(cmd, args, { encoding: 'utf8', ...opts });
      calls.push(args.join(' '));
      if (args[1] === 'edit') assignees.push({ login: 'dev1' });
      const out = args[0] === 'api' ? 'dev1\n' : JSON.stringify({ number: 26, title: 'Add a list', state: 'OPEN', labels: [], assignees });
      return { status: 0, stdout: out, stderr: '' };
    };
    const [stdout, stderr] = [buffer(), buffer()];
    const code = workOn(['26'], { cwd: p.root, stdout, stderr, run });
    if (fs.existsSync(path.join(p.tmp, 'project-26'))) calls.push('worktree');
    return { code, stdout: stdout.text(), stderr: stderr.text(), done: calls.join('\n') };
  } finally { p.cleanup(); }
}

// Runs fleet-server check on a server where every program answers.
function serverCheck(text, args = ['check']) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fs-keys-'));
  try {
    fs.writeFileSync(path.join(dir, 'delivery.yml'), text);
    const calls = [];
    const run = (cmd, a) => { calls.push([cmd, ...a].join(' ')); return { status: 0, stdout: cmd === 'loginctl' ? 'Linger=yes\n' : '9.9\n', stderr: '' }; };
    const [stdout, stderr] = [buffer(), buffer()];
    const code = fleetServer(args, { cwd: dir, stdout, stderr, run, platform: 'linux', nodeVersion: '22.12.0', username: 'alice',
      totalMemBytes: 2 ** 34, cpuCount: 8, freeDiskBytes: 2 ** 37, env: {} });
    return { code, stdout: stdout.text(), stderr: stderr.text(), done: calls.join('\n') };
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

// Runs fleet-job in a temp folder with fake bash and guard fakes for gh/claude/codex/agy.
function fleetJob(text, mode = 'check', extraEnv = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fj-keys-'));
  const dir = path.join(tmp, 'project');
  const bin = path.join(tmp, 'bin');
  const log = path.join(tmp, 'calls.log');
  fs.mkdirSync(dir);
  fs.mkdirSync(bin);
  try {
    fs.writeFileSync(path.join(dir, 'delivery.yml'), text);
    const realBash = findBash();
    fakeTool(bin, 'bash',
      `const fs = require('node:fs'); const cp = require('node:child_process');\n` +
      `fs.appendFileSync(${JSON.stringify(posix(log))}, 'bash\\n');\n` +
      `const r = cp.spawnSync(${JSON.stringify(posix(realBash))}, process.argv.slice(2), { stdio: ['ignore', 'inherit', 'inherit'], env: process.env });\n` +
      `process.exit(r.status === null ? 1 : r.status);\n`);
    for (const tool of ['gh', 'claude', 'codex', 'agy']) {
      fakeTool(bin, tool,
        `const fs = require('node:fs'); fs.appendFileSync(${JSON.stringify(posix(log))}, '${tool}\\n'); process.exit(99);\n`);
    }
    const env = {
      ...process.env,
      PATH: bin + path.delimiter + (process.env.PATH || ''),
      GITHUB_REF_NAME: 'feature/sk-42-keys',
      GITHUB_RUN_NUMBER: '7',
      ...extraEnv,
    };
    const r = spawnSync(process.execPath, [jobScript, mode], {
      cwd: dir, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 30000,
    });
    const done = fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '';
    return { code: r.status, stdout: r.stdout, stderr: r.stderr, done };
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}

// Runs fleet-workflows in a temp folder with a fake gh that reports PRIVATE.
function fleetWorkflows(text) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fw-keys-'));
  const dir = path.join(tmp, 'project');
  const bin = path.join(tmp, 'bin');
  const log = path.join(tmp, 'calls.log');
  fs.mkdirSync(dir);
  fs.mkdirSync(bin);
  try {
    fs.writeFileSync(path.join(dir, 'delivery.yml'), text);
    fakeTool(bin, 'gh',
      `const fs = require('node:fs'); fs.appendFileSync(${JSON.stringify(posix(log))}, 'gh\\n');\n` +
      `process.stdout.write(JSON.stringify({ visibility: 'PRIVATE' }));\n`);
    const env = { ...process.env, PATH: bin + path.delimiter + (process.env.PATH || '') };
    const r = spawnSync(process.execPath, [workflowsScript, dir], {
      cwd: dir, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 30000,
    });
    const calls = fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '';
    const done = calls + (fs.existsSync(path.join(dir, '.github')) ? 'github\n' : '');
    return { code: r.status, stdout: r.stdout, stderr: r.stderr, done };
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}

// For each program: its settings, the names it reads under labels:, how the settings are found in its source, a
// delivery.yml it runs with, and a first line with what shows that it was read.
const PROGRAMS = {
  'fleet-pass': {
    run: fleetPass,
    keys: ['fleet', 'coordinator_agent', 'working_branch', 'release_branch', 'merge_working_branch_by', 'branch_pattern', 'deploy_command',
      'health_url', 'team_hub', 'agents', 'fleet_max_attempts', 'fleet_max_review_rounds', 'fleet_card_days', 'fleet_job_timeout_minutes',
      'overlap_ignore', 'labels'],
    labels: ['agent_ready', 'needs_decision', 'human_only'],
    reads: () => {
      const text = source('fleet/settings.cjs');
      return { keys: [...all(/TEXT_KEYS = \[([^\]]+)\]/.exec(text)[1], /'([a-z_]+)'/g), ...all(text, /\b(?:get|number)\('([a-z_]+)'/g)],
        labels: all(text, /\b(?:name|also)\('([a-z_]+)'/g) };
    },
    good: ['fleet: on', 'working_branch: dev', 'release_branch: main', 'merge_working_branch_by: coordinator'],
    first: ['fleet: on', 0, (r) => assert.match(r.done, /^api /m)],
  },
  'work-on': {
    run: workOnStory,
    keys: ['working_branch', 'release_branch', 'branch_pattern', 'setup_command', 'work_modes', 'labels'],
    labels: ['needs_decision'],
    reads: () => {
      const text = source('work-on.cjs');
      return { keys: all(text, /\bmap\.get\('([a-z_]+)'\)/g), labels: all(text, /\bsub\[1\] === '([a-z_]+)'/g) };
    },
    good: ['working_branch: dev', 'release_branch: main'],
    first: ['work_modes: server-common', 1, (r) => assert.match(r.stderr, /work_modes in delivery\.yml \(server-common\) does not allow/)],
  },
  'fleet-server': {
    run: serverCheck,
    keys: ['agents'],
    labels: [],
    reads: () => ({ keys: all(source('fleet-server.cjs'), /\/\^([a-z_]+):/g), labels: [] }),
    good: ['project: Test', 'agents: codex'],
    first: ['agents: other-tool', 0, (r) => assert.match(r.stdout, /^OK +agent:other-tool/m)],
  },
  'fleet-job': {
    run: fleetJob,
    keys: ['working_branch', 'release_branch', 'branch_pattern', 'fleet_job_timeout_minutes', 'setup_command', 'check_command',
      'usage_limit', 'fleet_usage_limit'],
    labels: [],
    reads: () => ({ keys: all(source('fleet-job.cjs'), /\bsetting\('([a-z_]+)'\)/g), labels: [] }),
    good: ['working_branch: dev', 'release_branch: main', 'check_command: echo ok'],
    first: ['check_command: echo first-ok', 0, (r) => assert.match(r.stdout, /first-ok/)],
  },
  'fleet-workflows': {
    run: fleetWorkflows,
    keys: ['fleet', 'working_branch', 'fleet_supervise_every_minutes', 'fleet_job_timeout_minutes', 'fleet_check_workflow', 'check_command'],
    labels: [],
    reads: () => ({ keys: all(source('fleet-workflows.cjs'), /\bsetting\('([a-z_]+)'\)/g), labels: [] }),
    good: ['fleet: on', 'working_branch: dev'],
    first: ['fleet: on', 0, (r) => assert.match(r.done, /github/)],
  },
};

const SPELLINGS = {
  a_space_before_the_colon: (key) => `${key} `,
  a_tab_before_the_colon: (key) => `${key}\t`,
  capital_letters: (key) => key.toUpperCase(),
  one_capital_letter_and_spaces: (key) => `${key[0].toUpperCase()}${key.slice(1)}  `,
};
const BOM = '\ufeff';
const refusal = (number, wrote, key) =>
  `delivery.yml line ${number}: '${wrote}:' is not read. Write '${key}:', in this letter case and with no space before the colon.`;

// Refused in these words and no others, and nothing was done.
function refused(r, lines) {
  assert.deepEqual(r.stderr.split('\n').filter(Boolean), lines);
  assert.equal(r.code, 1);
  assert.equal(r.stdout, '');
  assert.equal(r.done, '', 'something was done before the refusal');
}

for (const [name, { run, keys, labels, reads, good, first }] of Object.entries(PROGRAMS)) {
  describe(name, { concurrency: 4 }, () => {
    // A setting the program starts to read belongs in the list above, and so in the program's own check.
    test('every_setting_it_reads_is_in_this_test', () => {
      const read = reads();
      assert.ok(read.keys.length > 0);
      assert.deepEqual(read.keys.filter((key) => !keys.includes(key)), []);
      assert.deepEqual([...new Set(read.labels)].sort(), [...labels].sort());
    });

    for (const [spelling, spell] of Object.entries(SPELLINGS)) {
      test(`${spelling}_refused`, async () => {
        const r = await run(['# settings', ...keys.map((key) => `${spell(key)}: x`), ...labels.map((key) => `  ${spell(key)}: x`), ''].join('\n'));
        refused(r, [...keys, ...labels].map((key, i) => refusal(i + 2, spell(key), key)));
      });
    }

    test('misspelt_line_refused_beside_the_right_one', async () => {
      const r = await run([...good, ...keys.map((key) => `${key}:`), `${keys[0]} : x`, ''].join('\r\n'));
      refused(r, [refusal(good.length + keys.length + 1, `${keys[0]} `, keys[0])]);
    });

    test('misspelt_first_line_after_a_byte_order_mark_refused', async () => {
      refused(await run([`${BOM}${keys[0]} : x`, ...good, ''].join('\n')), [refusal(1, `${keys[0]} `, keys[0])]);
    });

    test('first_line_after_a_byte_order_mark_is_read', async () => {
      const [line, code, shows] = first;
      const r = await run([BOM + line, ...good.filter((l) => l.split(':')[0] !== line.split(':')[0]), ''].join('\n'));
      assert.equal(r.code, code, r.stderr);
      shows(r);
    });

    // Lines that hold no setting of the program: another key, a comment, an indented line, a value with a colon, and a
    // label name outside labels:.
    test('normal_spelling_and_other_lines_run', async () => {
      const r = await run([...good, 'Notes : ours', 'JIRA_KEY: X', `# ${keys[0]} : x`, 'labels:', ...labels.map((key) => `  ${key}: ${key}`),
        `  ${keys[0]} : x`, '  Ours : x', 'ours:', `  ${keys[0]} : x`, `  - ${keys[0]} : x`, '  Needs_Decision : x', 'needs_decision : x',
        `see ${keys[0]} : x`, `note: ${keys[0]} : x`, ''].join('\n'));
      assert.equal(r.code, 0, r.stderr);
      assert.doesNotMatch(r.stdout + r.stderr, /is not read/);
      assert.notEqual(r.done, '');
    });
  });
}

describe('one misspelt line', () => {
  test('fleet-pass does not call the fleet off with "fleet : on"', async () => {
    refused(await fleetPass('fleet : on\nworking_branch: dev\n'), [refusal(1, 'fleet ', 'fleet')]);
  });

  test('fleet-pass --dry-run refuses it too', async () => {
    refused(await fleetPass('fleet: on\nworking_branch: dev\nMerge_Working_Branch_By: people\n', ['--dry-run']),
      [refusal(3, 'Merge_Working_Branch_By', 'merge_working_branch_by')]);
  });

  test('work-on does not claim a story that "work_modes : server-common" keeps from it', () => {
    refused(workOnStory('work_modes : server-common\n'), [refusal(1, 'work_modes ', 'work_modes')]);
  });

  test('label names under a misspelt labels line are named too', async () => {
    refused(await fleetPass('fleet: on\nLabels :\n# a note\n\n  agent_ready : x\n'),
      [refusal(2, 'Labels ', 'labels'), refusal(5, 'agent_ready ', 'agent_ready')]);
  });

  // Indented with spaces or a tab, after a blank line and a comment.
  test('a misspelt label name under the right labels line is refused', async () => {
    const lines = 'working_branch: dev\nlabels:\n\n# ours\n\tNeeds_Decision: x\n  agent_ready : x\n';
    const decision = refusal(5, 'Needs_Decision', 'needs_decision');
    refused(await fleetPass(lines), [decision, refusal(6, 'agent_ready ', 'agent_ready')]);
    // agent_ready is not read by work-on.
    refused(workOnStory(lines), [decision]);
  });

  test('fleet-server check --json refuses it, and the commands that read no delivery.yml still work', () => {
    refused(serverCheck('agents : codex\n', ['check', '--json']), [refusal(1, 'agents ', 'agents')]);
    assert.equal(serverCheck('agents : codex\n', ['user', 'bob']).code, 0);
  });

  test('fleet-job refuses misspelt agent_command_<tool> before starting any program', () => {
    const base = 'working_branch: dev\nrelease_branch: main\ncheck_command: echo ok\n';
    refused(fleetJob(`${base}Agent_Command_claude: claude -p\n`, 'build'), [refusal(4, 'Agent_Command_claude', 'agent_command_claude')]);
    refused(fleetJob(`${base}agent_command_codex : codex exec\n`, 'build'), [refusal(4, 'agent_command_codex ', 'agent_command_codex')]);
    refused(fleetJob(`${base}agent_command_agy\t: agy -p\n`, 'build'), [refusal(4, 'agent_command_agy\t', 'agent_command_agy')]);
    refused(fleetJob(`${base}agent_command_mytool : mytool\n`, 'build', { FLEET_INPUT_TOOL: 'mytool' }),
      [refusal(4, 'agent_command_mytool ', 'agent_command_mytool')]);
    refused(fleetJob(`${base}fleet_usage_limit : 80\n`, 'check'), [refusal(4, 'fleet_usage_limit ', 'fleet_usage_limit')]);
  });

  test('fleet-workflows does not call the fleet off with "fleet : on" or "Fleet: on"', () => {
    refused(fleetWorkflows('fleet : on\nworking_branch: dev\n'), [refusal(1, 'fleet ', 'fleet')]);
    refused(fleetWorkflows('Fleet: on\nworking_branch: dev\n'), [refusal(1, 'Fleet', 'fleet')]);
    refused(fleetWorkflows('fleet: on\nworking_branch: dev\nfleet_check_workflow : own\n'),
      [refusal(3, 'fleet_check_workflow ', 'fleet_check_workflow')]);
  });
});
