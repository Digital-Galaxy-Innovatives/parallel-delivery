'use strict';
// The working branch's check after a merge: one at a time in a checkout, each on a database of its own, and a check
// the machine could not run told apart from one that fails.
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { makeProject, fakeGh, rulesFor, runScript, startScript } = require('./harness');

const posix = (p) => p.replace(/\\/g, '/');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(what, ok, ms = 90000) {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`);
    await sleep(100);
  }
}

// A made-up address: the password must never show in what the script prints.
const BASE = 'postgres://tester:not-a-real-secret@127.0.0.1:5999/app?sslmode=disable';
const DB_KEYS = [
  'check_database_prefix: app_test_merge',
  'check_database_drop_command: node drop.js',
].join('\n');

// gate.js is the check: it logs which database it got, then waits for <outside>/release-<db> unless <outside>/auto is
// there. It prints <outside>/say-<db> and exits with <outside>/exit-<db> (default 0). drop.js logs the drop.
function project(kind, { prs = [7], deliveryExtra = DB_KEYS, dotenv = `DATABASE_URL="${BASE}"\n` } = {}) {
  const p = makeProject({ checkCommand: 'node gate.js', deliveryExtra });
  const o = JSON.stringify(posix(p.outside));
  const dbName = `const u = process.env.TEST_DATABASE_URL || ''; const name = u ? new URL(u).pathname.slice(1) : 'none';`;
  fs.writeFileSync(path.join(p.root, 'gate.js'), `const fs = require('fs'); const o = ${o}; ${dbName}
fs.appendFileSync(o + '/events', 'start ' + name + '\\n');
fs.writeFileSync(o + '/url-' + name, u);
const end = Date.now() + 90000;
while (!fs.existsSync(o + '/auto') && !fs.existsSync(o + '/release-' + name) && Date.now() < end) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
}
if (fs.existsSync(o + '/say-' + name)) console.error(fs.readFileSync(o + '/say-' + name, 'utf8'));
fs.appendFileSync(o + '/events', 'end ' + name + '\\n');
const f = o + '/exit-' + name; process.exit(fs.existsSync(f) ? Number(fs.readFileSync(f, 'utf8')) : 0);
`);
  fs.writeFileSync(path.join(p.root, 'drop.js'), `const fs = require('fs'); const o = ${o}; ${dbName}
