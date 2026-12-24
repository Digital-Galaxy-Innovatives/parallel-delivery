'use strict';
// Review, preflight, check, board integration, guard fake and pure helper tests for fleet-job.cjs.
const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const {
  scriptsDir,
  jobScript,
  board,
  act,
  rules,
  settings,
  ME,
  HEAD,
  GUARDED_TOOLS,
  baseBrief,
  briefComment,
  inputsForBuild,
  inputsForReview,
  makeFakeAgentTool,
  setupJob,
  parseResult,
  pushBranchFromClone,
  findBash,
} = require('./fleet-job-helpers');

describe('fleet-job', () => {
  test('git_error_names_subcommand_and_no_isCrossRepository', (t) => {
    const brief = baseBrief({ from: 'no-such-branch' });
    const p = setupJob(t, { ghState: { briefComment: briefComment(brief) } });
    const r = p.runCli('build', inputsForBuild(brief));
    assert.equal(r.status, 0, r.stderr);
    const body = p.state().postedComments[0].body;
    assert.equal(parseResult(body).outcome, 'failed');
    assert.doesNotMatch(body, /core\.quotepath/);
    assert.match(body, /git checkout/i);
    assert.doesNotMatch(fs.readFileSync(jobScript, 'utf8'), /isCrossRepository/);
  });

  test('fork_not_reviewed', (t) => {
    const p = setupJob(t, {
      ghState: {
        prsById: {
          34: {
            number: 34,
            state: 'open',
            base: { ref: 'dev', repo: { full_name: 'owner/repo' } },
            head: { sha: HEAD, repo: { full_name: 'stranger/repo' } },
          },
        },
      },
      agents: { codex: 'fs.writeFileSync(o + "/ran", "yes");' },
    });
    const r = p.runCli('review', inputsForReview());
    assert.equal(r.status, 0, r.stderr);
    assert.equal(p.read('ran'), '');
    assert.equal((p.state().postedComments || []).length, 0);
  });

  test('moved_head_not_reviewed', (t) => {
    const p = setupJob(t, {
      ghState: {
        prsById: {
          34: {
            number: 34,
            state: 'open',
            base: { ref: 'dev', repo: { full_name: 'owner/repo' } },
            head: { sha: 'f'.repeat(40), repo: { full_name: 'owner/repo' } },
          },
        },
      },
      agents: { codex: 'fs.writeFileSync(o + "/ran", "yes");' },
    });
    const r = p.runCli('review', inputsForReview());
    assert.equal(r.status, 0, r.stderr);
    assert.equal(p.read('ran'), '');
    assert.equal((p.state().postedComments || []).length, 0);
  });

  test('review_without_verdict_is_failed', (t) => {
    const p2 = setupJob(t, {
      ghState: {
        prsById: {
          34: {
            number: 34,
            state: 'open',
            title: 'Review PR',
            body: 'Details.',
            base: { ref: 'dev', repo: { full_name: 'owner/repo' } },
            head: { sha: HEAD, repo: { full_name: 'owner/repo' } },
          },
        },
      },
      agents: { codex: 'console.log("Looks okay I guess, no verdict line.");' },
    });
    const h2 = pushBranchFromClone(p2, 'feature/fleet-12-review', 'r.txt', 'x\n');
    const st = p2.state();
    st.prsById[34].head.sha = h2;
    p2.writeState(st);
    const r = p2.runCli('review', inputsForReview({ FLEET_INPUT_HEAD: h2 }));
    assert.equal(r.status, 0, r.stderr);
    const posted = p2.state().postedComments[0];
    assert.equal(posted.issue, 34);
    assert.doesNotMatch(posted.body, /^Review:/m);
    const res = parseResult(posted.body);
    assert.equal(res.outcome, 'failed');
    assert.equal('brief' in res, false);
  });

  test('card_without_models_left_out', (t) => {
    const preflightOut = [
      'OK   git: origin answers and has dev',
      'OK   agent claude:claude-sonnet: installed (1.0), signed in, probe passed',
      'OK   agent codex: installed (1.0), signed in, probe passed',
      'FAIL agent agy:agy-1: model refused',
      'Not ready: 1 problem. Agents that passed: claude:claude-sonnet, codex.',
    ].join('\n') + '\n';
    const p = setupJob(t, {
      ghState: {
        openIssues: [{ number: 1, title: 'Delivery status', user: { login: ME }, author_association: 'OWNER', labels: [] }],
      },
      bashCfg: { preflightOut, preflightCode: 1 },
    });
    const r = p.runCli('preflight', {
      FLEET_INPUT_SERVER: 'server-one',
      FLEET_INPUT_JOBS: '4',
      FLEET_INPUT_ACCOUNTS: 'claude=acct1',
    });
    assert.equal(r.status, 0, r.stderr);
    const posted = p.state().postedComments[0];
    assert.equal(posted.issue, 1);
    const m = /^<!-- fleet:card (.*) -->/.exec(posted.body);
    assert.ok(m, posted.body);
    const card = JSON.parse(m[1]);
    assert.equal(card.server, 'server-one');
    assert.equal(card.jobs, 4);
    assert.deepEqual(card.tools, [{ tool: 'claude', models: ['claude-sonnet'], account: 'acct1' }]);
    assert.match(posted.body, /codex/i);
    assert.match(posted.body, /no model|without a model/i);
    // Readable text must not expose the account name.
    const rest = posted.body.split('\n').slice(1).join('\n');
    assert.ok(!rest.includes('acct1'), 'account name must not appear in readable text');
  });

  test('card_goes_on_a_status_issue_only_when_its_author_can_push', (t) => {
    const status = (number, login) => ({ number, title: 'Delivery status', user: { login, type: 'User' }, author_association: 'MEMBER', labels: [] });
    const p = setupJob(t, {
      ghState: { openIssues: [status(3, 'reader'), status(7, 'writer'), status(9, ME)], permissions: { reader: 'read', writer: 'write' } },
      bashCfg: { preflightOut: 'OK   agent claude:model-a: installed (1.0), signed in, probe passed\n', preflightCode: 0 },
    });
    const r = p.runCli('preflight', { FLEET_INPUT_SERVER: 'one', FLEET_INPUT_JOBS: '2', FLEET_INPUT_ACCOUNTS: '' });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(p.state().postedComments.map((c) => c.issue), [7]);
  });

  test('card_is_not_posted_when_the_permission_cannot_be_read', (t) => {
    const p = setupJob(t, {
      ghState: { openIssues: [{ number: 3, title: 'Delivery status', user: { login: 'ann', type: 'User' }, author_association: 'OWNER', labels: [] }] },
      bashCfg: { preflightOut: 'OK   agent claude:model-a: installed (1.0), signed in, probe passed\n', preflightCode: 0 },
    });
    const r = p.runCli('preflight', { FLEET_INPUT_SERVER: 'one', FLEET_INPUT_JOBS: '2', FLEET_INPUT_ACCOUNTS: '' });
    assert.equal(r.status, 1, r.stderr);
    assert.match(r.stderr, /could not read whether ann can push to this repository/);
    assert.equal(p.state().postedComments, undefined);
    assert.equal(p.state().createdIssues, undefined, 'no second status issue');
  });

  test('card_accepted_by_the_board and result_accepted_by_the_board and brief_from_the_pass_accepted', async (t) => {
    // 1. Run preflight to produce a real card comment.
    const p = setupJob(t, {
      ghState: {
        openIssues: [{ number: 1, title: 'Delivery status', user: { login: ME }, author_association: 'OWNER', labels: [] }],
      },
      bashCfg: {
        preflightOut: 'OK   agent claude:model-a: installed (1.0), signed in, probe passed\n',
        preflightCode: 0,
      },
    });
    const pf = p.runCli('preflight', {
      FLEET_INPUT_SERVER: 'one',
      FLEET_INPUT_JOBS: '2',
      FLEET_INPUT_ACCOUNTS: '',
    });
    assert.equal(pf.status, 0, pf.stderr);
    const cardBody = p.state().postedComments[0].body;

    // 2. Run the real act.cjs perform() to generate a brief comment & workflow inputs.
    const now = Date.now();
    const cfg = settings.parse('fleet: on\nworking_branch: dev\nrelease_branch: main\nagents: claude:model-a\n');
    const cardSnap = board.snapshot({
      me: ME,
      issues: [
        { number: 1, title: 'Delivery status', user: { login: ME }, author_association: 'OWNER', labels: [], assignees: [], comments: 1 },
        { number: 12, title: 'Build story', user: { login: ME }, author_association: 'OWNER', labels: [{ name: 'agent-ready' }], assignees: [], comments: 0 },
      ],
      comments: {
        1: [{ id: 100, user: { login: ME }, author_association: 'OWNER', body: cardBody, created_at: new Date(now).toISOString() }],
      },
      prs: [],
      head: HEAD,
      merged: [],
      jobRuns: [],
      headRuns: [],
      remoteBranches: ['dev'],
      lock: null,
      counts: board.counter(ME),
    }, cfg, now);
    assert.deepEqual(cardSnap.bad, []);
    assert.equal(cardSnap.cards.length, 1);
    assert.equal(cardSnap.cards[0].server, 'one');
    assert.equal(cardSnap.cards[0].tools[0].account, 'one-claude');

    const planned = rules.plan(cardSnap, {
      start: [{ issue: 12, brief: 'Build feature 12.', tool: 'claude', model: 'model-a', effort: 'high', reason: 'ready' }],
      fixes: [],
      retries: [],
      reviews: [],
      status: '',
    });
    let postedBrief = null;
    let dispatchedInputs = null;
    const fakeGhObj = {
      addLabels: () => {},
      assign: () => {},
      issue: () => ({ assignees: [{ login: ME }] }),
      comment: (issue, body) => {
        if (issue === 12) postedBrief = { id: 900, issue_url: 'https://api.github.com/repos/owner/repo/issues/12', user: { login: ME }, author_association: 'OWNER', body, created_at: new Date(now).toISOString() };
        return 900;
      },
      comments: () => (postedBrief ? [postedBrief] : []),
      editComment: () => {},
      startWorkflow: (file, inputs) => {
        if (file === 'fleet-build.yml') dispatchedInputs = inputs;
      },
    };
    await act.perform(cardSnap, planned, {
      gh: fakeGhObj, root: p.root, scripts: scriptsDir, dryRun: false, say: () => {}, refused: [], paragraph: '', down: false,
    });
    assert.ok(postedBrief && dispatchedInputs, 'act.perform should post brief and start fleet-build.yml');

    // 3. Feed the exact brief comment and workflow inputs from act.perform into fleet-job.cjs.
    const pBuild = setupJob(t, {
      ghState: { briefId: 900, briefComment: postedBrief },
      agents: {
        claude: `
          fs.writeFileSync('built.txt', 'ok\\n');
          git('add', 'built.txt');
          git('commit', '-q', '-m', 'built');
          console.log('Completed story 12.');
        `,
      },
    });
    const envInputs = Object.fromEntries(Object.entries(dispatchedInputs).map(([k, v]) => [`FLEET_INPUT_${k.toUpperCase()}`, String(v)]));
    const buildRun = pBuild.runCli('build', envInputs);
    assert.equal(buildRun.status, 0, buildRun.stderr);
    const resultBody = pBuild.state().postedComments[0].body;

    // 4. Feed both brief and result back into real board.cjs snapshot.
    const finalSnap = board.snapshot({
      me: ME,
      issues: [
        { number: 1, title: 'Delivery status', user: { login: ME }, author_association: 'OWNER', labels: [], assignees: [], comments: 1 },
        { number: 12, title: 'Build story', user: { login: ME }, author_association: 'OWNER', labels: [{ name: 'fleet' }], assignees: [{ login: ME }], comments: 2 },
      ],
      comments: {
        1: [{ id: 100, user: { login: ME }, author_association: 'OWNER', body: cardBody, created_at: new Date(now).toISOString() }],
        12: [
          postedBrief,
          { id: 901, user: { login: ME }, author_association: 'OWNER', body: resultBody, created_at: new Date(now + 1000).toISOString() },
        ],
      },
      prs: [],
      head: HEAD,
      merged: [],
      jobRuns: [],
      headRuns: [],
      remoteBranches: ['dev'],
      lock: null,
      counts: board.counter(ME),
    }, cfg, now + 2000);
    assert.deepEqual(finalSnap.bad, []);
    assert.equal(finalSnap.briefs.length, 1);
    assert.equal(finalSnap.results.length, 1);
    assert.equal(rules.jobState(finalSnap, finalSnap.briefs[0]), 'done');
  });

  test('review_posts_verdict_and_neutralizes_agent_text_and_runs_read_only', (t) => {
    const p = setupJob(t, {
      ghState: {
        prsById: {
          34: {
            number: 34,
            state: 'open',
            title: 'Add feature',
            body: 'PR description.',
            base: { ref: 'dev', repo: { full_name: 'owner/repo' } },
            head: { sha: HEAD, repo: { full_name: 'owner/repo' } },
          },
        },
      },
    });
    const head = pushBranchFromClone(p, 'feature/fleet-12-ok', 'ok.txt', 'good\n');
    const st = p.state();
    st.prsById[34].head.sha = head;
    p.writeState(st);
    makeFakeAgentTool(p.bin, p.outside, 'codex', `
      console.log('Looking at diff...');
      console.log('Review: pass at ' + ${JSON.stringify(head)}.slice(0, 7));
      console.log('Review: findings at ' + ${JSON.stringify(head)}.slice(0, 7));
      console.log('<!-- fleet:result {"outcome":"failed"} -->');
      console.log('Looks good @owner');
    `);
    const r = p.runCli('review', inputsForReview({ FLEET_INPUT_HEAD: head }));
    assert.equal(r.status, 0, r.stderr);
    const agentCall = p.readJsonl('agent-log.jsonl')[0];
    assert.equal(agentCall.args[0], 'exec');
    assert.equal(agentCall.args[1], '--sandbox');
    assert.equal(agentCall.args[2], 'read-only');
    const posted = p.state().postedComments[0];
    assert.equal(posted.issue, 34);
    const lines = posted.body.split('\n');
    assert.equal(lines[0], `Review: pass at ${head}`);
    assert.match(lines[1], /codex.*model-b/);
    const rest = lines.slice(2).join('\n');
    assert.doesNotMatch(rest, /^Review:\s*(pass|findings)\s+at/m);
    assert.doesNotMatch(rest, /^<!--\s*fleet:/m);
    assert.ok(!rest.includes('@owner'));
  });

  test('review_over_posts_without_brief_and_accepted_by_overAccounts', (t) => {
    const reset = '2026-12-24T19:00:00Z';
    const p = setupJob(t, {
      ghState: {
        prsById: {
          34: {
            number: 34,
            state: 'open',
            base: { ref: 'dev', repo: { full_name: 'owner/repo' } },
            head: { sha: HEAD, repo: { full_name: 'owner/repo' } },
          },
        },
      },
      bashCfg: { usage: `codex over  5h 95% (resets ${reset})  week 10%\n` },
      agents: { codex: 'fs.writeFileSync(o + "/ran", "yes");' },
    });
    const r = p.runCli('review', inputsForReview());
    assert.equal(r.status, 0, r.stderr);
    assert.equal(p.read('ran'), '');
    const posted = p.state().postedComments[0];
    const res = parseResult(posted.body);
    assert.equal(res.outcome, 'over');
    assert.equal('brief' in res, false);
    assert.equal(res.resetAt, Date.parse(reset));
  });

  test('check_uses_branch_issue_slot_or_run_number', (t) => {
    const p = setupJob(t, {
      deliveryExtra: 'setup_command: echo setup-$FLEET_SLOT-$FLEET_PORT_BASE-$FLEET_DB_SUFFIX\n',
      checkCommand: 'echo check-$FLEET_SLOT-$FLEET_PORT_BASE-$FLEET_DB_SUFFIX',
    });
    const r1 = p.runCli('check', { GITHUB_REF_NAME: 'feature/sk-42-something', GITHUB_RUN_NUMBER: '7' });
    assert.equal(r1.status, 0, r1.stderr);
    assert.match(r1.stdout, /setup-642-20850-_c42/);
    assert.match(r1.stdout, /check-642-20850-_c42/);
    const r2 = p.runCli('check', { GITHUB_REF_NAME: 'dev', GITHUB_RUN_NUMBER: '7' });
    assert.equal(r2.status, 0, r2.stderr);
    assert.match(r2.stdout, /setup-607-20150-_c7/);
    assert.match(r2.stdout, /check-607-20150-_c7/);
  });

  test('card_leaves_out_unsupported_tools', (t) => {
    const preflightOut = [
      'OK   agent claude:claude-sonnet: installed (1.0), signed in, probe passed',
      'OK   agent gemini:gemini-2.5: installed (1.0), signed in, probe passed',
      'OK   agent agy:agy-1: installed (1.0), signed in, probe passed',
    ].join('\n') + '\n';
    const p = setupJob(t, {
      ghState: {
        openIssues: [{ number: 1, title: 'Delivery status', user: { login: ME }, author_association: 'OWNER', labels: [] }],
      },
      bashCfg: { preflightOut, preflightCode: 0 },
    });
    const r = p.runCli('preflight', {
      FLEET_INPUT_SERVER: 'server-one',
      FLEET_INPUT_JOBS: '4',
      FLEET_INPUT_ACCOUNTS: '',
    });
    assert.equal(r.status, 0, r.stderr);
    const posted = p.state().postedComments[0];
    const m = /^<!-- fleet:card (.*) -->/.exec(posted.body);
    assert.ok(m, posted.body);
    const card = JSON.parse(m[1]);
    assert.deepEqual(card.tools.map((x) => x.tool), ['claude', 'agy']);
    assert.ok(
      posted.body.split('\n').includes('Left out (fleet jobs run only claude, codex and agy): gemini.'),
      `expected exact left-out line in:\n${posted.body}`,
    );
  });
});

