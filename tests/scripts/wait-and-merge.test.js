'use strict';
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const { setup, opt } = require('./harness');
void opt;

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
  });
}

