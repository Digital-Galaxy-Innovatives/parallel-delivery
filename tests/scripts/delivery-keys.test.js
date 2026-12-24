'use strict';
// The keys of delivery.yml are read as "key:" exactly. Every script, in both versions, refuses a line that has one of
// its settings in other letter case or with a space before the colon, in the same words.
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { makeProject, fakeGh, fakeAgent, preflightRules, rulesFor, runScript } = require('./harness');
const fleetPass = require('../../skill/parallel-delivery/scripts/fleet/settings.cjs').KEYS;
const workOn = require('../../skill/parallel-delivery/scripts/work-on.cjs').SETTINGS;
const fleetJob = require('../../skill/parallel-delivery/scripts/fleet-job.cjs').SETTINGS;
const fleetWorkflows = require('../../skill/parallel-delivery/scripts/fleet-workflows.cjs').SETTINGS;

const WAIT_AND_MERGE = ['working_branch', 'release_branch', 'release_branch_by', 'merge_method', 'review_record',
  'checks_timeout_minutes', 'check_command', 'check_database_prefix', 'check_database_variable', 'check_database_from',
  'check_database_drop_command', 'check_machine_errors', 'deploy_command', 'health_url'];
const RELEASE_CHECK = ['working_branch', 'release_branch', 'owner_approved_label', 'owner_review_paths'];
const STATUS = ['working_branch', 'health_url'];
const USAGE = ['usage_limit', 'agents'];
// The Node programs: node-delivery-keys.test.js holds these lists to what they read. The names under labels: are tested below.
const NODE_PROGRAMS = [...new Set([...fleetPass, ...workOn, ...fleetJob, ...fleetWorkflows])].filter((key) => !key.includes('/'));
const SETTINGS = {
  'wait-and-merge': WAIT_AND_MERGE,
  'release-check': RELEASE_CHECK,
  status: STATUS,
  usage: USAGE,
  // Pre-flight answers for the other scripts' settings too.
  preflight: [...new Set([...WAIT_AND_MERGE, ...RELEASE_CHECK, ...STATUS, ...USAGE, ...NODE_PROGRAMS, 'project', 'merge_working_branch_by',
    'setup_command', 'defect_form', 'preflight_timeout_seconds', 'labels'])],
};
const ARGS = { 'wait-and-merge': () => ['7'], preflight: (kind) => [kind === 'sh' ? '--quick' : '-Quick'] };

const SPELLINGS = {
  a_space_before_the_colon: (key) => `${key} `,
  capital_letters: (key) => key.toUpperCase(),
  one_capital_letter_and_a_tab: (key) => `${key[0].toUpperCase()}${key.slice(1)}\t`,
};

const GOOD = ['project: Test', 'working_branch: dev', 'release_branch: main', 'release_branch_by: product owner',
  'merge_working_branch_by: coordinator', 'check_command: node check.js', 'agents: fakeok', 'agent_command_fakeok: fakeok'];

function setup(kind, script, lines, { eol = '\n', scenario = {}, agent = 'fakeok' } = {}) {
  const p = makeProject();
  fs.writeFileSync(path.join(p.root, 'delivery.yml'), lines.join(eol) + eol);
  p.git('commit', '-q', '-am', 'settings');
  p.git('push', '-q', 'origin', 'dev', 'dev:refs/heads/main');
  const bin = fakeGh(p.outside, [
    { match: /^pr list --state open --json number,title/, out: 'open pull requests' },
    { match: /^issue list/, out: 'open issues' },
    ...preflightRules(kind),
    ...rulesFor(kind, scenario),
  ]);
  fakeAgent(bin, p.outside, agent, 'ok');
  const env = {
    AGENT_MONITOR_HOME: p.outside,
    PARALLEL_DELIVERY_CODEX_HOME: path.join(p.tmp, 'codex'),
    PARALLEL_DELIVERY_CLAUDE_PROJECTS: path.join(p.tmp, 'claude-projects'),
    PARALLEL_DELIVERY_CLAUDE_USAGE_FILE: path.join(p.tmp, 'claude-usage.json'),
  };
  return { ...p, run: () => runScript(kind, ARGS[script]?.(kind) ?? [], { root: p.root, bin, script, env }) };
}

// A file saved as "UTF-8 with BOM" starts with this mark, before the key of its first line.
const BOM = '\ufeff';
// For each script: a first line, and what the script prints only when it has read it.
const FIRST_LINE = {
  'wait-and-merge': ['review_record: off', /Review record was not checked/],
  'release-check': ['owner_review_paths: [zz/]', /^(?![^]*No owner_review_paths configured)/],
  status: ['health_url: http://127.0.0.1:9/', /Test server health: /],
  usage: ['agents: claude', /^claude unknown/m],
  preflight: ['check_command: nosuchprogram run', /^FAIL check: .*nosuchprogram/m],
};

