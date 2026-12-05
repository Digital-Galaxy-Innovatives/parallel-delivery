'use strict';
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { setup, opt } = require('./harness');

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

    scenario('behind_is_explained', { mergeState: 'BEHIND' }, (p) => {
      const r = p.run('7');
      assert.equal(r.code, 1, r.all);
      assert.ok(r.stderr.includes('GitHub requires branches to be up to date before merging'), r.all);
      assert.ok(!merged(p));
    });

    scenario('conflict_message', { mergeable: 'CONFLICTING' }, (p) => {
      const r = p.run('7');
      assert.ok(r.stderr.includes('#7 conflicts with dev: bring the branch up to date first, then run this again.'), r.all);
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
      const r = p.run('7');
      assert.equal(r.code, 0, r.all);
      assert.ok(r.all.includes('Could not list the open pull requests into dev'), r.all);
      assert.ok(!r.all.includes('No open pull request'), r.all);
      assert.match(p.read('check-log'), /ran/);
    });

    scenario('green_working_branch_deploys', {}, (p) => {
      const r = p.run('7', deploy);
      assert.equal(r.code, 0, r.all);
      assert.ok(r.stdout.includes('Checking dev: node check.js'), r.all);
      assert.ok(r.stdout.includes('dev passes its checks after #7.'), r.all);
      assert.match(p.read('deploy-log'), /deployed/);
    });

    scenario('red_working_branch_blocks_deploy', {}, (p) => {
      p.write('check-exit', '1');
      const r = p.run('7', deploy);
      assert.equal(r.code, 3, r.all);
      assert.ok(r.stderr.includes('dev fails its checks after #7. Do not merge or deploy anything else'), r.all);
      assert.equal(p.read('deploy-log'), '');
      assert.ok(r.stdout.includes('No open pull request into dev'), r.all);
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
      assert.ok(r.all.includes('Did not check dev'), r.all);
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

    scenario('dirty_checkout_is_not_checked', {}, (p) => {
      fs.writeFileSync(path.join(p.root, 'scratch.txt'), 'x');
      const r = p.run('7', deploy);
      assert.equal(r.code, 4, r.all);
      assert.equal(p.read('check-log'), '');
    });

    scenario('no_check_command_is_not_checked', {}, (p) => {
      const r = p.run('7', deploy);
      assert.equal(r.code, 4, r.all);
      assert.ok(r.all.includes('Did not check dev: no check_command in delivery.yml.'), r.all);
      assert.equal(p.read('deploy-log'), '');
    }, { checkCommand: '' });
  });
}

