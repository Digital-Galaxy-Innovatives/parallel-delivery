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
    const r = p.runJobChild('build', inputsForBuild(brief), '{ timeoutMs: 4000 }');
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
      checkCommand: 'node -e "setTimeout(() => {}, 10000)"',
      ghState: { briefComment: briefComment(brief) },
      agents: {
        claude: "fs.writeFileSync('ok.txt', '1\\n'); git('add', 'ok.txt'); git('commit', '-q', '-m', 'ok');",
      },
    });
    const start = Date.now();
    const r2 = p2.runJobChild('build', inputsForBuild(brief), '{ timeoutMs: 3500 }');
    const elapsed = Date.now() - start;
    assert.equal(r2.status, 0, r2.stderr);
    assert.ok(elapsed < 7000, `check_command should stop at job deadline, took ${elapsed}ms`);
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
});