const textLines = (text) => text.split(/\r?\n/).filter(Boolean);
// What a script says about the key written as `wrote` (spaces included) on this line.
const refusal = (number, wrote, key) =>
  `delivery.yml line ${number}: '${wrote}:' is not read. Write '${key}:', in this letter case and with no space before the colon.`;
// Pre-flight says it as a problem and its fix.
const problem = (area, number, wrote, key) => [
  `FAIL ${area}: delivery.yml line ${number}: '${wrote}:' is not read`,
  `       fix: write '${key}:', in this letter case and with no space before the colon`,
];
// The problems of this kind that pre-flight printed, each with its fix.
const problems = (stdout) => textLines(stdout).flatMap((l, i, all) => (/^FAIL .* is not read$/.test(l) ? [l, all[i + 1]] : []));

for (const [script, keys] of Object.entries(SETTINGS)) {
  for (const kind of ['sh', 'ps1']) {
    describe(`${script}.${kind}`, () => {
      const scenario = (name, lines, opts, body) => test(name, () => {
        const p = setup(kind, script, lines, opts);
        try { body(p.run(), p); } finally { p.cleanup(); }
      });

      // A setting the script starts to read belongs in the list above, and so in the script's own check.
      test('every_setting_it_reads_is_in_this_test', () => {
        const source = fs.readFileSync(path.join(__dirname, '../../skill/parallel-delivery/scripts', `${script}.${kind}`), 'utf8');
        const read = [...source.matchAll(kind === 'sh' ? /\$\(get ([a-z_]+)\)/g : /Get-Setting '([a-z_]+)'/g)].map((m) => m[1]);
        assert.ok(read.length > 0);
        assert.deepEqual(read.filter((key) => !keys.includes(key)), []);
      });

      for (const [name, spell] of Object.entries(SPELLINGS)) {
        scenario(`${name}_refused`, ['# settings', ...keys.map((key) => `${spell(key)}: x`)], {}, (r, p) => {
          assert.equal(r.code, 1, r.all);
          if (script === 'preflight') {
            assert.deepEqual(problems(r.stdout), keys.flatMap((key, i) => problem('settings', i + 2, spell(key), key)));
          } else {
            assert.deepEqual(textLines(r.stderr), keys.map((key, i) => refusal(i + 2, spell(key), key)));
            assert.equal(r.stdout, '');
            assert.equal(p.read('gh-log'), '', 'gh was called');
          }
        });
      }

      scenario('misspelt_line_refused_beside_the_right_one', [...GOOD, ...keys.map((key) => `${key}:`), `${keys[0]} : x`],
        { eol: '\r\n' }, (r) => {
          assert.equal(r.code, 1, r.all);
          const at = GOOD.length + keys.length + 1;
          if (script === 'preflight') assert.deepEqual(problems(r.stdout), problem('settings', at, `${keys[0]} `, keys[0]));
          else assert.deepEqual(textLines(r.stderr), [refusal(at, `${keys[0]} `, keys[0])]);
        });

      scenario('misspelt_first_line_after_a_byte_order_mark_refused', [`${BOM}${keys[0]} : x`, ...GOOD], {}, (r) => {
        assert.equal(r.code, 1, r.all);
        if (script === 'preflight') assert.deepEqual(problems(r.stdout), problem('settings', 1, `${keys[0]} `, keys[0]));
        else assert.deepEqual(textLines(r.stderr), [refusal(1, `${keys[0]} `, keys[0])]);
      });

      const [first, shows] = FIRST_LINE[script];
      scenario('first_line_after_a_byte_order_mark_is_read', [BOM + first, ...GOOD.filter((l) => l.split(':')[0] !== first.split(':')[0])],
        { scenario: { comments: [] } }, (r) => {
          assert.equal(r.code, script === 'preflight' ? 1 : 0, r.all);
          assert.match(r.stdout, shows, r.all);
          assert.doesNotMatch(r.all, /is not read/);
        });

      // Lines that hold no setting of the scripts: another key, a comment, an indented line, a value with a colon.
      scenario('normal_spelling_and_other_lines_run', [...GOOD, 'Notes : ours', 'JIRA_KEY: X', `# ${keys[0]} : x`, 'ours:',
        `  ${keys[0]} : x`, `  - ${keys[0]} : x`, `see ${keys[0]} : x`, `note: ${keys[0]} : x`], {}, (r) => {
        assert.equal(r.code, 0, r.all);
        assert.doesNotMatch(r.all, /is not read/);
      });
    });
  }
}