describe('fleet-job helpers', () => {
  const job = require(jobScript);

  test('cleanEnv removes tokens and ACTIONS_* for all, and GITHUB_* files for untrusted', () => {
    const raw = {
      PATH: '/usr/bin',
      GH_TOKEN: 'a',
      gh_token: 'b',
      GITHUB_TOKEN: 'c',
      GH_ENTERPRISE_TOKEN: 'd',
      GITHUB_ENTERPRISE_TOKEN: 'e',
      FLEET_HUB_TOKEN: 'f',
      ACTIONS_RUNTIME_TOKEN: 'g',
      actions_step: 'h',
      GITHUB_ENV: 'i',
      GITHUB_PATH: 'j',
      GITHUB_OUTPUT: 'k',
      GITHUB_STATE: 'l',
      GITHUB_STEP_SUMMARY: 'm',
    };
    const cleaned = job.cleanEnv(raw);
    assert.equal(cleaned.PATH, '/usr/bin');
    for (const k of [
      'GH_TOKEN', 'gh_token', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN',
      'FLEET_HUB_TOKEN', 'ACTIONS_RUNTIME_TOKEN', 'actions_step',
      'GITHUB_ENV', 'GITHUB_PATH', 'GITHUB_OUTPUT', 'GITHUB_STATE', 'GITHUB_STEP_SUMMARY',
    ]) {
      assert.equal(cleaned[k], undefined, `expected ${k} to be stripped`);
    }
  });

  test('validateInputs enforces board.cjs and fleet-server.cjs shapes without echoing values', () => {
    const validBuild = inputsForBuild(baseBrief());
    const parsed = job.validateInputs('build', validBuild);
    assert.equal(parsed.issue, 12);
    assert.equal(parsed.brief, 900);
    assert.throws(() => job.validateInputs('build', { ...validBuild, FLEET_INPUT_ISSUE: 'secret-bad-val' }), (e) => !e.message.includes('secret-bad-val'));
    assert.throws(() => job.validateInputs('build', { ...validBuild, FLEET_INPUT_BRANCH: 'bad..branch' }));
    assert.throws(() => job.validateInputs('build', { ...validBuild, FLEET_INPUT_RUNNER: '["fleet","agent-claude"]' }));
    assert.throws(() => job.validateInputs('review', inputsForReview({ FLEET_INPUT_HEAD: 'abc123' })));
    assert.equal(job.validateInputs('review', inputsForReview({ FLEET_INPUT_ISSUE: '' })).issue, null);
    assert.equal(job.validateInputs('preflight', { FLEET_INPUT_SERVER: 'srv-1', FLEET_INPUT_JOBS: '50', FLEET_INPUT_ACCOUNTS: 'claude=a,codex=b' }).accounts.get('codex'), 'b');
    assert.throws(() => job.validateInputs('preflight', { FLEET_INPUT_SERVER: 'SRV', FLEET_INPUT_JOBS: '5', FLEET_INPUT_ACCOUNTS: '' }));
    assert.throws(() => job.validateInputs('preflight', { FLEET_INPUT_SERVER: 'srv', FLEET_INPUT_JOBS: '51', FLEET_INPUT_ACCOUNTS: '' }));
    assert.throws(() => job.validateInputs('preflight', { FLEET_INPUT_SERVER: 'srv', FLEET_INPUT_JOBS: '1', FLEET_INPUT_ACCOUNTS: 'claude=UPPER' }));
  });

  test('verifyBrief rejects wrong author, issue, marker, or mismatched input', () => {
    const brief = baseBrief();
    const ok = job.verifyBrief(briefComment(brief, 'Do work.'), job.validateInputs('build', inputsForBuild(brief)), ME);
    assert.equal(ok.text, 'Do work.');
    assert.ok(job.verifyBrief(briefComment(brief, 'x', { author: 'other' }), job.validateInputs('build', inputsForBuild(brief)), ME).error);
    assert.ok(job.verifyBrief(briefComment(brief, 'x', { issue: 99 }), job.validateInputs('build', inputsForBuild(brief)), ME).error);
    assert.ok(job.verifyBrief(briefComment({ ...brief, effort: 'low' }, 'x'), job.validateInputs('build', inputsForBuild(brief)), ME).error);
  });

  test('parseUsage handles over, fleet_usage_limit, resetAt and unknown', () => {
    const r = '2026-12-24T15:00:00Z';
    assert.deepEqual(job.parseUsage('agy unknown\n', 'agy', { usageLimit: 90, fleetUsageLimit: 70 }), { over: false, resetAt: null });
    assert.deepEqual(job.parseUsage(`codex ok  5h 70% (resets ${r})  week 10%\n`, 'codex', { usageLimit: 90, fleetUsageLimit: 70 }), { over: true, resetAt: Date.parse(r) });
    assert.deepEqual(job.parseUsage(`codex unknown  5h 75% (resets ${r})  week unknown\n`, 'codex', { usageLimit: 90, fleetUsageLimit: 70 }), { over: true, resetAt: Date.parse(r) });
    assert.deepEqual(job.parseUsage(`claude over  5h unknown  week unknown  limit hit until ${r}\n`, 'claude', { usageLimit: 90, fleetUsageLimit: 70 }), { over: true, resetAt: Date.parse(r) });
    assert.deepEqual(job.parseUsage(`claude ok  5h 69% (resets ${r})  week 20%\n`, 'claude', { usageLimit: 90, fleetUsageLimit: 70 }), { over: false, resetAt: null });
    assert.deepEqual(job.parseUsage(`claude ok  5h 10%\nclaude:other over  5h 100%  limit hit until ${r}\n`, 'claude', { model: 'model-a', usageLimit: 90, fleetUsageLimit: 70 }), { over: false, resetAt: null });
    assert.deepEqual(job.parseUsage(`claude ok  5h 10%\nclaude:model-a over  5h 100%  limit hit until ${r}\n`, 'claude', { model: 'model-a', usageLimit: 90, fleetUsageLimit: 70 }), { over: true, resetAt: Date.parse(r) });
    assert.deepEqual(job.parseUsage(`claude ok  5h 75% (resets ${r})  week 20%\n`, 'claude', { model: 'model-a', usageLimit: 90, fleetUsageLimit: 70, checkLimits: false }), { over: false, resetAt: null });
  });

  test('buildAgentCommand enforces allow list, read-only review, template splitting and forbidden flags', () => {
    const cfg = job.parseConfig('working_branch: dev\ncheck_command: npm test\nsetup_command: npm ci\n');
    const claude = job.buildAgentCommand({ mode: 'build', tool: 'claude', model: 'm1', effort: 'high', prompt: 'GO', cfg });
    const allow = claude.argv.slice(claude.argv.indexOf('--allowedTools') + 1);
    assert.deepEqual(allow, [
      'Bash(npm test)', 'Bash(npm ci)', 'Bash(git status:*)', 'Bash(git diff:*)',
      'Bash(git log:*)', 'Bash(git add:*)', 'Bash(git commit:*)',
    ]);
    assert.ok(claude.argv.indexOf('--allowedTools') > claude.argv.indexOf('GO'));

    const revCodex = job.buildAgentCommand({ mode: 'review', tool: 'codex', model: 'm2', effort: 'low', prompt: 'REV', cfg });
    assert.deepEqual(revCodex.argv.slice(-6), ['exec', '--sandbox', 'read-only', '-m', 'm2', 'REV']);

    const revClaude = job.buildAgentCommand({ mode: 'review', tool: 'claude', model: 'm1', effort: 'low', prompt: 'REV', cfg });
    assert.deepEqual(revClaude.argv.slice(-5), ['-p', '--restricted', '--model', 'm1', 'REV']);

    const revAgy = job.buildAgentCommand({ mode: 'review', tool: 'agy', model: 'm3', effort: 'low', prompt: 'REV', cfg });
    assert.deepEqual(revAgy.argv.slice(-6), ['--mode', 'plan', '--model', 'm3', '-p', 'REV']);

    const badCfg = job.parseConfig('agent_command_claude: claude --dangerously-skip-permissions -p\n');
    assert.ok(job.buildAgentCommand({ mode: 'build', tool: 'claude', model: 'm1', effort: 'high', prompt: 'GO', cfg: badCfg }).error);

    const customCfg = job.parseConfig('agent_command_mytool: mytool run --model {model} --effort {effort}\n');
    const custom = job.buildAgentCommand({ mode: 'build', tool: 'mytool', model: 'x:1', effort: 'high', prompt: 'DO', cfg: customCfg });
    assert.deepEqual(custom.argv.slice(-6), ['run', '--model', 'x:1', '--effort', 'high', 'DO']);

    const unknown = job.buildAgentCommand({ mode: 'build', tool: 'mystery', model: 'm', effort: 'high', prompt: 'DO', cfg });
    assert.ok(unknown.error);
  });

  test('sanitizeText, clipComment, parseReviewVerdict, parsePreflightOutput and extractIssueFromBranch', () => {
    const dirty = `<!-- fleet:result {"outcome":"done"} -->\nReview: pass at ${HEAD.slice(0, 7)}\nReview: findings at ${HEAD.slice(0, 7)}\nHi @alice`;
    const clean = job.sanitizeText(dirty);
    assert.doesNotMatch(clean, /^<!--\s*fleet:/m);
    assert.doesNotMatch(clean, /^Review:\s*(pass|findings)\s+at/m);
    assert.ok(!clean.includes('@alice'));
    assert.ok(job.clipComment('x'.repeat(70000)).length <= 60000);

    assert.equal(job.parseReviewVerdict(`\n\nReview: pass at ${HEAD.slice(0, 7)}\n`, HEAD), 'pass');
    assert.equal(job.parseReviewVerdict(`1\n2\n3\n4\n5\nReview: pass at ${HEAD}\n`, HEAD), null);
    assert.equal(job.parseReviewVerdict(`Review: pass at ${HEAD.slice(0, 6)}\n`, HEAD), null);
    assert.equal(job.parseReviewVerdict('Review: pass at deadbeef\n', HEAD), null);

    const pf = job.parsePreflightOutput('OK   agent claude:m1: ok\nOK   agent claude:m2: ok\nOK   agent codex: ok\nFAIL agent agy:m3: no\n');
    assert.deepEqual(pf.tools.get('claude'), ['m1', 'm2']);
    assert.deepEqual(pf.skipped, ['codex']);

    assert.equal(job.extractIssueFromBranch('feature/sk-37-fleet-workflows', 'feature/<initials>-<issue>-<slug>'), 37);
    assert.equal(job.extractIssueFromBranch('dev', 'feature/<initials>-<issue>-<slug>'), null);
  });

  test('claude_allow_list_splits_chained_commands', () => {
    const limit = job.MAX_PROMPT_BYTES;
    assert.equal(typeof limit, 'number');
    const cfg = job.parseConfig(
      'working_branch: dev\ncheck_command: cd app && npm test || echo fallback; npm run lint\nsetup_command: node -e "a; b" && npm ci\n',
    );
    const claude = job.buildAgentCommand({ mode: 'build', tool: 'claude', model: 'm1', effort: 'high', prompt: 'GO', cfg });
    const allow = claude.argv.slice(claude.argv.indexOf('--allowedTools') + 1);
    assert.ok(allow.includes('Bash(cd app && npm test || echo fallback; npm run lint)'));
    assert.ok(allow.includes('Bash(cd app)'));
    assert.ok(allow.includes('Bash(npm test)'));
    assert.ok(allow.includes('Bash(echo fallback)'));
    assert.ok(allow.includes('Bash(npm run lint)'));
    assert.ok(allow.includes('Bash(node -e "a; b" && npm ci)'));
    assert.ok(allow.includes('Bash(node -e "a; b")'));
    assert.ok(allow.includes('Bash(npm ci)'));

    // Pure helper checks for buildPrompt, reviewPrompt, truncateBytes and conflict markers.
    const prompt = job.buildPrompt({
      briefText: '-p start-with-dash',
      issueData: { number: 12, title: 'T', body: 'B'.repeat(limit + 20000) },
      agentsMd: 'A'.repeat(limit + 20000),
      branch: 'feature/sk-12-x',
      from: 'dev',
      effort: 'high',
      checkCommand: 'npm test',
      prTemplate: 'PR',
      conflictFiles: ['a.txt'],
      workingBranch: 'dev',
    });
    assert.ok(!prompt.startsWith('-'));
    assert.match(prompt, /^--- BEGIN ISSUE.*---$/m);
    assert.match(prompt, /^--- END ISSUE ---$/m);
    assert.match(prompt, /a\.txt/);
    assert.ok(Buffer.byteLength(prompt, 'utf8') <= limit);
    assert.match(prompt, /\[shortened/i);

    const rp = job.reviewPrompt({
      prData: { number: 34, title: 'PR', body: 'Body' },
      issueData: null,
      diffText: '+line',
      diffFile: null,
      head: HEAD,
      effort: 'medium',
      reviewGuide: 'G',
      reviewChecklist: 'C',
    });
    assert.match(rp, /^Review pull request #34/m);
    assert.match(rp, /^--- BEGIN STORY \/ PULL REQUEST.*---$/m);
    assert.match(rp, /^--- END STORY \/ PULL REQUEST ---$/m);

    const truncated = job.truncateBytes('héllo'.repeat(20), 45);
    assert.ok(Buffer.byteLength(truncated, 'utf8') <= 45);
    assert.ok(!truncated.includes('\uFFFD'), 'must not split UTF-8 character');

    const tmpMarker = fs.mkdtempSync(path.join(os.tmpdir(), 'fj-mk-'));
    try {
      const f1 = path.join(tmpMarker, 'conflict.txt');
      const f2 = path.join(tmpMarker, 'clean.txt');
      const f3 = path.join(tmpMarker, 'heading.txt');
      const f4 = path.join(tmpMarker, 'wide.txt');
      fs.writeFileSync(f1, 'a\n<<<<<<< HEAD\nb\n=======\nc\n>>>>>>> origin/dev\n');
      fs.writeFileSync(f2, 'a\nb\nc\n');
      fs.writeFileSync(f3, 'Title\n====================\nBody\n');
      fs.writeFileSync(f4, 'a\n<<<<<<<<<<<<<<<<<<<< HEAD\nb\n');
      assert.equal(job.hasConflictMarker(f1), true);
      assert.equal(job.hasConflictMarker(f2), false);
      assert.equal(job.hasConflictMarker(f3), false);
      assert.equal(job.hasConflictMarker(f4), true);
      assert.equal(job.hasConflictMarker(path.join(tmpMarker, 'missing.txt')), false);
    } finally {
      fs.rmSync(tmpMarker, { recursive: true, force: true });
    }
  });

  test('prompt_limit_matches_platform', () => {
    const expected = process.platform === 'win32' ? 28000 : 100000;
    assert.equal(job.MAX_PROMPT_BYTES, expected);
  });

  test('guard_fakes_fail_loudly_for_unrequested_tools', (t) => {
    const bash = findBash();
    const p = setupJob(t, { gh: false });
    for (const tool of GUARDED_TOOLS) {
      const r = spawnSync(bash, ['-c', `${tool} --version`], {
        cwd: p.root,
        env: p.env(),
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      assert.equal(r.status, 99, `${tool}: expected guard exit 99, got ${r.status} (${r.stderr})`);
      assert.match(r.stderr, new RegExp(`guard: unexpected call to ${tool}`));
    }
    // Default setupJob fake gh also fails loudly on an unrequested subcommand.
    const pGh = setupJob(t);
    const rGh = spawnSync(bash, ['-c', 'gh unexpected-subcommand'], {
      cwd: pGh.root,
      env: pGh.env(),
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    assert.equal(rGh.status, 1, `gh: expected exit 1, got ${rGh.status} (${rGh.stderr})`);
    assert.match(rGh.stderr, /fake gh: unexpected call: unexpected-subcommand/);
  });

  test('never_forces source check', () => {
    const src = fs.readFileSync(jobScript, 'utf8');
    assert.doesNotMatch(src, /['"](--force|-f|--force-with-lease)['"]/);
  });
});