fs.appendFileSync(o + '/events', 'drop ' + name + '\\n');
`);
  if (dotenv) fs.writeFileSync(path.join(p.root, '.env'), dotenv);
  const bin = fakeGh(p.outside, prs.flatMap((pr) => rulesFor(kind, { pr })));
  // Neither variable comes from the machine running the tests.
  const env = { TEST_DATABASE_URL: undefined, DATABASE_URL: undefined };
  const lock = path.join(p.root, '.git', 'parallel-delivery-check.lock');
  return {
    ...p,
    lock,
    events: () => p.read('events').split('\n').filter(Boolean),
    run: (args, extraEnv = {}) => runScript(kind, args, { root: p.root, bin, env: { ...env, ...extraEnv } }),
    start: (args) => startScript(kind, args, { root: p.root, bin, env }),
  };
}

for (const kind of ['sh', 'ps1']) {
  describe(`wait-and-merge.${kind}: the working branch's check`, () => {
    test('two_runs_close_together_take_turns_each_on_its_own_database', async () => {
      const p = project(kind, { prs: [7, 8] });
      const runs = [];
      try {
        const first = p.start(['7']);
        runs.push(first);
        await until('the check of #7 to start', () => p.events().includes('start app_test_merge_7'));
        const second = p.start(['8']);
        runs.push(second);
        await until('#8 to wait', () => /Waiting for the dev check of #7 to finish/.test(second.output()));
        await sleep(1000);
        assert.ok(!p.events().includes('start app_test_merge_8'), 'the check of #8 started beside the check of #7');
        p.write('release-app_test_merge_7', '');
        await until('the check of #8 to start', () => p.events().includes('start app_test_merge_8'));
        p.write('release-app_test_merge_8', '');
        const [a, b] = await Promise.all([first.done, second.done]);
        assert.equal(a.code, 0, a.all);
        assert.equal(b.code, 0, b.all);
        assert.deepEqual(p.events(), [
          'start app_test_merge_7', 'end app_test_merge_7', 'drop app_test_merge_7',
          'start app_test_merge_8', 'end app_test_merge_8', 'drop app_test_merge_8',
        ]);
        // Only the database name changed: user, password, host, port and options are the ones in .env.
        assert.equal(p.read('url-app_test_merge_7'), BASE.replace('/app?', '/app_test_merge_7?'));
        assert.equal(p.read('url-app_test_merge_8'), BASE.replace('/app?', '/app_test_merge_8?'));
        assert.match(a.stdout, /The check runs on a database of its own, app_test_merge_7 \(TEST_DATABASE_URL\)/);
        assert.match(a.stdout, /Dropped the check's database app_test_merge_7\./);
        assert.match(b.stdout, /dev passes its checks after #8\./);
        for (const r of [a, b]) assert.ok(!r.all.includes('not-a-real-secret'), r.all);
        assert.ok(!fs.existsSync(p.lock), 'the lock was left behind');
      } finally {
        // Whatever failed, let both runs end before their folder is removed, and show what they printed.
        p.write('auto', '');
        for (const r of await Promise.all(runs.map((x) => x.done))) if (r.code !== 0) console.log(r.all);
        p.cleanup();
      }
    });

    test('failing_check_still_drops_its_database_and_frees_the_lock', () => {
      const p = project(kind);
      try {
        p.write('auto', '');
        p.write('exit-app_test_merge_7', '1');
        const r = p.run(['7']);
        assert.equal(r.code, 3, r.all);
        assert.ok(r.stderr.includes('dev fails its checks after #7.'), r.all);
        assert.deepEqual(p.events(), ['start app_test_merge_7', 'end app_test_merge_7', 'drop app_test_merge_7']);
        assert.ok(!fs.existsSync(p.lock), 'the lock was left behind');
      } finally { p.cleanup(); }
    });

    test('machine_failure_is_not_checked_not_failing', () => {
      const p = project(kind);
      try {
        p.write('auto', '');
        p.write('say-app_test_merge_7', 'Error: spawn UNKNOWN\n    at ChildProcess.spawn (node:internal/child_process:421:11)');
        p.write('exit-app_test_merge_7', '1');
        const r = p.run(['7']);
        assert.equal(r.code, 4, r.all);
        assert.ok(r.stderr.includes('The check could not run in full: the machine refused to start part of it'), r.all);
        assert.ok(r.stderr.includes('That is not a test failure.'), r.all);
        assert.ok(r.stderr.includes('dev was not checked after #7: do not merge or deploy anything else until a check of dev has run.'), r.all);
        assert.ok(!r.all.includes('fails its checks'), r.all);
        assert.ok(p.events().includes('drop app_test_merge_7'), p.read('events'));
        assert.ok(!fs.existsSync(p.lock), 'the lock was left behind');
      } finally { p.cleanup(); }
    });

    test('a_check_that_held_the_lock_too_long_means_not_checked', () => {
      const p = project(kind, { deliveryExtra: `${DB_KEYS}\nchecks_timeout_minutes: 0` });
      try {
        fs.writeFileSync(p.lock, '5\n');
        const r = p.run(['7']);
        assert.equal(r.code, 4, r.all);
        assert.ok(r.stdout.includes('Waiting for the dev check of #5 to finish'), r.all);
        assert.ok(r.stderr.includes('Another check still holds'), r.all);
        assert.ok(r.stderr.includes('do not merge or deploy anything else until a check of dev has run.'), r.all);
        assert.equal(p.read('events'), '');
        assert.equal(fs.readFileSync(p.lock, 'utf8'), '5\n', "another run's lock was touched");
      } finally { p.cleanup(); }
    });

    test('a_prefix_that_is_not_a_test_name_is_refused', () => {
      const p = project(kind, { deliveryExtra: 'check_database_prefix: app_merge\ncheck_database_drop_command: node drop.js' });
      try {
        const r = p.run(['7']);
        assert.equal(r.code, 4, r.all);
        assert.ok(r.stderr.includes('Could not give the check its own database: check_database_prefix in delivery.yml must'), r.all);
        assert.equal(p.read('events'), '');
        assert.ok(!fs.existsSync(p.lock), 'the lock was left behind');
      } finally { p.cleanup(); }
    });

    test('no_address_to_build_from_means_not_checked', () => {
      const p = project(kind, { dotenv: '' });
      try {
        const r = p.run(['7']);
        assert.equal(r.code, 4, r.all);
        assert.ok(r.stderr.includes('none of TEST_DATABASE_URL DATABASE_URL is set, in the environment or in .env'), r.all);
        assert.equal(p.read('events'), '');
      } finally { p.cleanup(); }
    });

    test('the_environment_comes_before_env_file_and_test_database_url_first', () => {
      const p = project(kind, { dotenv: 'DATABASE_URL=postgres://a:b@127.0.0.1:1/fromfile # a comment\n' });
      try {
        p.write('auto', '');
        const r = p.run(['7'], { TEST_DATABASE_URL: 'postgres://x:not-a-real-secret@db.invalid:5432/app_test', DATABASE_URL: 'postgres://y:z@h/other' });
        assert.equal(r.code, 0, r.all);
        assert.equal(p.read('url-app_test_merge_7'), 'postgres://x:not-a-real-secret@db.invalid:5432/app_test_merge_7');
        assert.ok(!r.all.includes('not-a-real-secret'), r.all);
      } finally { p.cleanup(); }
    });

    test('env_file_value_with_a_comment_is_read', () => {
      const p = project(kind, { dotenv: 'DATABASE_URL=postgres://a:b@127.0.0.1:1/fromfile # a comment\n' });
      try {
        p.write('auto', '');
        const r = p.run(['7']);
        assert.equal(r.code, 0, r.all);
        assert.equal(p.read('url-app_test_merge_7'), 'postgres://a:b@127.0.0.1:1/app_test_merge_7');
      } finally { p.cleanup(); }
    });

    // delivery.example.yml ships check_database_prefix with only a comment after it: that is no prefix.
    test('the_example_settings_as_shipped_give_no_database', () => {
      const example = fs.readFileSync(path.join(__dirname, '../../skill/parallel-delivery/delivery.example.yml'), 'utf8');
      const lines = example.split(/\r?\n/).filter((l) => /^check_database_/.test(l));
      assert.equal(lines.length, 4, example);
      const p = project(kind, { deliveryExtra: lines.join('\n') });
      try {
        p.write('auto', '');
        const r = p.run(['7']);
        assert.equal(r.code, 0, r.all);
        assert.deepEqual(p.events(), ['start none', 'end none']);
        assert.ok(!r.all.includes('database of its own'), r.all);
      } finally { p.cleanup(); }
    });

    test('without_a_prefix_the_check_gets_no_database_but_still_takes_turns', () => {
      const p = project(kind, { deliveryExtra: '' });
      try {
        p.write('auto', '');
        const r = p.run(['7']);
        assert.equal(r.code, 0, r.all);
        assert.deepEqual(p.events(), ['start none', 'end none']);
        assert.ok(!fs.existsSync(p.lock), 'the lock was left behind');
      } finally { p.cleanup(); }
    });
  });
}
