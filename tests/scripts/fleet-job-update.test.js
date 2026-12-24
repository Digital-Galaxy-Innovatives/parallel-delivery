'use strict';
// Timeout, pushing, update merge, git hook and prompt limit tests for fleet-job.cjs.
const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  jobScript,
  posix,
  HEAD,
  baseBrief,
  briefComment,
  inputsForBuild,
  inputsForReview,
  makeFakeAgentTool,
  setupJob,
  parseResult,
  pushBranchFromClone,
  advanceDev,
  realGitPath,
  fakeTool,
  git,
} = require('./fleet-job-helpers');

describe('fleet-job', () => {
  test('agent_timeout_is_failed_and_tree_stopped', async (t) => {
    const brief = baseBrief();
    const p = setupJob(t, {
      ghState: { briefComment: briefComment(brief) },
      agents: {
        claude: `
          const child = cp.spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
          fs.writeFileSync(o + '/child-pid', String(child.pid));
          setInterval(() => {}, 1000);
        `,
      },
    });
    // Long enough for a busy machine to start the agent and its child before the time is up.
    const r = p.runJobChild('build', inputsForBuild(brief), '{ timeoutMs: 15000 }', 60000);
    assert.equal(r.status, 0, r.stderr);
    const posted = p.state().postedComments[0];
    assert.equal(parseResult(posted.body).outcome, 'failed');
    assert.match(posted.body, /did not finish|timed out/i);
    const childPid = Number(p.read('child-pid').trim());
    assert.ok(childPid > 0, 'child process should have started');
    let alive = true;
    for (let i = 0; i < 20; i += 1) {
      try {
        process.kill(childPid, 0);
      } catch {
        alive = false;
        break;
      }
      await new Promise((res) => setTimeout(res, 100));
    }
    assert.equal(alive, false, `child pid ${childPid} should have been stopped with the agent tree`);
  });

  test('pushes_while_the_agent_runs', (t) => {
    const brief = baseBrief();
    const p = setupJob(t, {
      ghState: { briefComment: briefComment(brief) },
      agents: {
        claude: `
          fs.writeFileSync('mid.txt', 'midway\\n');
          git('add', 'mid.txt');
          git('commit', '-q', '-m', 'midway commit');
          setTimeout(() => { console.log('Finished.'); process.exit(0); }, 1100);
        `,
      },
    });
    const opts = `{
      pushIntervalMs: 150,
      onPeriodicPush: () => {
        const log = require('node:child_process').execFileSync('git', ['log', '--oneline', ${JSON.stringify(`refs/heads/${brief.branch}`)}], { cwd: ${JSON.stringify(posix(p.remote))}, encoding: 'utf8' });
        if (log.includes('midway commit')) require('node:fs').writeFileSync(${JSON.stringify(posix(path.join(p.outside, 'pushed-during')))}, 'yes');
      },
    }`;
    const r = p.runJobChild('build', inputsForBuild(brief), opts);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(p.read('pushed-during'), 'yes');
    assert.equal(parseResult(p.state().postedComments[0].body).outcome, 'done');
  });

  test('single_job_deadline_shared_across_steps', (t) => {
    const brief = baseBrief();
    // setup_command eats the whole deadline; agent must never start.
    const p1 = setupJob(t, {
      deliveryExtra: 'setup_command: node -e "setTimeout(() => {}, 1500)"\n',
      ghState: { briefComment: briefComment(brief) },
      agents: { claude: 'fs.writeFileSync(o + "/ran", "yes");' },
    });
    const r1 = p1.runJobChild('build', inputsForBuild(brief), '{ timeoutMs: 1000 }');
    assert.equal(r1.status, 0, r1.stderr);
    assert.equal(p1.read('ran'), '');
    assert.equal(parseResult(p1.state().postedComments[0].body).outcome, 'failed');
    assert.match(p1.state().postedComments[0].body, /did not finish|time limit|out of time/i);

    // check_command only gets what is left after the agent, not a fresh timeout.
    const p2 = setupJob(t, {
      checkCommand: 'node -e "setTimeout(() => {}, 60000)"',
      ghState: { briefComment: briefComment(brief) },
      agents: {
        claude: "fs.writeFileSync('ok.txt', '1\\n'); git('add', 'ok.txt'); git('commit', '-q', '-m', 'ok');",
      },
    });
    // Wide on both sides, so a busy machine cannot fail it: 60 s if nothing stops the command, a few seconds if the deadline does.
    const start = Date.now();
    const r2 = p2.runJobChild('build', inputsForBuild(brief), '{ timeoutMs: 3500 }');
    const elapsed = Date.now() - start;
    assert.equal(r2.status, 0, r2.stderr);
    assert.ok(elapsed < 30000, `check_command should stop at job deadline, took ${elapsed}ms`);
    assert.equal(parseResult(p2.state().postedComments[0].body).outcome, 'failed');
    assert.match(p2.state().postedComments[0].body, /did not finish|time limit|out of time/i);
  });

  test('single_post_and_exit_1_when_post_fails', (t) => {
    const brief = baseBrief();
    const p = setupJob(t, {
      ghState: { briefComment: briefComment(brief), postCommentFail: true },
      agents: {
        claude: "fs.writeFileSync('ok.txt', '1\\n'); git('add', 'ok.txt'); git('commit', '-q', '-m', 'ok');",
      },
    });
    const r = p.runCli('build', inputsForBuild(brief));
    assert.equal(r.status, 1, `expected exit 1 when posting fails, got ${r.status}`);
    const commentPosts = p.readJsonl('gh-calls.jsonl')
      .filter((c) => c.args[0] === 'api' && c.args[1] === '-X' && c.args[2] === 'POST' && c.args[3].endsWith('/comments'));
    assert.equal(commentPosts.length, 1, 'must post only once, never a second failed comment');

    // Same for review: posting failure exits 1 and posts only once.
    const pRev = setupJob(t, {
      ghState: {
        postCommentFail: true,
        prsById: {
          34: { number: 34, state: 'open', base: { ref: 'dev', repo: { full_name: 'owner/repo' } }, head: { sha: HEAD, repo: { full_name: 'owner/repo' } } },
        },
      },
      agents: { codex: '' },
    });
    const h = pushBranchFromClone(pRev, 'feature/fleet-12-post-fail', 'a.txt', '1\n');
    const st = pRev.state();
    st.prsById[34].head.sha = h;
    pRev.writeState(st);
    makeFakeAgentTool(pRev.bin, pRev.outside, 'codex', `console.log('Review: pass at ${h.slice(0, 7)}');`);
    const rRev = pRev.runCli('review', inputsForReview({ FLEET_INPUT_HEAD: h }));
    assert.equal(rRev.status, 1, `expected review exit 1 when posting fails, got ${rRev.status}`);
    const revPosts = pRev.readJsonl('gh-calls.jsonl')
      .filter((c) => c.args[0] === 'api' && c.args[1] === '-X' && c.args[2] === 'POST' && c.args[3].endsWith('/comments'));
    assert.equal(revPosts.length, 1, 'review must post only once');
  });

  test('agent_leaving_branch_fails_without_committing', (t) => {
    const brief = baseBrief();
    const p = setupJob(t, {
      ghState: { briefComment: briefComment(brief) },
      agents: {
        claude: `
          git('checkout', '-q', '-b', 'stray-branch');
          fs.writeFileSync('stray.txt', 'do not commit\\n');
        `,
      },
    });
    const r = p.runCli('build', inputsForBuild(brief));
    assert.equal(r.status, 0, r.stderr);
    const posted = p.state().postedComments[0];
    assert.equal(parseResult(posted.body).outcome, 'failed');
    assert.match(posted.body, /branch/i);
    assert.equal(p.git('status', '--porcelain').includes('stray.txt'), true, 'must not commit stray work');
    assert.equal(git(p.remote, 'ls-tree', '-r', '--name-only', `refs/heads/${brief.branch}`).includes('stray.txt'), false);
  });

  test('pushes_committed_before_committing_rest', (t) => {
    const brief = baseBrief();
    const p = setupJob(t, {
      ghState: { briefComment: briefComment(brief) },
      agents: {
        claude: `
          fs.writeFileSync('committed.txt', 'saved\\n');
          git('add', 'committed.txt');
          git('commit', '-q', '-m', 'agent commit');
          fs.writeFileSync('uncommitted.txt', 'leftover\\n');
          fs.writeFileSync(o + '/fail-commit', 'yes');
        `,
      },
    });
    const realGit = realGitPath();
    fakeTool(p.bin, 'git', `
const fs = require('node:fs');
const cp = require('node:child_process');
const o = ${JSON.stringify(posix(p.outside))};
const args = process.argv.slice(2);
fs.appendFileSync(o + '/git-calls.jsonl', JSON.stringify(args) + '\\n');
if (fs.existsSync(o + '/fail-commit') && args.includes('commit')) {
  process.stderr.write('simulated commit failure\\n');
  process.exit(1);
}
const r = cp.spawnSync(${JSON.stringify(posix(realGit))}, args, { stdio: 'inherit', env: process.env });
process.exit(r.status === null ? 1 : r.status);
`);
    const r = p.runCli('build', inputsForBuild(brief));
    assert.equal(r.status, 0, r.stderr);
    assert.equal(parseResult(p.state().postedComments[0].body).outcome, 'failed');
    // The committed work made it to origin even though the leftover commit failed.
    assert.equal(git(p.remote, 'show', `refs/heads/${brief.branch}:committed.txt`), 'saved\n');
    const calls = p.readJsonl('git-calls.jsonl').map((a) => a.join(' '));
    const pushIdx = calls.findIndex((c) => c.includes('push origin ' + brief.branch));
    const commitIdx = calls.findIndex((c) => c.includes('commit -m'));
    assert.ok(pushIdx >= 0 && commitIdx > pushIdx, `expected push before commit, got: ${calls.join(' | ')}`);
  });

  test('git_hooks_disabled', (t) => {
    const brief = baseBrief();
    const p = setupJob(t, {
      ghState: { briefComment: briefComment(brief) },
      agents: {
        claude: "fs.writeFileSync('ok.txt', '1\\n'); git('-c', 'core.hooksPath=/dev/null', 'add', 'ok.txt'); git('-c', 'core.hooksPath=/dev/null', 'commit', '-q', '-m', 'ok');",
      },
    });
    const hooksDir = path.join(p.root, '.git', 'hooks');
    fs.mkdirSync(hooksDir, { recursive: true });
    for (const name of ['pre-commit', 'pre-push', 'post-checkout', 'post-merge']) {
      fs.writeFileSync(path.join(hooksDir, name),
        `#!/bin/sh\necho ${name} >> "${posix(path.join(p.outside, 'hook-ran'))}"\nexit 1\n`,
        { mode: 0o755 });
    }
    const r = p.runCli('build', inputsForBuild(brief));
    assert.equal(r.status, 0, r.stderr);
    assert.equal(p.read('hook-ran'), '');
    assert.equal(parseResult(p.state().postedComments[0].body).outcome, 'done');
  });

  test('update_clean_merge_and_conflict', (t) => {
    // 1. Clean merge: no agent runs, check runs, merge committed and pushed.
    const cleanBrief = baseBrief({ kind: 'update', branch: 'feature/fleet-12-update-clean', from: 'feature/fleet-12-update-clean' });
    const pClean = setupJob(t, {
      ghState: { briefComment: briefComment(cleanBrief) },
      agents: { claude: 'fs.writeFileSync(o + "/ran", "yes");' },
    });
    pushBranchFromClone(pClean, cleanBrief.branch, 'branch.txt', 'from branch\n');
    advanceDev(pClean, 'dev.txt', 'from dev\n');
    const rClean = pClean.runCli('build', inputsForBuild(cleanBrief));
    assert.equal(rClean.status, 0, rClean.stderr);
    assert.equal(pClean.read('ran'), '', 'agent must not run on clean update merge');
    assert.match(pClean.read('check-log'), /ran/);
    assert.equal(parseResult(pClean.state().postedComments[0].body).outcome, 'done');
    assert.equal(git(pClean.remote, 'show', `refs/heads/${cleanBrief.branch}:branch.txt`), 'from branch\n');
    assert.equal(git(pClean.remote, 'show', `refs/heads/${cleanBrief.branch}:dev.txt`), 'from dev\n');

    // 2. Conflict left unresolved (marker remains): refused (failed), not committed.
    const conflictBrief = baseBrief({ kind: 'update', branch: 'feature/fleet-12-update-conflict', from: 'feature/fleet-12-update-conflict' });
    const pLeft = setupJob(t, {
      ghState: { briefComment: briefComment(conflictBrief) },
      agents: { claude: 'console.log("leaving conflict markers");' },
    });
    const beforeSha = pushBranchFromClone(pLeft, conflictBrief.branch, 'shared.txt', 'branch version\n');
    advanceDev(pLeft, 'shared.txt', 'dev version\n');
    const rLeft = pLeft.runCli('build', inputsForBuild(conflictBrief));
    assert.equal(rLeft.status, 0, rLeft.stderr);
    const promptLeft = pLeft.readJsonl('agent-log.jsonl')[0].args[1];
    assert.match(promptLeft, /shared\.txt/);
    assert.match(promptLeft, /conflict/i);
    assert.equal(parseResult(pLeft.state().postedComments[0].body).outcome, 'failed');
    assert.match(pLeft.state().postedComments[0].body, /shared\.txt/);
    assert.equal(git(pLeft.remote, 'rev-parse', `refs/heads/${conflictBrief.branch}`).trim(), beforeSha);

    // 3. Conflict resolved in file without committing: job commits the merge and succeeds.
    const pSolved = setupJob(t, {
      ghState: { briefComment: briefComment(conflictBrief) },
      agents: { claude: "fs.writeFileSync('shared.txt', 'merged version\\n');" },
    });
    pushBranchFromClone(pSolved, conflictBrief.branch, 'shared.txt', 'branch version\n');
    advanceDev(pSolved, 'shared.txt', 'dev version\n');
    const rSolved = pSolved.runCli('build', inputsForBuild(conflictBrief));
    assert.equal(rSolved.status, 0, rSolved.stderr);
    assert.equal(parseResult(pSolved.state().postedComments[0].body).outcome, 'done');
    assert.equal(git(pSolved.remote, 'show', `refs/heads/${conflictBrief.branch}:shared.txt`), 'merged version\n');
    const parents = git(pSolved.remote, 'rev-list', '--parents', '-n', '1', `refs/heads/${conflictBrief.branch}`).trim().split(/\s+/);
    assert.equal(parents.length, 3, 'merge commit should have two parents');
  });

  test('update_setup_runs_before_merge_and_after_commit', (t) => {
    const setupScript =
      "const fs = require('node:fs'); const path = require('node:path');\n" +
      "const log = path.resolve(__dirname, '../outside/order-log');\n" +
      "const text = fs.existsSync('shared.txt') ? fs.readFileSync('shared.txt', 'utf8') : '';\n" +
      "if (/^(<{7}|={7}|>{7}|\\|{7})(?: |$)/m.test(text)) {\n" +
      "  fs.appendFileSync(log, 'setup:conflict\\n'); process.exit(1);\n" +
      "}\n" +
      "fs.appendFileSync(log, 'setup:' + (fs.existsSync('dev.txt') || text.includes('merged version') ? 'after' : 'before') + '\\n');\n";
    const checkScript =
      "const fs = require('node:fs'); const path = require('node:path');\n" +
      "fs.appendFileSync(path.resolve(__dirname, '../outside/order-log'), 'check\\n');\n";

    // Conflicted merge: setup_command fails if shared.txt holds a conflict marker.
    const conflictBrief = baseBrief({ kind: 'update', branch: 'feature/fleet-12-setup-conflict', from: 'feature/fleet-12-setup-conflict' });
    const pConflict = setupJob(t, {
      deliveryExtra: 'setup_command: node setup.js\n',
      checkCommand: 'node order-check.js',
      ghState: { briefComment: briefComment(conflictBrief) },
      agents: {
        claude: "fs.appendFileSync(o + '/order-log', 'agent\\n'); fs.writeFileSync('shared.txt', 'merged version\\n');",
      },
    });
    fs.writeFileSync(path.join(pConflict.root, 'setup.js'), setupScript);
    fs.writeFileSync(path.join(pConflict.root, 'order-check.js'), checkScript);
    pConflict.git('add', 'setup.js', 'order-check.js');
    pConflict.git('commit', '-q', '-m', 'add setup and check');
    pConflict.git('push', '-q', 'origin', 'dev');
    pushBranchFromClone(pConflict, conflictBrief.branch, 'shared.txt', 'branch version\n');
    advanceDev(pConflict, 'shared.txt', 'dev version\n');
    const rConflict = pConflict.runCli('build', inputsForBuild(conflictBrief));
    assert.equal(rConflict.status, 0, rConflict.stderr);
    assert.equal(parseResult(pConflict.state().postedComments[0].body).outcome, 'done', pConflict.state().postedComments[0].body);
    assert.deepEqual(
      pConflict.read('order-log').trim().split('\n'),
      ['setup:before', 'agent', 'setup:after', 'check'],
    );

    // Clean merge: setup_command runs before the merge and once more after it, before check_command.
    const cleanBrief = baseBrief({ kind: 'update', branch: 'feature/fleet-12-setup-clean', from: 'feature/fleet-12-setup-clean' });
    const pClean = setupJob(t, {
      deliveryExtra: 'setup_command: node setup.js\n',
      checkCommand: 'node order-check.js',
      ghState: { briefComment: briefComment(cleanBrief) },
      agents: { claude: 'fs.writeFileSync(o + "/ran", "yes");' },
    });
    fs.writeFileSync(path.join(pClean.root, 'setup.js'), setupScript);
    fs.writeFileSync(path.join(pClean.root, 'order-check.js'), checkScript);
    pClean.git('add', 'setup.js', 'order-check.js');
    pClean.git('commit', '-q', '-m', 'add setup and check');
    pClean.git('push', '-q', 'origin', 'dev');
    pushBranchFromClone(pClean, cleanBrief.branch, 'branch.txt', 'from branch\n');
    advanceDev(pClean, 'dev.txt', 'from dev\n');
    const rClean = pClean.runCli('build', inputsForBuild(cleanBrief));
    assert.equal(rClean.status, 0, rClean.stderr);
    assert.equal(pClean.read('ran'), '', 'agent must not run on clean update merge');
    assert.equal(parseResult(pClean.state().postedComments[0].body).outcome, 'done', pClean.state().postedComments[0].body);
    assert.deepEqual(
      pClean.read('order-log').trim().split('\n'),
      ['setup:before', 'setup:after', 'check'],
    );
  });

  test('large_diff_and_large_build_prompt_limit', (t) => {
    const limit = require(jobScript).MAX_PROMPT_BYTES;
    assert.equal(typeof limit, 'number');
    // Build with oversized issue body and AGENTS.md stays <= MAX_PROMPT_BYTES with a visible note.
    const brief = baseBrief();
    const pBuild = setupJob(t, {
      ghState: {
        briefComment: briefComment(brief),
        issuesById: { 12: { number: 12, title: 'Big story', body: 'I'.repeat(limit + 20000) } },
      },
      agents: {
        claude: "fs.writeFileSync('ok.txt', '1\\n'); git('add', 'ok.txt'); git('commit', '-q', '-m', 'ok');",
      },
    });
    fs.writeFileSync(path.join(pBuild.root, 'AGENTS.md'), 'A'.repeat(limit + 20000));
    const rB = pBuild.runCli('build', inputsForBuild(brief));
    assert.equal(rB.status, 0, rB.stderr);
    const buildPrompt = pBuild.readJsonl('agent-log.jsonl')[0].args[1];
    assert.ok(Buffer.byteLength(buildPrompt, 'utf8') <= limit, `build prompt exceeded ${limit} bytes: ${Buffer.byteLength(buildPrompt, 'utf8')}`);
    assert.match(buildPrompt, /\[shortened/i);
    assert.equal(parseResult(pBuild.state().postedComments[0].body).outcome, 'done');

    // Review with diff that keeps whole prompt under MAX_PROMPT_BYTES goes inline; over goes to a file.
    const pRev = setupJob(t, {
      ghState: {
        prsById: {
          34: { number: 34, state: 'open', title: 'Big diff', body: 'Details.', base: { ref: 'dev', repo: { full_name: 'owner/repo' } }, head: { sha: HEAD, repo: { full_name: 'owner/repo' } } },
        },
      },
      agents: { codex: '' },
    });
    const inlineSize = Math.floor(limit * 0.3);
    const hInline = pushBranchFromClone(pRev, 'feature/fleet-12-inline', 'big.txt', 'x'.repeat(inlineSize) + '\n');
    const st = pRev.state();
    st.prsById[34].head.sha = hInline;
    pRev.writeState(st);
    makeFakeAgentTool(pRev.bin, pRev.outside, 'codex', `console.log('Review: pass at ${hInline.slice(0, 7)}');`);
    const rIn = pRev.runCli('review', inputsForReview({ FLEET_INPUT_HEAD: hInline }));
    assert.equal(rIn.status, 0, rIn.stderr);
    const pIn = pRev.readJsonl('agent-log.jsonl')[0].args.at(-1);
    assert.ok(pIn.includes('```diff'), `${inlineSize}-byte diff should be inline`);
    assert.ok(Buffer.byteLength(pIn, 'utf8') <= limit);

    const fileSize = limit + 10000;
    const hFile = pushBranchFromClone(pRev, 'feature/fleet-12-file', 'huge.txt', 'y'.repeat(fileSize) + '\n');
    st.prsById[34].head.sha = hFile;
    pRev.writeState(st);
    makeFakeAgentTool(pRev.bin, pRev.outside, 'codex', `console.log('Review: pass at ${hFile.slice(0, 7)}');`);
    const rFile = pRev.runCli('review', inputsForReview({ FLEET_INPUT_HEAD: hFile }));
    assert.equal(rFile.status, 0, rFile.stderr);
    const pFile = pRev.readJsonl('agent-log.jsonl')[1].args.at(-1);
    assert.ok(!pFile.includes('```diff'), `${fileSize}-byte diff should go to a file`);
    assert.ok(pFile.includes('fleet-review-34.diff'));
    assert.ok(Buffer.byteLength(pFile, 'utf8') <= limit);
  });

  test('conflict_update_agent_failed_aborts_without_committing_or_pushing', (t) => {
    const brief = baseBrief({ kind: 'update', branch: 'feature/fleet-12-update-fail', from: 'feature/fleet-12-update-fail' });

    // Non-zero exit code.
    const pExit1 = setupJob(t, {
      ghState: { briefComment: briefComment(brief) },
      agents: { claude: 'process.exit(1);' },
    });
    const beforeSha = pushBranchFromClone(pExit1, brief.branch, 'shared.txt', 'branch version\n');
    advanceDev(pExit1, 'shared.txt', 'dev version\n');
    const rExit1 = pExit1.runCli('build', inputsForBuild(brief));
    assert.equal(rExit1.status, 0, rExit1.stderr);
    assert.equal(parseResult(pExit1.state().postedComments[0].body).outcome, 'failed');
    assert.equal(git(pExit1.remote, 'rev-parse', `refs/heads/${brief.branch}`).trim(), beforeSha);
    assert.equal(fs.existsSync(path.join(pExit1.root, '.git', 'MERGE_HEAD')), false, 'merge must be aborted');

    // Non-zero exit code when usage says over: aborts merge and returns over.
    const reset = '2026-12-24T17:00:00Z';
    const pOver = setupJob(t, {
      ghState: { briefComment: briefComment(brief) },
      bashCfg: {
        usage: [
          'claude ok  5h 10%  week 10%\n',
          `claude over  5h 100%  limit hit until ${reset}\n`,
        ],
      },
      agents: { claude: 'process.exit(1);' },
    });
    const beforeOver = pushBranchFromClone(pOver, brief.branch, 'shared.txt', 'branch version\n');
    advanceDev(pOver, 'shared.txt', 'dev version\n');
    const rOver = pOver.runCli('build', inputsForBuild(brief));
    assert.equal(rOver.status, 0, rOver.stderr);
    const overRes = parseResult(pOver.state().postedComments[0].body);
    assert.equal(overRes.outcome, 'over');
    assert.equal(overRes.resetAt, Date.parse(reset));
    assert.equal(git(pOver.remote, 'rev-parse', `refs/heads/${brief.branch}`).trim(), beforeOver);
    assert.equal(fs.existsSync(path.join(pOver.root, '.git', 'MERGE_HEAD')), false, 'merge must be aborted');

    // Timed out during conflict resolution.
    const pTimeout = setupJob(t, {
      ghState: { briefComment: briefComment(brief) },
      agents: { claude: 'setInterval(() => {}, 1000);' },
    });
    const beforeTimeout = pushBranchFromClone(pTimeout, brief.branch, 'shared.txt', 'branch version\n');
    advanceDev(pTimeout, 'shared.txt', 'dev version\n');
    const rTimeout = pTimeout.runJobChild('build', inputsForBuild(brief), '{ timeoutMs: 3000 }');
    assert.equal(rTimeout.status, 0, rTimeout.stderr);
    assert.equal(parseResult(pTimeout.state().postedComments[0].body).outcome, 'failed');
    assert.equal(git(pTimeout.remote, 'rev-parse', `refs/heads/${brief.branch}`).trim(), beforeTimeout);
    assert.equal(fs.existsSync(path.join(pTimeout.root, '.git', 'MERGE_HEAD')), false, 'merge must be aborted');

    // Could not start agent during conflict resolution.
    const pEnoent = setupJob(t, {
      deliveryExtra: 'agent_command_claude: nonexistent-fleet-agent-bin\n',
      ghState: { briefComment: briefComment(brief) },
    });
    const beforeEnoent = pushBranchFromClone(pEnoent, brief.branch, 'shared.txt', 'branch version\n');
    advanceDev(pEnoent, 'shared.txt', 'dev version\n');
    const rEnoent = pEnoent.runCli('build', inputsForBuild(brief));
    assert.equal(rEnoent.status, 0, rEnoent.stderr);
    assert.equal(parseResult(pEnoent.state().postedComments[0].body).outcome, 'failed');
    assert.equal(git(pEnoent.remote, 'rev-parse', `refs/heads/${brief.branch}`).trim(), beforeEnoent);
    assert.equal(fs.existsSync(path.join(pEnoent.root, '.git', 'MERGE_HEAD')), false, 'merge must be aborted');
  });

  test('conflict_update_binary_modify_delete_and_marker_size_20', (t) => {
    const setupBinaryConflict = (p, branch) => {
      const b1 = fs.mkdtempSync(path.join(p.tmp, 'bin-branch-'));
      git(p.tmp, 'clone', '-q', '-b', 'dev', p.remote, b1);
      git(b1, 'checkout', '-q', '-b', branch);
      fs.writeFileSync(path.join(b1, 'blob.bin'), Buffer.from([0x00, 0x01, 0x02, 0x03]));
      git(b1, 'add', 'blob.bin');
      git(b1, 'commit', '-q', '-m', 'branch binary');
      git(b1, 'push', '-q', '-u', 'origin', branch);
      const sha = git(b1, 'rev-parse', 'HEAD').trim();

      const d1 = fs.mkdtempSync(path.join(p.tmp, 'bin-dev-'));
      git(p.tmp, 'clone', '-q', '-b', 'dev', p.remote, d1);
      fs.writeFileSync(path.join(d1, 'blob.bin'), Buffer.from([0x00, 0x04, 0x05, 0x06]));
      git(d1, 'add', 'blob.bin');
      git(d1, 'commit', '-q', '-m', 'dev binary');
      git(d1, 'push', '-q', 'origin', 'dev');
      return sha;
    };

    const setupModDelConflict = (p, branch) => {
      fs.writeFileSync(path.join(p.root, 'moddel.txt'), 'original\n');
      p.git('add', 'moddel.txt');
      p.git('commit', '-q', '-m', 'add moddel');
      p.git('push', '-q', 'origin', 'dev');

      const sha = pushBranchFromClone(p, branch, 'moddel.txt', 'modified on story branch\n');
      const d1 = fs.mkdtempSync(path.join(p.tmp, 'del-dev-'));
      git(p.tmp, 'clone', '-q', '-b', 'dev', p.remote, d1);
      git(d1, 'rm', '-q', 'moddel.txt');
      git(d1, 'commit', '-q', '-m', 'delete moddel on dev');
      git(d1, 'push', '-q', 'origin', 'dev');
      return sha;
    };

    const setupWideMarkerConflict = (p, branch) => {
      fs.writeFileSync(path.join(p.root, '.gitattributes'), '*.txt conflict-marker-size=20\n');
      fs.writeFileSync(path.join(p.root, 'attr.txt'), 'base line\n');
      p.git('add', '.gitattributes', 'attr.txt');
      p.git('commit', '-q', '-m', 'add gitattributes');
      p.git('push', '-q', 'origin', 'dev');

      const sha = pushBranchFromClone(p, branch, 'attr.txt', 'branch line\n');
      advanceDev(p, 'attr.txt', 'dev line\n');
      return sha;
    };

    const scenarios = [
      { name: 'binary', file: 'blob.bin', setup: setupBinaryConflict },
      { name: 'modify-delete', file: 'moddel.txt', setup: setupModDelConflict },
      { name: 'marker-size-20', file: 'attr.txt', setup: setupWideMarkerConflict },
    ];

    for (const sc of scenarios) {
      for (const exitCode of [0, 1]) {
        const branch = `feature/fleet-12-${sc.name}-${exitCode}`;
        const brief = baseBrief({ kind: 'update', branch, from: branch });
        const p = setupJob(t, {
          ghState: { briefComment: briefComment(brief) },
          agents: { claude: `process.exit(${exitCode});` },
        });
        const beforeSha = sc.setup(p, branch);
        const r = p.runCli('build', inputsForBuild(brief));
        assert.equal(r.status, 0, `${sc.name} exit ${exitCode}: ${r.stderr}`);
        const posted = p.state().postedComments[0];
        assert.equal(parseResult(posted.body).outcome, 'failed', `${sc.name} exit ${exitCode}: ${posted.body}`);
        if (exitCode === 0) {
          assert.ok(posted.body.includes(sc.file), `${sc.name} exit 0: expected ${sc.file} in ${posted.body}`);
        }
        assert.equal(git(p.remote, 'rev-parse', `refs/heads/${branch}`).trim(), beforeSha, `${sc.name} exit ${exitCode}: remote must not advance`);
        assert.equal(fs.existsSync(path.join(p.root, '.git', 'MERGE_HEAD')), false, `${sc.name} exit ${exitCode}: merge must be aborted`);
      }
    }

    // Modify/delete conflict solved with git add -> done and merged.
    const solvedBranch = 'feature/fleet-12-moddel-solved';
    const solvedBrief = baseBrief({ kind: 'update', branch: solvedBranch, from: solvedBranch });
    const pSolved = setupJob(t, {
      ghState: { briefComment: briefComment(solvedBrief) },
      agents: { claude: "git('add', 'moddel.txt');" },
    });
    setupModDelConflict(pSolved, solvedBranch);
    const rSolved = pSolved.runCli('build', inputsForBuild(solvedBrief));
    assert.equal(rSolved.status, 0, rSolved.stderr);
    assert.equal(parseResult(pSolved.state().postedComments[0].body).outcome, 'done', pSolved.state().postedComments[0].body);
    assert.equal(git(pSolved.remote, 'show', `refs/heads/${solvedBranch}:moddel.txt`), 'modified on story branch\n');
    const parents = git(pSolved.remote, 'rev-list', '--parents', '-n', '1', `refs/heads/${solvedBranch}`).trim().split(/\s+/);
    assert.equal(parents.length, 3, 'merge commit should have two parents');

    // Marker-size-20 file staged with git add WITHOUT removing markers -> still failed.
    const stagedWideBranch = 'feature/fleet-12-wide-staged';
    const stagedWideBrief = baseBrief({ kind: 'update', branch: stagedWideBranch, from: stagedWideBranch });
    const pWideStaged = setupJob(t, {
      ghState: { briefComment: briefComment(stagedWideBrief) },
      agents: { claude: "git('add', 'attr.txt');" },
    });
    const beforeWide = setupWideMarkerConflict(pWideStaged, stagedWideBranch);
    const rWideStaged = pWideStaged.runCli('build', inputsForBuild(stagedWideBrief));
    assert.equal(rWideStaged.status, 0, rWideStaged.stderr);
    assert.equal(parseResult(pWideStaged.state().postedComments[0].body).outcome, 'failed');
    assert.ok(pWideStaged.state().postedComments[0].body.includes('attr.txt'));
    assert.equal(git(pWideStaged.remote, 'rev-parse', `refs/heads/${stagedWideBranch}`).trim(), beforeWide);

    // Leading-space filename is listed without trim and caught when left unresolved.
    const spacedBranch = 'feature/fleet-12-spaced';
    const spacedBrief = baseBrief({ kind: 'update', branch: spacedBranch, from: spacedBranch });
    const pSpaced = setupJob(t, {
      ghState: { briefComment: briefComment(spacedBrief) },
      agents: { claude: 'process.exit(0);' },
    });
    const spacedFile = ' leading.txt';
    const beforeSpaced = pushBranchFromClone(pSpaced, spacedBranch, spacedFile, 'branch\n');
    advanceDev(pSpaced, spacedFile, 'dev\n');
    const rSpaced = pSpaced.runCli('build', inputsForBuild(spacedBrief));
    assert.equal(rSpaced.status, 0, rSpaced.stderr);
    const postedSpaced = pSpaced.state().postedComments[0];
    assert.equal(parseResult(postedSpaced.body).outcome, 'failed');
    assert.ok(postedSpaced.body.includes(spacedFile), `expected "${spacedFile}" in ${postedSpaced.body}`);
    assert.equal(git(pSpaced.remote, 'rev-parse', `refs/heads/${spacedBranch}`).trim(), beforeSpaced);
  });

  test('rewritten_history_after_periodic_push_saves_fleet_kept_branch', (t) => {
    const brief = baseBrief();
    const p = setupJob(t, {
      ghState: { briefComment: briefComment(brief) },
      agents: {
        claude: `
          fs.writeFileSync('first.txt', 'first\\n');
          git('add', 'first.txt');
          git('commit', '-q', '-m', 'first');
          const wait = setInterval(() => {
            if (fs.existsSync(o + '/periodic-pushed')) {
              clearInterval(wait);
              fs.writeFileSync('first.txt', 'amended\\n');
              git('add', 'first.txt');
              git('commit', '-q', '--amend', '-m', 'amended');
              fs.writeFileSync('second.txt', 'second\\n');
              git('add', 'second.txt');
              git('commit', '-q', '-m', 'second commit');
              process.exit(0);
            }
          }, 50);
          setTimeout(() => { clearInterval(wait); process.exit(2); }, 60000);
        `,
      },
    });
    const opts = `{
      pushIntervalMs: 120,
      onPeriodicPush: () => {
        require('node:fs').writeFileSync(${JSON.stringify(posix(path.join(p.outside, 'periodic-pushed')))}, 'yes');
      },
    }`;
    const r = p.runJobChild('build', inputsForBuild(brief), opts);
    assert.equal(r.status, 0, r.stderr);
    const posted = p.state().postedComments[0];
    assert.equal(parseResult(posted.body).outcome, 'failed', posted.body);
    assert.match(posted.body, /fleet-kept\/12-900/);
    assert.equal(git(p.remote, 'show', `refs/heads/${brief.branch}:first.txt`), 'first\n');
    assert.equal(git(p.remote, 'show', 'refs/heads/fleet-kept/12-900:first.txt'), 'amended\n');
    assert.equal(git(p.remote, 'show', 'refs/heads/fleet-kept/12-900:second.txt'), 'second\n');
    const prompt = p.readJsonl('agent-log.jsonl')[0].args[1];
    assert.match(prompt, /never amend, rebase or reset/i);

    // When the backup push to fleet-kept/<issue>-<brief> fails too, the message says so.
    const keptBrief = baseBrief({ branch: 'feature/fleet-12-kept-fail' });
    const pBothFail = setupJob(t, {
      ghState: { briefComment: briefComment(keptBrief) },
      agents: {
        claude: `
          const path = require('node:path');
          const tmp = path.dirname(o);
          const remote = path.join(tmp, 'remote.git');
          const other = fs.mkdtempSync(path.join(tmp, 'kept-'));
          git('clone', '-q', '-b', ${JSON.stringify(keptBrief.branch)}, remote, other);
          fs.writeFileSync(path.join(other, 'remote.txt'), 'keep\\n');
          cp.execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'add', 'remote.txt'], { cwd: other });
          cp.execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '-m', 'remote'], { cwd: other });
          cp.execFileSync('git', ['push', '-q', 'origin', ${JSON.stringify(keptBrief.branch)}], { cwd: other });
          cp.execFileSync('git', ['push', '-q', 'origin', 'HEAD:refs/heads/fleet-kept/12-900'], { cwd: other });
          fs.writeFileSync('local.txt', 'local\\n');
          git('add', 'local.txt');
          git('commit', '-q', '-m', 'local');
        `,
      },
    });
    const rBothFail = pBothFail.runCli('build', inputsForBuild(keptBrief));
    assert.equal(rBothFail.status, 0, rBothFail.stderr);
    const postedBothFail = pBothFail.state().postedComments[0];
    assert.equal(parseResult(postedBothFail.body).outcome, 'failed');
    assert.match(postedBothFail.body, /fleet-kept\/12-900/);
    assert.match(postedBothFail.body, /also failed|could not/i);
  });

  test('agent_leaving_branch_pushes_story_branch_by_name', (t) => {
    const brief = baseBrief();
    const p = setupJob(t, {
      ghState: { briefComment: briefComment(brief) },
      agents: {
        claude: `
          fs.writeFileSync('saved.txt', 'before leaving\\n');
          git('add', 'saved.txt');
          git('commit', '-q', '-m', 'saved before leaving');
          git('checkout', '-q', '-b', 'stray-branch');
          fs.writeFileSync('stray.txt', 'do not commit\\n');
        `,
      },
    });
    const r = p.runCli('build', inputsForBuild(brief));
    assert.equal(r.status, 0, r.stderr);
    const posted = p.state().postedComments[0];
    assert.equal(parseResult(posted.body).outcome, 'failed');
    assert.equal(git(p.remote, 'show', `refs/heads/${brief.branch}:saved.txt`), 'before leaving\n');
    assert.equal(git(p.remote, 'ls-tree', '-r', '--name-only', `refs/heads/${brief.branch}`).includes('stray.txt'), false);

    // If pushing the story branch is refused, outcome stays failed and refusal is named in the text.
    const briefRefused = baseBrief({ branch: 'feature/fleet-12-left-refused' });
    const pRefused = setupJob(t, {
      ghState: { briefComment: briefComment(briefRefused) },
      agents: {
        claude: `
          const path = require('node:path');
          const tmp = path.dirname(o);
          const remote = path.join(tmp, 'remote.git');
          const other = fs.mkdtempSync(path.join(tmp, 'race-'));
          git('clone', '-q', '-b', ${JSON.stringify(briefRefused.branch)}, remote, other);
          fs.writeFileSync(path.join(other, 'other.txt'), 'remote\\n');
          cp.execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'add', 'other.txt'], { cwd: other });
          cp.execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '-m', 'remote'], { cwd: other });
          cp.execFileSync('git', ['push', '-q', 'origin', ${JSON.stringify(briefRefused.branch)}], { cwd: other });
          fs.writeFileSync('local.txt', 'local\\n');
          git('add', 'local.txt');
          git('commit', '-q', '-m', 'local');
          git('checkout', '-q', '-b', 'stray-branch');
        `,
      },
    });
    const rRefused = pRefused.runCli('build', inputsForBuild(briefRefused));
    assert.equal(rRefused.status, 0, rRefused.stderr);
    const postedRefused = pRefused.state().postedComments[0];
    assert.equal(parseResult(postedRefused.body).outcome, 'failed');
    assert.match(postedRefused.body, /refused/i);
    assert.ok(postedRefused.body.includes(briefRefused.branch));
  });

  test('setup_command_background_process_does_not_hang_job', async (t) => {
    const stopProcessAndWait = async (file) => {
      if (!fs.existsSync(file)) return;
      const pid = Number(fs.readFileSync(file, 'utf8').trim());
      if (!(pid > 0)) return;
      try { process.kill(pid, 'SIGKILL'); } catch {}
      for (let i = 0; i < 50; i += 1) {
        try {
          process.kill(pid, 0);
        } catch {
          return;
        }
        await new Promise((res) => setTimeout(res, 100));
      }
    };

    const brief = baseBrief();
    const p = setupJob(t, {
      deliveryExtra: 'setup_command: node bg-server.js & true\n',
      checkCommand: 'node check-bg.js',
      ghState: { briefComment: briefComment(brief) },
      agents: {
        claude: "fs.writeFileSync('ok.txt', '1\\n'); git('add', 'ok.txt'); git('commit', '-q', '-m', 'ok');",
      },
    });
    const pidFile = path.join(p.outside, 'bg-pid');
    try {
      fs.writeFileSync(path.join(p.root, 'bg-server.js'), [
        "const fs = require('node:fs');",
        `fs.writeFileSync(${JSON.stringify(posix(pidFile))}, String(process.pid));`,
        "console.log('bg started');",
        'setInterval(() => {}, 1000);',
      ].join('\n'));
      fs.writeFileSync(path.join(p.root, 'check-bg.js'), [
        "const fs = require('node:fs');",
        `const pid = Number(fs.readFileSync(${JSON.stringify(posix(pidFile))}, 'utf8'));`,
        'process.kill(pid, 0);',
      ].join('\n'));
      p.git('add', 'bg-server.js', 'check-bg.js');
      p.git('commit', '-q', '-m', 'add bg server and check');
      p.git('push', '-q', 'origin', 'dev');
      const r = p.runJobChild('build', inputsForBuild(brief), '{ timeoutMs: 60000 }', 75000);
      assert.equal(r.status, 0, r.stderr);
      assert.equal(parseResult(p.state().postedComments[0].body).outcome, 'done', p.state().postedComments[0].body);
    } finally {
      await stopProcessAndWait(pidFile);
    }

    // Non-zero exit code with background process preserves the program's own exit code.
    const pidFile2 = path.join(p.outside, 'bg-pid-2');
    const pFail = setupJob(t, {
      deliveryExtra: 'setup_command: node bg-server-2.js & exit 3\n',
      ghState: { briefComment: briefComment(brief) },
      agents: { claude: 'fs.writeFileSync(o + "/ran", "yes");' },
    });
    try {
      fs.writeFileSync(path.join(pFail.root, 'bg-server-2.js'), [
        "const fs = require('node:fs');",
        `fs.writeFileSync(${JSON.stringify(posix(pidFile2))}, String(process.pid));`,
        "console.log('bg started');",
        'setInterval(() => {}, 1000);',
      ].join('\n'));
      pFail.git('add', 'bg-server-2.js');
      pFail.git('commit', '-q', '-m', 'add bg server 2');
      pFail.git('push', '-q', 'origin', 'dev');
      const rFail = pFail.runJobChild('build', inputsForBuild(brief), '{ timeoutMs: 60000 }', 75000);
      assert.equal(rFail.status, 0, rFail.stderr);
      const postedFail = pFail.state().postedComments[0];
      assert.equal(parseResult(postedFail.body).outcome, 'failed');
      assert.match(postedFail.body, /exit 3/);
      assert.equal(pFail.read('ran'), '');
    } finally {
      await stopProcessAndWait(pidFile2);
    }
  });

  test('rewritten_history_after_periodic_push_keeps_uncommitted_file', (t) => {
    const brief = baseBrief({ branch: 'feature/fleet-12-kept-uncommitted' });
    const p = setupJob(t, {
      ghState: { briefComment: briefComment(brief) },
      agents: {
        claude: `
          fs.writeFileSync('first.txt', 'first\\n');
          git('add', 'first.txt');
          git('commit', '-q', '-m', 'first');
          const wait = setInterval(() => {
            if (fs.existsSync(o + '/periodic-pushed')) {
              clearInterval(wait);
              fs.writeFileSync('first.txt', 'amended\\n');
              git('add', 'first.txt');
              git('commit', '-q', '--amend', '-m', 'amended');
              fs.writeFileSync('uncommitted.txt', 'leftover\\n');
              process.exit(0);
            }
          }, 50);
          setTimeout(() => { clearInterval(wait); process.exit(2); }, 60000);
        `,
      },
    });
    const opts = `{
      pushIntervalMs: 120,
      onPeriodicPush: () => {
        require('node:fs').writeFileSync(${JSON.stringify(posix(path.join(p.outside, 'periodic-pushed')))}, 'yes');
      },
    }`;
    const r = p.runJobChild('build', inputsForBuild(brief), opts);
    assert.equal(r.status, 0, r.stderr);
    const posted = p.state().postedComments[0];
    assert.equal(parseResult(posted.body).outcome, 'failed', posted.body);
    assert.match(posted.body, /fleet-kept\/12-900/);
    assert.equal(git(p.remote, 'show', `refs/heads/${brief.branch}:first.txt`), 'first\n');
    assert.equal(git(p.remote, 'show', 'refs/heads/fleet-kept/12-900:first.txt'), 'amended\n');
    assert.equal(git(p.remote, 'show', 'refs/heads/fleet-kept/12-900:uncommitted.txt'), 'leftover\n');
  });

  test('conflict_update_refused_push_keeps_solved_merge', (t) => {
    const branch = 'feature/fleet-12-conflict-kept';
    const brief = baseBrief({ kind: 'update', branch, from: branch });
    const p = setupJob(t, {
      ghState: { briefComment: briefComment(brief) },
      agents: {
        claude: `
          const path = require('node:path');
          const tmp = path.dirname(o);
          const remote = path.join(tmp, 'remote.git');
          const other = fs.mkdtempSync(path.join(tmp, 'race-'));
          git('clone', '-q', '-b', ${JSON.stringify(branch)}, remote, other);
          fs.writeFileSync(path.join(other, 'other.txt'), 'keep me\\n');
          cp.execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'add', 'other.txt'], { cwd: other });
          cp.execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '-m', 'remote commit'], { cwd: other });
          cp.execFileSync('git', ['push', '-q', 'origin', ${JSON.stringify(branch)}], { cwd: other });
          fs.writeFileSync('shared.txt', 'merged version\\n');
        `,
      },
    });
    pushBranchFromClone(p, branch, 'shared.txt', 'branch version\n');
    advanceDev(p, 'shared.txt', 'dev version\n');
    const r = p.runCli('build', inputsForBuild(brief));
    assert.equal(r.status, 0, r.stderr);
    const posted = p.state().postedComments[0];
    assert.equal(parseResult(posted.body).outcome, 'failed', posted.body);
    assert.match(posted.body, /fleet-kept\/12-900/);
    assert.equal(git(p.remote, 'show', `refs/heads/${branch}:other.txt`), 'keep me\n');
    assert.equal(git(p.remote, 'show', 'refs/heads/fleet-kept/12-900:shared.txt'), 'merged version\n');
    const parents = git(p.remote, 'rev-list', '--parents', '-n', '1', 'refs/heads/fleet-kept/12-900').trim().split(/\s+/);
    assert.equal(parents.length, 3, 'kept merge commit should have two parents');
  });

  test('conflict_update_does_not_periodic_push_half_solved_merge', (t) => {
    const branch = 'feature/fleet-12-conflict-no-push';
    const brief = baseBrief({ kind: 'update', branch, from: branch });
    const p = setupJob(t, {
      ghState: { briefComment: briefComment(brief) },
      agents: {
        claude: `
          git('add', 'shared.txt');
          git('commit', '-q', '-m', 'half solved');
          setTimeout(() => { process.exit(0); }, 600);
        `,
      },
    });
    const beforeSha = pushBranchFromClone(p, branch, 'shared.txt', 'branch version\n');
    advanceDev(p, 'shared.txt', 'dev version\n');
    const opts = `{
      pushIntervalMs: 100,
      onPeriodicPush: () => {
        require('node:fs').writeFileSync(${JSON.stringify(posix(path.join(p.outside, 'periodic-pushed')))}, 'yes');
      },
    }`;
    const r = p.runJobChild('build', inputsForBuild(brief), opts);
    assert.equal(r.status, 0, r.stderr);
    const posted = p.state().postedComments[0];
    assert.equal(parseResult(posted.body).outcome, 'failed', posted.body);
    assert.match(posted.body, /shared\.txt/);
    assert.match(p.git('show', 'HEAD:shared.txt'), /^(<{7}|={7}|>{7})/m);
    assert.equal(p.read('periodic-pushed'), '', 'periodic push must not run during conflict resolution');
    assert.equal(git(p.remote, 'rev-parse', `refs/heads/${branch}`).trim(), beforeSha, 'remote branch must stay unchanged');
  });

  test('conflict_update_agent_commits_markers_and_leaves_branch', (t) => {
    const branch = 'feature/fleet-12-conflict-left';
    const brief = baseBrief({ kind: 'update', branch, from: branch });
    const p = setupJob(t, {
      ghState: { briefComment: briefComment(brief) },
      agents: {
        claude: `
          git('add', 'shared.txt');
          git('commit', '-q', '-m', 'half solved');
          git('checkout', '-q', '-b', 'stray-branch');
          process.exit(0);
        `,
      },
    });
    const beforeSha = pushBranchFromClone(p, branch, 'shared.txt', 'branch version\n');
    advanceDev(p, 'shared.txt', 'dev version\n');
    const r = p.runCli('build', inputsForBuild(brief));
    assert.equal(r.status, 0, r.stderr);
    const posted = p.state().postedComments[0];
    assert.equal(parseResult(posted.body).outcome, 'failed', posted.body);
    assert.match(posted.body, /left branch/i);
    assert.match(posted.body, /nothing was pushed/i);
    assert.equal(git(p.remote, 'rev-parse', `refs/heads/${branch}`).trim(), beforeSha, 'remote story branch must stay unchanged');
    assert.equal(git(p.remote, 'branch', '--list', 'stray-branch').trim(), '', 'stray branch must not be pushed');
  });

  test('agent_unfinished_merge_does_not_commit_markers', (t) => {
    for (const exitCode of [0, 1]) {
      const branch = `feature/fleet-12-agent-merge-${exitCode}`;
      const brief = baseBrief({ branch });
      const p = setupJob(t, {
        ghState: { briefComment: briefComment(brief) },
        agents: {
          claude: `
            fs.writeFileSync('before.txt', 'saved\\n');
            fs.writeFileSync('shared.txt', 'base\\n');
            git('add', 'before.txt', 'shared.txt');
            git('commit', '-q', '-m', 'before merge');
            git('checkout', '-q', '-b', 'side');
            fs.writeFileSync('shared.txt', 'side version\\n');
            git('add', 'shared.txt');
            git('commit', '-q', '-m', 'side commit');
            git('checkout', '-q', ${JSON.stringify(branch)});
            fs.writeFileSync('shared.txt', 'branch version\\n');
            git('add', 'shared.txt');
            git('commit', '-q', '-m', 'branch commit');
            cp.spawnSync('git', ['-c', 'core.hooksPath=/dev/null', 'merge', 'side'], { stdio: 'ignore' });
            process.exit(${exitCode});
          `,
        },
      });
      const r = p.runCli('build', inputsForBuild(brief));
      assert.equal(r.status, 0, r.stderr);
      const posted = p.state().postedComments[0];
      assert.equal(parseResult(posted.body).outcome, 'failed', `exit ${exitCode}: ${posted.body}`);
      assert.match(posted.body, /unfinished merge/i, `exit ${exitCode}: ${posted.body}`);
      assert.match(posted.body, /not committed/i, `exit ${exitCode}: ${posted.body}`);
      assert.ok(posted.body.includes('shared.txt'), `exit ${exitCode}: expected shared.txt in ${posted.body}`);
      assert.equal(git(p.remote, 'show', `refs/heads/${branch}:before.txt`), 'saved\n');
      assert.equal(git(p.remote, 'show', `refs/heads/${branch}:shared.txt`).includes('<<<<<<<'), false);
    }

    // Cherry-pick conflict exits 0 -> also refused without committing.
    const cpBranch = 'feature/fleet-12-agent-cherry-pick';
    const cpBrief = baseBrief({ branch: cpBranch });
    const pCp = setupJob(t, {
      ghState: { briefComment: briefComment(cpBrief) },
      agents: {
        claude: `
          fs.writeFileSync('before.txt', 'saved\\n');
          fs.writeFileSync('shared.txt', 'base\\n');
          git('add', 'before.txt', 'shared.txt');
          git('commit', '-q', '-m', 'base');
          git('checkout', '-q', '-b', 'side');
          fs.writeFileSync('shared.txt', 'side version\\n');
          git('add', 'shared.txt');
          git('commit', '-q', '-m', 'side commit');
          const sideSha = git('rev-parse', 'HEAD').trim();
          git('checkout', '-q', ${JSON.stringify(cpBranch)});
          fs.writeFileSync('shared.txt', 'branch version\\n');
          git('add', 'shared.txt');
          git('commit', '-q', '-m', 'branch commit');
          cp.spawnSync('git', ['-c', 'core.hooksPath=/dev/null', 'cherry-pick', sideSha], { stdio: 'ignore' });
          process.exit(0);
        `,
      },
    });
    const rCp = pCp.runCli('build', inputsForBuild(cpBrief));
    assert.equal(rCp.status, 0, rCp.stderr);
    const postedCp = pCp.state().postedComments[0];
    assert.equal(parseResult(postedCp.body).outcome, 'failed', postedCp.body);
    assert.match(postedCp.body, /unfinished merge/i);
    assert.match(postedCp.body, /not committed/i);
    assert.ok(postedCp.body.includes('shared.txt'), postedCp.body);
    assert.equal(git(pCp.remote, 'show', `refs/heads/${cpBranch}:before.txt`), 'saved\n');
    assert.equal(git(pCp.remote, 'show', `refs/heads/${cpBranch}:shared.txt`).includes('<<<<<<<'), false);
  });

  test('agent_leaving_branch_refused_push_saves_fleet_kept_branch', (t) => {
    const branch = 'feature/fleet-12-left-kept';
    const brief = baseBrief({ branch });
    const p = setupJob(t, {
      ghState: { briefComment: briefComment(brief) },
      agents: {
        claude: `
          fs.writeFileSync('first.txt', 'first\\n');
          git('add', 'first.txt');
          git('commit', '-q', '-m', 'first');
          const wait = setInterval(() => {
            if (fs.existsSync(o + '/periodic-pushed')) {
              clearInterval(wait);
              fs.writeFileSync('first.txt', 'amended\\n');
              git('add', 'first.txt');
              git('commit', '-q', '--amend', '-m', 'amended');
              git('checkout', '-q', '-b', 'stray-branch');
              process.exit(0);
            }
          }, 50);
          setTimeout(() => { clearInterval(wait); process.exit(2); }, 60000);
        `,
      },
    });
    const opts = `{
      pushIntervalMs: 120,
      onPeriodicPush: () => {
        require('node:fs').writeFileSync(${JSON.stringify(posix(path.join(p.outside, 'periodic-pushed')))}, 'yes');
      },
    }`;
    const r = p.runJobChild('build', inputsForBuild(brief), opts);
    assert.equal(r.status, 0, r.stderr);
    const posted = p.state().postedComments[0];
    assert.equal(parseResult(posted.body).outcome, 'failed', posted.body);
    assert.match(posted.body, /fleet-kept\/12-900/);
    assert.equal(git(p.remote, 'show', `refs/heads/${branch}:first.txt`), 'first\n');
    assert.equal(git(p.remote, 'show', 'refs/heads/fleet-kept/12-900:first.txt'), 'amended\n');
  });
});