for (const kind of ['sh', 'ps1']) {
  describe(`one misspelt line, ${kind}`, () => {
    const scenario = (name, script, lines, opts, body) => test(name, () => {
      const p = setup(kind, script, lines, opts);
      try { body(p.run(), p); } finally { p.cleanup(); }
    });

    for (const line of ['review_record : off', 'REVIEW_RECORD: off']) {
      scenario(`wait-and-merge does not merge with ${line}`, 'wait-and-merge', [...GOOD, line], { scenario: { comments: [] } }, (r, p) => {
        assert.equal(r.code, 1, r.all);
        assert.deepEqual(textLines(r.stderr), [refusal(GOOD.length + 1, line.split(':')[0], 'review_record')]);
        assert.equal(p.read('gh-log'), '');
      });
    }

    // Only a space or a tab before the colon is refused. Any other blank makes another key, which is not read either.
    scenario('wait-and-merge does not read review_record with a no-break space before the colon', 'wait-and-merge',
      [...GOOD, 'review_record\u00a0: off'], { scenario: { comments: [] } }, (r, p) => {
        assert.equal(r.code, 1, r.all);
        assert.match(r.stderr, /Not merging #7: no "Review: pass at abc1234" comment/);
        assert.doesNotMatch(p.read('gh-log'), /^pr merge/m);
      });

    scenario('preflight does not read a label name with a no-break space before the colon', 'preflight',
      [...GOOD, 'labels:', '  agent_ready\u00a0: other-label'], {}, (r) => {
        assert.match(r.stdout, /^OK +labels: /m, r.all);
      });

    // The settings needed only after the merge are looked at before it.
    scenario('wait-and-merge refuses a misspelt deploy_command before the merge', 'wait-and-merge',
      [...GOOD, 'deploy_command : node deploy.js'], {}, (r, p) => {
        assert.equal(r.code, 1, r.all);
        assert.equal(p.read('gh-log'), '');
      });

    scenario('preflight goes on after a misspelt line and does not call the settings fine', 'preflight',
      [...GOOD, 'usage_limit : 80'], {}, (r) => {
        assert.equal(r.code, 1, r.all);
        assert.deepEqual(problems(r.stdout), problem('settings', GOOD.length + 1, 'usage_limit ', 'usage_limit'));
        assert.doesNotMatch(r.stdout, /^OK +settings/m);
        assert.match(r.stdout, /^OK +git: /m);
        assert.match(r.stdout, /^Not ready: 1 problem\. Agents that passed: fakeok\./m);
      });

    scenario('preflight refuses a misspelt label name', 'preflight',
      [...GOOD, 'labels:', '  agent_ready : agent-ready', '# a note', '  Human_Only: human-only', '  needs_decision\t: needs-decision',
        'ours:', '  agent_ready : x', 'labels.agent_ready : x'], {}, (r) => {
        assert.equal(r.code, 1, r.all);
        assert.deepEqual(problems(r.stdout), [
          ...problem('settings', GOOD.length + 2, 'agent_ready ', 'agent_ready'),
          ...problem('settings', GOOD.length + 4, 'Human_Only', 'human_only'),
          ...problem('settings', GOOD.length + 5, 'needs_decision\t', 'needs_decision'),
        ]);
      });

    scenario('preflight reads the label names under a misspelt labels line too', 'preflight',
      [...GOOD, 'Labels :', '  agent_ready : agent-ready'], {}, (r) => {
        assert.equal(r.code, 1, r.all);
        assert.deepEqual(problems(r.stdout), [
          ...problem('settings', GOOD.length + 1, 'Labels ', 'labels'),
          ...problem('settings', GOOD.length + 2, 'agent_ready ', 'agent_ready'),
        ]);
      });

    for (const wrote of ['agent_command_claude ', 'Agent_Command_claude', 'agent_command_Claude']) {
      // Not the built-in command: the project meant to replace it.
      scenario(`preflight refuses '${wrote}:'`, 'preflight',
        [...GOOD.slice(0, 6), 'agents: claude', `${wrote}: claude -p`], { agent: 'claude' }, (r) => {
          assert.equal(r.code, 1, r.all);
          assert.deepEqual(problems(r.stdout), problem('agent claude', 8, wrote, 'agent_command_claude'));
          assert.match(r.stdout, /^Not ready: 1 problem\. Agents that passed: none\./m);
        });
    }
  });
}
