'use strict';
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { setup, opt, fakeGh, rulesFor, runScript } = require('./harness');

const merged = (p) => /^pr merge 7 /m.test(p.read('gh-log'));

for (const kind of ['sh', 'ps1']) {
  describe(`wait-and-merge.${kind}`, () => {
    const scenario = (name, s, body, projectOpts) => test(name, () => {
      const p = setup(kind, s, projectOpts);
      try { body(p); } finally { p.cleanup(); }
    });

    // Today's behaviour.
    scenario('green_pr_merges', {}, (p) => {
      const r = p.run('7');
      assert.equal(r.code, 0, r.all);
      assert.match(p.read('gh-log'), /pr merge 7 --squash --delete-branch --match-head-commit abc/);
    });

    scenario('red_checks_refuse', { checks: 'red' }, (p) => {
      const r = p.run('7');
      assert.equal(r.code, 1, r.all);
      assert.match(r.stderr, /Not merging #7: lint: fail/);
      assert.ok(!merged(p));
    });

    scenario('pending_checks_stop_at_the_timeout', { checks: 'pending' }, (p) => {
      const r = p.run('7');
      assert.equal(r.code, 1, r.all);
      assert.match(r.stderr, /Stopped waiting after 0 minutes/);
      assert.match(r.stderr, /Not merging #7: lint: pending/);
      assert.ok(!merged(p));
    }, { deliveryExtra: 'checks_timeout_minutes: 0' });

    scenario('merge_method_is_used', {}, (p) => {
      const r = p.run('7');
      assert.equal(r.code, 0, r.all);
      assert.match(p.read('gh-log'), /pr merge 7 --rebase --delete-branch/);
    }, { deliveryExtra: 'merge_method: rebase' });

    scenario('unknown_merge_method_refused', {}, (p) => {
      const r = p.run('7');
      assert.equal(r.code, 1, r.all);
      assert.match(r.stderr, /merge_method in delivery.yml is 'fast'/);
      assert.ok(!merged(p));
    }, { deliveryExtra: 'merge_method: fast' });

    scenario('merged_despite_gh_error_goes_on', { mergedAnyway: true }, (p) => {
      const r = p.run('7');
      assert.equal(r.code, 0, r.all);
      assert.match(r.stderr, /GitHub shows it merged/);
      assert.match(r.stdout, /Merged #7 into dev/);
      assert.match(p.read('check-log'), /ran/);
    });

    scenario('crlf_delivery_yml_still_checks', {}, (p) => {
      const file = path.join(p.root, 'delivery.yml');
      fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(/\r?\n/g, '\r\n'));
      p.git('commit', '-q', '--allow-empty', '-am', 'crlf');
      p.git('push', '-q', 'origin', 'dev');
      const r = p.run('7');
      assert.equal(r.code, 0, r.all);
      assert.match(r.stdout, /dev passes its checks after #7/);
    });

    scenario('release_base_refused', { base: 'main' }, (p) => {
      const r = p.run('7');
      assert.equal(r.code, 1, r.all);
      assert.match(r.stderr, /release branch main/);
      assert.ok(!merged(p));
    });

    scenario('conflict_refused', { mergeable: 'CONFLICTING' }, (p) => {
      const r = p.run('7');
      assert.equal(r.code, 1, r.all);
      assert.match(r.stderr, /#7 conflicts with dev/);
      assert.ok(!merged(p));
    });

    // Merging without rebasing every branch.
    const deploy = opt(kind, 'deploy');

    // BEHIND alone does not stop the merge: only GitHub's refusal of a branch that is behind gets the explanation.
    scenario('behind_refused_is_explained', { mergeState: 'BEHIND', mergeFails: true }, (p) => {
      const r = p.run('7');
      assert.equal(r.code, 1, r.all);
      assert.ok(merged(p), 'the merge was tried');
      assert.ok(r.stderr.includes('GitHub refused #7: it is behind dev and the repository requires branches to be up to date before merging.'), r.all);
      assert.equal(p.read('check-log'), '');
    });

    scenario('behind_but_merged_goes_on', { mergeState: 'BEHIND' }, (p) => {
      const r = p.run('7');
      assert.equal(r.code, 0, r.all);
      assert.ok(!r.all.includes('GitHub refused'), r.all);
      assert.match(p.read('check-log'), /ran/);
    });

    scenario('merge_failure_stops', { mergeFails: true }, (p) => {
      const r = p.run('7');
      assert.equal(r.code, 1, r.all);
      assert.ok(r.stderr.includes('The merge of #7 failed (exit 1).'), r.all);
      assert.ok(!r.all.includes('GitHub refused'), r.all);
      assert.ok(!r.stdout.includes('No open pull request'), r.all);
      assert.equal(p.read('check-log'), '');
    });

    scenario('conflict_message', { mergeable: 'CONFLICTING' }, (p) => {
      const r = p.run('7');
      assert.ok(r.stderr.includes('#7 conflicts with dev: bring the branch up to date first, then run this again.'), r.all);
    });

    // Just after another merge GitHub answers UNKNOWN until it has worked out whether the branch conflicts: wait for it.
    const reads = (p) => (p.read('gh-log').match(/^pr view 7 --json headRefOid,mergeable,mergeStateStatus/gm) || []).length;

    scenario('unknown_then_conflict_refused', { mergeable: ['UNKNOWN', 'CONFLICTING'] }, (p) => {
      const r = p.run('7');
      assert.equal(r.code, 1, r.all);
      assert.ok(r.stdout.includes('GitHub is still working out whether #7 conflicts with dev: waiting.'), r.all);
      assert.ok(r.stderr.includes('#7 conflicts with dev: bring the branch up to date first, then run this again.'), r.all);
      assert.equal(reads(p), 2);
      assert.ok(!merged(p));
    });

    scenario('unknown_then_behind_is_explained',
      { mergeable: ['UNKNOWN', 'MERGEABLE'], mergeState: ['UNKNOWN', 'BEHIND'], mergeFails: true }, (p) => {
        const r = p.run('7');
        assert.equal(r.code, 1, r.all);
        assert.ok(r.stderr.includes('GitHub refused #7: it is behind dev'), r.all);
      });

    // It does not wait forever: GitHub's own answer to the merge decides then.
    scenario('still_unknown_tries_the_merge', { mergeable: 'UNKNOWN' }, (p) => {
      const r = p.run('7');
      assert.equal(r.code, 0, r.all);
      assert.equal(reads(p), 6);
      assert.ok(merged(p));
    });

    scenario('overlap_lists_only_sharing_prs', {
      files: ['README.md', 'src/a.js'],
      open: [{ number: 8, files: ['src/a.js'] }, { number: 9, files: ['src/b.js'] }],
    }, (p) => {
      const r = p.run('7');
      assert.equal(r.code, 0, r.all);
      assert.ok(r.stdout.includes('Bring these up to date before merging them (they change files #7 changed):'), r.all);
      assert.match(r.stdout, /^ {2}#8 src\/a\.js\r?$/m);
      assert.ok(!r.stdout.includes('#9'), r.all);
    });

    scenario('no_overlap_said', { files: ['src/a.js'], open: [{ number: 9, files: ['src/b.js'] }] }, (p) => {
      const r = p.run('7');
      assert.ok(r.stdout.includes('No open pull request into dev changes the files #7 changed: the others merge as they are.'), r.all);
    });

    scenario('overlap_handles_spaces_in_paths', {
      files: ['docs/a b.md'],
      open: [{ number: 8, files: ['docs/a b.md', 'src/c.js'] }],
    }, (p) => {
      const r = p.run('7');
      assert.match(r.stdout, /^ {2}#8 docs\/a b\.md\r?$/m);
    });

    scenario('overlap_groups_paths_of_one_pr', {
      files: ['a.js', 'b.js'],
      open: [{ number: 8, files: ['a.js', 'b.js'] }],
    }, (p) => {
      const r = p.run('7');
      assert.match(r.stdout, /^ {2}#8 a\.js, b\.js\r?$/m);
    });

    scenario('list_failure_is_said_and_does_not_stop', { listFails: true }, (p) => {
      const r = p.run('7', deploy);
      assert.equal(r.code, 0, r.all);
      assert.ok(r.all.includes('Could not list the open pull requests into dev'), r.all);
      assert.ok(!r.all.includes('No open pull request'), r.all);
      assert.match(p.read('check-log'), /ran/);
      assert.match(p.read('deploy-log'), /deployed/);
    });

    scenario('green_working_branch_deploys', {}, (p) => {
      const r = p.run('7', deploy);
      assert.equal(r.code, 0, r.all);
      assert.ok(r.stdout.includes('Checking dev: node check.js'), r.all);
      assert.ok(r.stdout.includes('dev passes its checks after #7.'), r.all);
      assert.match(p.read('deploy-log'), /deployed/);
    });

    scenario('red_working_branch_blocks_deploy', { open: [{ number: 8, files: ['README.md'] }] }, (p) => {
      p.write('check-exit', '1');
      const r = p.run('7', deploy);
      assert.equal(r.code, 3, r.all);
      assert.ok(r.stderr.includes('dev fails its checks after #7. Do not merge or deploy anything else'), r.all);
      assert.equal(p.read('deploy-log'), '');
      assert.ok(r.stdout.includes('Bring these up to date before merging them'), r.all);
      assert.match(r.stdout, /^ {2}#8 README\.md\r?$/m);
    });

    scenario('check_runs_on_the_pulled_merge', {}, (p) => {
      p.advanceRemote('merged.txt');
      const r = p.run('7', deploy);
      assert.equal(r.code, 0, r.all);
      assert.match(p.read('check-log'), /ran on merged/);
    });

    scenario('pull_failure_is_not_checked', {}, (p) => {
      p.advanceRemote('merged.txt');
      fs.writeFileSync(path.join(p.root, 'local.txt'), 'x');
      p.git('add', 'local.txt');
      p.git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '-m', 'local');
      const r = p.run('7', deploy);
      assert.equal(r.code, 4, r.all);
      assert.ok(r.all.includes('Did not check dev: git pull --ff-only failed. Pull dev by hand and run check_command.'), r.all);
      assert.equal(p.read('check-log'), '');
    });

    scenario('check_runs_without_deploy', {}, (p) => {
      const r = p.run('7');
      assert.equal(r.code, 0, r.all);
      assert.match(p.read('check-log'), /ran/);
    });

    scenario('unchecked_branch_refuses_deploy', {}, (p) => {
      p.git('switch', '-q', '-c', 'other');
      const r = p.run('7', deploy);
      assert.equal(r.code, 4, r.all);
      assert.ok(r.all.includes('Did not check dev: the main checkout is on other, not dev. Switch to dev, pull it and run check_command by hand.'), r.all);
      assert.ok(r.all.includes('Not deploying a branch that was not checked.'), r.all);
      assert.equal(p.read('check-log'), '');
      assert.equal(p.read('deploy-log'), '');
    });

    scenario('unchecked_without_deploy_is_said', {}, (p) => {
      p.git('switch', '-q', '-c', 'other');
      const r = p.run('7');
      assert.equal(r.code, 0, r.all);
      assert.ok(r.all.includes('Did not check dev'), r.all);
    });

    scenario('detached_head_is_not_checked', {}, (p) => {
      p.git('switch', '-q', '--detach');
      const r = p.run('7', deploy);
      assert.equal(r.code, 4, r.all);
      assert.ok(r.all.includes('Did not check dev: the main checkout is on a detached HEAD, not dev.'), r.all);
      assert.equal(p.read('check-log'), '');
    });

    scenario('uncommitted_change_is_not_checked', {}, (p) => {
      fs.appendFileSync(path.join(p.root, 'README.md'), 'more\n');
      const r = p.run('7', deploy);
      assert.equal(r.code, 4, r.all);
      assert.ok(r.all.includes('Did not check dev: the main checkout has uncommitted changes (README.md). Deal with them, then pull dev and run check_command by hand.'), r.all);
      assert.equal(p.read('check-log'), '');
    });

    // Untracked files (a worktree folder inside the repository, scratch files) do not stop the check: git pull
    // --ff-only already refuses to overwrite one.
    scenario('untracked_file_is_still_checked', {}, (p) => {
      fs.writeFileSync(path.join(p.root, 'scratch.txt'), 'x');
      const r = p.run('7', deploy);
      assert.equal(r.code, 0, r.all);
      assert.match(p.read('check-log'), /ran/);
    });

    scenario('no_check_command_is_not_checked', {}, (p) => {
      const r = p.run('7', deploy);
      assert.equal(r.code, 4, r.all);
      assert.ok(r.all.includes('Did not check dev: no check_command in delivery.yml.'), r.all);
      assert.equal(p.read('deploy-log'), '');
    }, { checkCommand: '' });

    // Review record checks.
    scenario('missing_review_record_refuses', { head: '1a2b3c4d5e6f7890abcdef1234567890abcdef12', comments: [] }, (p) => {
      const r = p.run('7');
      assert.equal(r.code, 1, r.all);
      assert.ok(r.stderr.includes('Not merging #7: no "Review: pass at 1a2b3c4" comment for its head commit 1a2b3c4. Review it, post the result, then run this again.'), r.all);
      assert.ok(!merged(p));
    });

    scenario('older_commit_review_record_refuses', {
      head: '2b3c4d5e6f7890abcdef1234567890abcdef1234',
      comments: ['Review: pass at 1a2b3c4\n\nnone'],
    }, (p) => {
      const r = p.run('7');
      assert.equal(r.code, 1, r.all);
      assert.ok(r.stderr.includes('Not merging #7: no "Review: pass at 2b3c4d5" comment for its head commit 2b3c4d5.'), r.all);
      assert.ok(!merged(p));
    });

    scenario('second_line_or_short_review_record_refuses', {
      head: '1a2b3c4d5e6f7890abcdef1234567890abcdef12',
      comments: ['Looks good\nReview: pass at 1a2b3c4', 'Review: pass at 1a2b3c\nnone'],
    }, (p) => {
      const r = p.run('7');
      assert.equal(r.code, 1, r.all);
      assert.ok(r.stderr.includes('Not merging #7: no "Review: pass at 1a2b3c4" comment for its head commit 1a2b3c4.'), r.all);
      assert.ok(!merged(p));
    });

    scenario('full_sha_review_record_merges', {
      head: '1a2b3c4d5e6f7890abcdef1234567890abcdef12',
      comments: ['Old comment', 'Review: pass at 1a2b3c4d5e6f7890abcdef1234567890abcdef12\r\nnone'],
    }, (p) => {
      const r = p.run('7');
      assert.equal(r.code, 0, r.all);
      assert.ok(merged(p));
    });

    scenario('review_record_required_refuses_without_comment', { comments: [] }, (p) => {
      const r = p.run('7');
      assert.equal(r.code, 1, r.all);
      assert.ok(!merged(p));
    }, { deliveryExtra: 'review_record: required' });

    scenario('review_record_off_skips_check_and_merges', { comments: [] }, (p) => {
      const r = p.run('7');
      assert.equal(r.code, 0, r.all);
      assert.ok(r.stdout.includes('Review record was not checked (review_record: off in delivery.yml).'), r.all);
      assert.doesNotMatch(p.read('gh-log'), /graphql|collaborators/);
      assert.ok(merged(p));
    }, { deliveryExtra: 'review_record: off' });

    scenario('review_record_with_trailing_text_merges', {
      head: '1a2b3c4d5e6f7890abcdef1234567890abcdef12',
      comments: ['Review: pass at 1a2b3c4 (no findings)\n\nnone'],
    }, (p) => {
      const r = p.run('7');
      assert.equal(r.code, 0, r.all);
      assert.ok(merged(p));
    });

    scenario('review_record_with_non_hex_suffix_refuses', {
      head: '1a2b3c4d5e6f7890abcdef1234567890abcdef12',
      comments: ['Review: pass at abc1234x\n\nnone', 'Review: pass at 1a2b3c4x (looks good)'],
    }, (p) => {
      const r = p.run('7');
      assert.equal(r.code, 1, r.all);
      assert.ok(!merged(p));
    });

    scenario('unknown_review_record_refused', {}, (p) => {
      const r = p.run('7');
      assert.equal(r.code, 1, r.all);
      assert.match(r.stderr, /review_record in delivery\.yml is 'maybe'/);
      assert.ok(!merged(p));
    }, { deliveryExtra: 'review_record: maybe' });

    // Any other spelling than off must not skip the review.
    for (const value of ['OFF', 'Off', 'Required']) {
      scenario(`review_record_${value}_refused`, { comments: [] }, (p) => {
        const r = p.run('7', opt(kind, 'no-check'));
        assert.equal(r.code, 1, r.all);
        assert.ok(r.stderr.includes(`review_record in delivery.yml is '${value}': use required or off.`), r.all);
        assert.ok(!merged(p));
      }, { deliveryExtra: `review_record: ${value}` });
    }

    scenario('review_record_required_merges_with_a_record', {}, (p) => {
      const r = p.run('7', opt(kind, 'no-check'));
      assert.equal(r.code, 0, r.all);
      assert.ok(merged(p));
    }, { deliveryExtra: 'review_record: required' });

    // --no-check / -NoCheck
    const noCheck = opt(kind, 'no-check');
    const lockFile = (p) => path.join(path.resolve(p.root, p.git('rev-parse', '--git-common-dir').trim()), 'parallel-delivery-check.lock');

    scenario('no_check_merges_without_checking', {
      open: [{ number: 8, files: ['README.md'] }],
    }, (p) => {
      p.advanceRemote('merged.txt');
      const headBefore = p.git('rev-parse', 'HEAD').trim();
      const lock = lockFile(p);
      const held = `99 ${process.pid} ${Math.floor(Date.now() / 1000)}\n`;
      fs.writeFileSync(lock, held);
      const r = runScript(kind, ['7', noCheck], { root: p.root, bin: p.bin, timeout: 30000 });
      assert.equal(r.code, 0, r.all);
      assert.ok(merged(p), 'merge logged');
      assert.match(r.stdout, /^ {2}#8 README\.md\r?$/m);
      assert.ok(r.stdout.includes('Did not check dev here (--no-check): the check that runs for the merge commit decides.'), r.all);
      assert.equal(p.read('check-log'), '');
      assert.equal(fs.readFileSync(lock, 'utf8'), held, 'lock file left unchanged');
      assert.doesNotMatch(r.all, /Waiting for the dev check/);
      assert.doesNotMatch(r.all, /database of its own|Could not give the check its own database/);
      assert.equal(p.git('rev-parse', 'HEAD').trim(), headBefore, 'local HEAD did not move');
    }, { deliveryExtra: 'checks_timeout_minutes: 0\ncheck_database_prefix: my_test_merge' });

    scenario('no_check_off_the_working_branch', {}, (p) => {
      p.git('switch', '-q', '-c', 'other');
      const r = p.run('7', noCheck);
      assert.equal(r.code, 0, r.all);
      assert.ok(merged(p), 'merge logged');
      assert.ok(r.stdout.includes('Did not check dev here (--no-check): the check that runs for the merge commit decides.'), r.all);
      assert.equal(p.read('check-log'), '');
      assert.equal(fs.existsSync(lockFile(p)), false, 'no lock file');
    });

    scenario('no_check_still_refuses_red_checks', { checks: 'red' }, (p) => {
      const r = p.run('7', noCheck);
      assert.equal(r.code, 1, r.all);
      assert.match(r.stderr, /Not merging #7: lint: fail/);
      assert.ok(!merged(p));
    });

    scenario('no_check_still_needs_the_review_record', {
      head: '1a2b3c4d5e6f7890abcdef1234567890abcdef12',
      comments: [],
    }, (p) => {
      const r = p.run('7', noCheck);
      assert.equal(r.code, 1, r.all);
      assert.ok(r.stderr.includes('Not merging #7: no "Review: pass at 1a2b3c4" comment'), r.all);
      assert.ok(!merged(p));
    });

    // Who wrote the review record: it counts when that account can push here, or is the one the script runs as.
    const head = '1a2b3c4d5e6f7890abcdef1234567890abcdef12';
    const record = 'Review: pass at 1a2b3c4\n\nnone';
    const asked = (p) => p.read('gh-log').split('\n').map((l) => /collaborators\/(.*)\/permission/.exec(l)?.[1]).filter(Boolean);
    const DOES_NOT_COUNT = 'Not merging #7: every "Review: pass at 1a2b3c4" comment is by an account that does not count.'
      + ' Only an account that can push to this repository, or the one this runs as, counts: being a member or a collaborator is not enough.'
      + ' Review it, post the result as one that counts, then run this again.';
    const unread = (names) => `Not merging #7: could not read whether ${names} can push to this repository, so a "Review: pass at 1a2b3c4" comment is not counted.`
      + ' GitHub answers that only to an account that can push here itself: check who gh is signed in as (gh auth status), then run this again.';
    const refuses = (p, message) => {
      const r = p.run('7', noCheck);
      assert.equal(r.code, 1, r.all);
      assert.ok(r.stderr.includes(message), r.all);
      assert.ok(!merged(p));
    };
    const merges = (p) => {
      const r = p.run('7', noCheck);
      assert.equal(r.code, 0, r.all);
      assert.ok(merged(p));
    };

    for (const permission of ['admin', 'write']) {
      scenario(`review_record_by_an_account_with_${permission}_merges`, { head, comments: [{ body: record, by: 'ann' }], permissions: { ann: permission } }, (p) => {
        merges(p);
        assert.deepEqual(asked(p), ['ann']);
      });
    }

    // GitHub calls these members or collaborators too. The author of a fork's pull request is one of them.
    for (const permission of ['read', 'none']) {
      scenario(`review_record_by_an_account_with_${permission}_refuses`, { head, comments: [{ body: record, by: 'ann' }], permissions: { ann: permission } },
        (p) => refuses(p, DOES_NOT_COUNT));
    }

    scenario('review_record_by_own_account_merges_without_asking', { head, comments: [{ body: record, by: 'me', own: true }] }, (p) => {
      merges(p);
      assert.deepEqual(asked(p), []);
    });

    // gh signed in with a workflow's token writes as an app.
    scenario('review_record_by_own_app_merges', { head, comments: [{ body: record, by: 'ann', type: 'Bot', own: true }] }, merges);

    // An app may have the name of a person who can push; a deleted account has none.
    scenario('review_record_by_an_app_or_a_deleted_account_refuses_without_asking', {
      head, comments: [{ body: record, by: 'ann', type: 'Bot' }, { body: record, by: null }], permissions: { ann: 'admin' },
    }, (p) => {
      refuses(p, DOES_NOT_COUNT);
      assert.deepEqual(asked(p), []);
    });

    scenario('each_author_is_asked_for_once_and_only_when_the_record_fits', {
      head,
      comments: [{ body: 'Looks good', by: 'cat' }, { body: 'Review: pass at 9f8e7d6', by: 'the-owner' }, { body: 'Review: findings at 1a2b3c4', by: 'dan' },
        { body: record, by: 'ann' }, { body: record, by: 'ann' }, { body: record, by: 'bob' }, { body: record, by: 'ann' }],
      permissions: { ann: 'read', bob: 'read' },
    }, (p) => {
      refuses(p, DOES_NOT_COUNT);
      assert.deepEqual(asked(p), ['ann', 'bob']);
    });

    // One login within another must not be taken for it.
    scenario('a_login_like_one_that_counts_does_not_count', {
      head, comments: [{ body: record, by: 'ann-b' }, { body: record, by: 'ann' }, { body: record, by: 'b' }], permissions: { 'ann-b': 'read', ann: 'read', b: 'read' },
    }, (p) => {
      refuses(p, DOES_NOT_COUNT);
      assert.deepEqual(asked(p), ['ann-b', 'ann', 'b']);
    });

    scenario('permission_that_cannot_be_read_refuses_and_says_whose', {
      head, comments: [{ body: record, by: 'ann' }, { body: record, by: 'bob' }, { body: record, by: 'ann' }, { body: record, by: 'cat' }], permissions: { cat: 'read' },
    }, (p) => {
      refuses(p, unread('ann, bob'));
      assert.deepEqual(asked(p), ['ann', 'bob', 'cat']);
    });

    // An answer that is none of GitHub's four words is no answer.
    scenario('permission_answer_not_understood_refuses', { head, comments: [{ body: record, by: 'ann' }], permissions: { ann: '' } },
      (p) => refuses(p, unread('ann')));

    scenario('record_that_counts_after_ones_that_do_not_merges', {
      head, comments: [{ body: record, by: 'ann' }, { body: record, by: 'bob' }, { body: record, by: 'cat' }], permissions: { bob: 'read', cat: 'write' },
    }, merges);

    scenario('comment_cannot_name_its_own_author', {
      head,
      comments: [{ body: 'true - Review: pass at 1a2b3c4', by: 'ann' }, { body: 'the-owner Review: pass at 1a2b3c4', by: 'ann' },
        { body: 'x\rtrue - Review: pass at 1a2b3c4', by: 'ann' }],
      permissions: { ann: 'read' },
    }, (p) => refuses(p, 'Not merging #7: no "Review: pass at 1a2b3c4" comment'));

    scenario('record_of_an_owner_for_an_older_commit_does_not_lift_a_stranger', {
      head,
      comments: [{ body: 'Review: pass at 9f8e7d6', by: 'the-owner' }, { body: record, by: 'ann' }],
      permissions: { ann: 'read' },
    }, (p) => refuses(p, DOES_NOT_COUNT));

    scenario('comments_that_cannot_be_read_refuse', { head, comments: [{ body: record }], commentsFail: true }, (p) => {
      const r = p.run('7', noCheck);
      assert.equal(r.code, 1, r.all);
      assert.ok(!merged(p));
    });

    // Unknown options: refused before gh is called, wherever they stand.
    const typo = opt(kind, 'no-chekc');
    for (const [name, args] of Object.entries({ before_the_number: [typo, '7'], after_the_number: ['7', typo], without_a_number: [typo] })) {
      scenario(`unknown_option_${name}_refused`, {}, (p) => {
        const r = p.run(...args);
        assert.equal(r.code, 1, r.all);
        assert.ok(r.stderr.includes(`Unknown option '${typo}'`), r.all);
        assert.equal(p.read('gh-log'), '');
      });
    }

    scenario('second_word_refused', {}, (p) => {
      const r = p.run('7', '8');
      assert.equal(r.code, 1, r.all);
      assert.ok(r.stderr.includes("Give one pull request number: got '7' and '8'."), r.all);
      assert.equal(p.read('gh-log'), '');
    });

    // An empty word, as an unset variable in quotes gives, is a second word too.
    scenario('empty_second_word_refused', {}, (p) => {
      const r = p.run('7', noCheck, '');
      assert.equal(r.code, 1, r.all);
      assert.ok(r.stderr.includes("Give one pull request number: got '7' and ''."), r.all);
      assert.equal(p.read('gh-log'), '');
    });

    scenario('empty_first_word_refused', {}, (p) => {
      const r = p.run('', '7', noCheck);
      assert.equal(r.code, 1, r.all);
      assert.match(r.stderr, /Give one pull request number: got '0?' and '7'\./);
      assert.equal(p.read('gh-log'), '');
    });

    for (const [name, args] of Object.entries({ only_an_empty_word: [''], no_word: [] })) {
      scenario(`${name}_shows_the_usage`, {}, (p) => {
        const r = p.run(...args);
        assert.equal(r.code, 1, r.all);
        assert.match(r.stdout, /^Usage: wait-and-merge/);
        assert.equal(p.read('gh-log'), '');
      });
    }

    scenario('number_after_a_zero_is_not_called_an_option', {}, (p) => {
      const r = p.run('0', '7');
      assert.equal(r.code, 1, r.all);
      assert.ok(r.stderr.includes("Give one pull request number: got '0' and '7'."), r.all);
      assert.equal(p.read('gh-log'), '');
    });

    // An option without its dash, before the number.
    scenario('word_before_the_number_refused', {}, (p) => {
      const r = p.run('deploy', '7');
      assert.equal(r.code, 1, r.all);
      assert.match(r.stderr, /deploy/);
      assert.equal(p.read('gh-log'), '');
    });

    scenario('no_check_with_deploy_refused', {}, (p) => {
      const r = p.run('7', noCheck, deploy);
      assert.equal(r.code, 1, r.all);
      assert.match(r.stderr, /not deployed/i);
      assert.ok(!merged(p));
      assert.equal(p.read('gh-log'), '');
      assert.equal(p.read('deploy-log'), '');
    });
  });
}

// A script called from a PowerShell session takes over that session's strict mode.
test('wait-and-merge.ps1 merges when called from a strict-mode session', () => {
  const { spawnSync } = require('node:child_process');
  const p = setup('ps1');
  try {
    const script = path.resolve(__dirname, '../../skill/parallel-delivery/scripts/wait-and-merge.ps1').replace(/'/g, "''");
    const r = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command',
      `Set-StrictMode -Version Latest; & '${script}' 7 -NoCheck; exit $LASTEXITCODE`],
    { cwd: p.root, encoding: 'utf8', timeout: 60000, env: { ...process.env, PATH: p.bin + path.delimiter + process.env.PATH } });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.ok(merged(p));
  } finally { p.cleanup(); }
});

test('harness fake gh does not cut comments for an unknown --jq expression', () => {
  const os = require('node:os');
  const { spawnSync } = require('node:child_process');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-jq-'));
  try {
    const bin = fakeGh(tmp, rulesFor('sh', {
      head: '1a2b3c4d5e6f7890abcdef1234567890abcdef12',
      comments: ['Looks good\nReview: pass at 1a2b3c4'],
    }));
    const r = spawnSync(process.execPath, [path.join(bin, 'gh.js'), 'pr', 'view', '7', '--json', 'comments', '--jq', '.comments[].body'], { encoding: 'utf8' });
    assert.ok(r.status !== 0 || r.stdout.includes('Review: pass at 1a2b3c4'), `stdout=${r.stdout} stderr=${r.stderr}`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
  }
});

