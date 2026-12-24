'use strict';
// Core build tests for fleet-job.cjs: brief verification, usage limits, branches, commits and checks.
const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const {
  ME,
  baseBrief,
  briefComment,
  inputsForBuild,
  setupJob,
  parseResult,
  pushBranchFromClone,
  git,
} = require('./fleet-job-helpers');

describe('fleet-job', () => {
  test('forged_brief_is_refused', (t) => {
    const brief = baseBrief();
    const cases = [
      { label: 'another author', comment: briefComment(brief, 'Do it.', { author: 'mallory' }) },
      { label: 'another issue', comment: briefComment(brief, 'Do it.', { issue: 99 }) },
      { label: 'changed input (model)', comment: briefComment({ ...brief, model: 'model-x' }, 'Do it.') },
      { label: 'changed input (runner)', comment: briefComment({ ...brief, runner: ['fleet', 'server-two', 'agent-claude'] }, 'Do it.') },
    ];
    const p = setupJob(t);
    for (const c of cases) {
      p.writeState({ me: ME, briefId: 900, briefComment: c.comment });
      const r = p.runCli('build', inputsForBuild(brief));
      assert.equal(r.status, 1, `${c.label}: expected exit 1, got ${r.status} (${r.stderr})`);
      assert.equal((p.state().postedComments || []).length, 0, `${c.label}: must post nothing`);
    }
  });

  test('over_posts_result_and_starts_no_agent', (t) => {
    const brief = baseBrief();
    const reset = '2026-12-24T15:00:00Z';
    const p = setupJob(t, {
      ghState: { briefComment: briefComment(brief) },
      bashCfg: { usage: `claude over  5h 95% (resets ${reset})  week 10%\n` },
      agents: { claude: 'fs.writeFileSync(o + "/ran", "yes"); process.exit(0);' },
    });
    const r = p.runCli('build', inputsForBuild(brief));
    assert.equal(r.status, 0, r.stderr);
    assert.equal(p.read('ran'), '');
    const posted = p.state().postedComments || [];
    assert.equal(posted.length, 1);
    assert.equal(posted[0].issue, 12);
    const res = parseResult(posted[0].body);
    assert.equal(res.brief, 900);
    assert.equal(res.outcome, 'over');
    assert.equal(res.resetAt, Date.parse(reset));
    assert.equal('account' in res, false);
  });

  test('fleet_limit_below_people_limit', (t) => {
    const brief = baseBrief();
    const reset = '2026-12-24T16:00:00Z';
    const p = setupJob(t, {
      deliveryExtra: 'usage_limit: 90\nfleet_usage_limit: 70\n',
      ghState: { briefComment: briefComment(brief) },
      bashCfg: { usage: `claude ok  5h 70% (resets ${reset})  week 20%\n` },
      agents: { claude: 'fs.writeFileSync(o + "/ran", "yes"); process.exit(0);' },
    });
    const r = p.runCli('build', inputsForBuild(brief));
    assert.equal(r.status, 0, r.stderr);
    assert.equal(p.read('ran'), '');
    const res = parseResult(p.state().postedComments[0].body);
    assert.equal(res.outcome, 'over');
    assert.equal(res.resetAt, Date.parse(reset));
  });

  test('over_after_the_run', (t) => {
    const brief = baseBrief();
    const reset = '2026-12-24T17:00:00Z';
    const p = setupJob(t, {
      ghState: { briefComment: briefComment(brief) },
      bashCfg: {
        usage: [
          'claude ok  5h 10% (resets 2026-12-24T12:00:00Z)  week 20%\n',
          `claude over  5h 100% (resets ${reset})  week 20%  limit hit until ${reset}\n`,
        ],
      },
      agents: {
        claude: `
          fs.writeFileSync('partial.txt', 'saved work\\n');
          git('add', 'partial.txt');
          git('commit', '-q', '-m', 'partial');
          console.log('hit usage limit');
          process.exit(1);
        `,
      },
    });
    const r = p.runCli('build', inputsForBuild(brief));
    assert.equal(r.status, 0, r.stderr);
    const res = parseResult(p.state().postedComments[0].body);
    assert.equal(res.outcome, 'over');
    assert.equal(res.resetAt, Date.parse(reset));
    // Partial work was still pushed.
    const log = git(p.remote, 'log', '--oneline', `refs/heads/${brief.branch}`);
    assert.match(log, /partial/);
  });

  test('continues_a_pushed_branch', (t) => {
    const brief = baseBrief();
    const p = setupJob(t, {
      ghState: { briefComment: briefComment(brief) },
      agents: {
        claude: `
          const prev = fs.readFileSync('existing.txt', 'utf8');
          fs.writeFileSync('existing.txt', prev + 'more\\n');
          git('add', 'existing.txt');
          git('commit', '-q', '-m', 'continue work');
          console.log('Done continuing.');
        `,
      },
    });
    pushBranchFromClone(p, brief.branch, 'existing.txt', 'first\n');
    const r = p.runCli('build', inputsForBuild(brief));
    assert.equal(r.status, 0, r.stderr);
    assert.equal(parseResult(p.state().postedComments[0].body).outcome, 'done');
    const content = git(p.remote, 'show', `refs/heads/${brief.branch}:existing.txt`);
    assert.equal(content, 'first\nmore\n');
  });

  test('never_forces', (t) => {
    const brief = baseBrief();
    const p = setupJob(t, {
      ghState: { briefComment: briefComment(brief) },
      agents: {
        claude: `
          const path = require('node:path');
          const tmp = path.dirname(o);
          const remote = path.join(tmp, 'remote.git');
          const other = fs.mkdtempSync(path.join(tmp, 'race-'));
          git('clone', '-q', '-b', ${JSON.stringify(brief.branch)}, remote, other);
          fs.writeFileSync(path.join(other, 'remote-only.txt'), 'keep me\\n');
          cp.execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'add', 'remote-only.txt'], { cwd: other });
          cp.execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '-m', 'remote commit'], { cwd: other });
          cp.execFileSync('git', ['push', '-q', 'origin', ${JSON.stringify(brief.branch)}], { cwd: other });
          fs.writeFileSync('work.txt', 'local\\n');
          git('add', 'work.txt');
          git('commit', '-q', '-m', 'local work');
        `,
      },
    });
    const r = p.runCli('build', inputsForBuild(brief));
    assert.equal(r.status, 0, r.stderr);
    assert.equal(parseResult(p.state().postedComments[0].body).outcome, 'failed');
    const remoteFile = git(p.remote, 'show', `refs/heads/${brief.branch}:remote-only.txt`);
    assert.equal(remoteFile, 'keep me\n');
  });

  test('working_branch_refused', (t) => {
    const p = setupJob(t, {
      agents: { claude: 'fs.writeFileSync(o + "/ran", "yes");' },
    });
    for (const branch of ['dev', 'main']) {
      const brief = baseBrief({ branch });
      p.writeState({ me: ME, briefId: 900, briefComment: briefComment(brief) });
      const r = p.runCli('build', inputsForBuild(brief));
      assert.equal(r.status, 0, r.stderr);
      assert.equal(p.read('ran'), '');
      const posted = p.state().postedComments[0];
      assert.equal(parseResult(posted.body).outcome, 'failed');
      assert.match(posted.body, new RegExp(branch));
    }
  });

  test('uncommitted_work_is_committed', (t) => {
    const brief = baseBrief();
    const p = setupJob(t, {
      ghState: { briefComment: briefComment(brief) },
      agents: {
        claude: `
          fs.writeFileSync('uncommitted.txt', 'from sandbox\\n');
          console.log('Finished without committing.');
        `,
      },
    });
    const r = p.runCli('build', inputsForBuild(brief));
    assert.equal(r.status, 0, r.stderr);
    assert.equal(parseResult(p.state().postedComments[0].body).outcome, 'done');
    const msg = git(p.remote, 'log', '-1', '--format=%s', `refs/heads/${brief.branch}`).trim();
    assert.equal(msg, 'Story #12: build');
    assert.equal(git(p.remote, 'show', `refs/heads/${brief.branch}:uncommitted.txt`), 'from sandbox\n');
  });

  test('no_commit_is_failed', (t) => {
    const brief = baseBrief();
    const p = setupJob(t, {
      ghState: { briefComment: briefComment(brief) },
      agents: { claude: 'console.log("Did nothing.");' },
    });
    const r = p.runCli('build', inputsForBuild(brief));
    assert.equal(r.status, 0, r.stderr);
    const posted = p.state().postedComments[0];
    assert.equal(parseResult(posted.body).outcome, 'failed');
    assert.match(posted.body, /no commit/i);

    // Also for a fix on an existing pushed branch with no new commit.
    const fixBrief = baseBrief({ kind: 'fix', branch: 'feature/fleet-12-fix-a1', from: 'feature/fleet-12-fix-a1' });
    pushBranchFromClone(p, fixBrief.branch, 'already.txt', 'v1\n');
    p.writeState({ me: ME, briefId: 900, briefComment: briefComment(fixBrief) });
    const r2 = p.runCli('build', inputsForBuild(fixBrief));
    assert.equal(r2.status, 0, r2.stderr);
    assert.equal(parseResult(p.state().postedComments[0].body).outcome, 'failed');
  });

  test('second_build_attempt_checks_commits_against_working_branch', (t) => {
    const branch = 'feature/fleet-12-attempt2';
    const brief = baseBrief({ attempt: 2, kind: 'build', branch, from: branch });

    // 1. Existing commit beyond dev, agent adds nothing, usage ok -> proceeds to check & PR (done).
    const pDone = setupJob(t, {
      ghState: { briefComment: briefComment(brief) },
      bashCfg: { usage: 'claude ok  5h 10%  week 10%\n' },
      agents: { claude: 'console.log("Nothing left to add.");' },
    });
    pushBranchFromClone(pDone, branch, 'first.txt', 'already done\n');
    const rDone = pDone.runCli('build', inputsForBuild(brief));
    assert.equal(rDone.status, 0, rDone.stderr);
    assert.equal(parseResult(pDone.state().postedComments[0].body).outcome, 'done', pDone.state().postedComments[0].body);
    assert.match(pDone.read('check-log'), /ran/);
    assert.equal(pDone.state().createdPrs.length, 1);

    // 2. Existing commit beyond dev, agent adds nothing, usage over -> still returns over first.
    const reset = '2026-12-24T17:00:00Z';
    const pOver = setupJob(t, {
      ghState: { briefComment: briefComment(brief) },
      bashCfg: {
        usage: [
          'claude ok  5h 10%  week 10%\n',
          `claude over  5h 100%  limit hit until ${reset}\n`,
        ],
      },
      agents: { claude: 'console.log("Hit limit before committing.");' },
    });
    pushBranchFromClone(pOver, branch, 'first.txt', 'already done\n');
    const rOver = pOver.runCli('build', inputsForBuild(brief));
    assert.equal(rOver.status, 0, rOver.stderr);
    assert.equal(parseResult(pOver.state().postedComments[0].body).outcome, 'over');
    assert.equal(parseResult(pOver.state().postedComments[0].body).resetAt, Date.parse(reset));

    // 3. No commit beyond dev (story branch matches dev), agent adds nothing, usage ok -> failed.
    const branchEmpty = 'feature/fleet-12-empty';
    const emptyBrief = baseBrief({ attempt: 2, kind: 'build', branch: branchEmpty, from: branchEmpty });
    const pEmpty = setupJob(t, {
      ghState: { briefComment: briefComment(emptyBrief) },
      bashCfg: { usage: 'claude ok  5h 10%  week 10%\n' },
      agents: { claude: 'console.log("Nothing committed.");' },
    });
    pEmpty.git('branch', branchEmpty, 'origin/dev');
    pEmpty.git('push', '-q', 'origin', branchEmpty);
    const rEmpty = pEmpty.runCli('build', inputsForBuild(emptyBrief));
    assert.equal(rEmpty.status, 0, rEmpty.stderr);
    const emptyPosted = pEmpty.state().postedComments[0];
    assert.equal(parseResult(emptyPosted.body).outcome, 'failed');
    assert.match(emptyPosted.body, /dev/);
  });

  test('failing_check_is_failed', (t) => {
    const brief = baseBrief();
    const p = setupJob(t, {
      checkCommand: 'node fail-check.js',
      ghState: { briefComment: briefComment(brief) },
      agents: {
        claude: `
          const lines = Array.from({ length: 60 }, (_, i) => 'line ' + (i + 1)).join('\\n');
          fs.writeFileSync('fail-check.js', 'console.error(' + JSON.stringify(lines) + '); process.exit(2);');
          git('add', 'fail-check.js');
          git('commit', '-q', '-m', 'add failing check');
          console.log('Done.');
        `,
      },
    });
    const r = p.runCli('build', inputsForBuild(brief));
    assert.equal(r.status, 0, r.stderr);
    const posted = p.state().postedComments[0];
    assert.equal(parseResult(posted.body).outcome, 'failed');
    assert.match(posted.body, /line 60/);
    assert.match(posted.body, /line 21/);
    assert.doesNotMatch(posted.body, /\bline 19\b/);
  });
});
