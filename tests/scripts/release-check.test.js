'use strict';
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { makeProject, fakeGh, runScript, git } = require('./harness');

function setup(kind, { deliveryExtra = '', initialFiles = {}, commits = [], prRules = {}, crlf = false, squashIntoMain = false, mainFiles = {} } = {}) {
  const p = makeProject({ deliveryExtra });
  for (const [rel, content] of Object.entries(initialFiles)) {
    const dest = path.join(p.root, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, content);
  }
  if (Object.keys(initialFiles).length) {
    p.git('add', '.');
    p.git('commit', '-q', '-m', 'initial files');
    p.git('push', '-q', 'origin', 'dev');
  }
  // Release branch main starts at the initial commit.
  p.git('push', '-q', 'origin', 'dev:refs/heads/main');
  if (crlf) {
    const file = path.join(p.root, 'delivery.yml');
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(/\r?\n/g, '\r\n'));
    p.git('commit', '-q', '--allow-empty', '-am', 'crlf');
    p.git('push', '-q', 'origin', 'dev');
    // Keep main aligned with the settings commit so only test commits sit between main and dev.
    p.git('push', '-q', 'origin', 'dev:refs/heads/main');
  }

  // Push test commits to origin/dev through another clone, recording each commit's real SHA.
  const shas = [];
  if (commits.length) {
    const other = fs.mkdtempSync(path.join(p.tmp, 'other-'));
    git(p.tmp, 'clone', '-q', '-b', 'dev', p.remote, other);
    for (const c of commits) {
      for (const [rel, content] of Object.entries(c.files || {})) {
        const dest = path.join(other, rel);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, content);
      }
      for (const [from, to] of Object.entries(c.renames || {})) {
        const dest = path.join(other, to);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        git(other, 'mv', from, to);
      }
      git(other, 'add', '.');
      git(other, 'commit', '-q', '-m', c.message || 'change');
      shas.push(git(other, 'rev-parse', 'HEAD').trim());
    }
    git(other, 'push', '-q', 'origin', 'dev');
  }

  if (squashIntoMain || Object.keys(mainFiles).length) {
    const relClone = fs.mkdtempSync(path.join(p.tmp, 'main-'));
    git(p.tmp, 'clone', '-q', '-b', 'main', p.remote, relClone);
    if (squashIntoMain) {
      git(relClone, 'merge', '--squash', 'origin/dev');
    }
    for (const [rel, content] of Object.entries(mainFiles)) {
      const dest = path.join(relClone, rel);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, content);
    }
    git(relClone, 'add', '.');
    git(relClone, 'commit', '-q', '-m', 'release');
    git(relClone, 'push', '-q', 'origin', 'main');
  }

  const sh = kind === 'sh';
  const rules = [];
  commits.forEach((c, idx) => {
    const sha = shas[idx];
    const prs = c.prs || [];
    rules.push({
      match: new RegExp(`^api repos/\\{owner\\}/\\{repo\\}/commits/${sha}/pulls\\?per_page=100(?:$| )`),
      out: sh
        ? prs.map((pr) => `${pr.number}\x1f${pr.base || 'dev'}\x1f${(pr.labels || []).join('\x1e')}\x1f${pr.title}`).join('\n')
        : JSON.stringify(prs.map((pr) => ({
            number: pr.number,
            title: pr.title,
            merged_at: pr.merged === false ? null : '2026-12-19T00:00:00Z',
            base: { ref: pr.base || 'dev' },
            labels: (pr.labels || []).map((name) => ({ name })),
          }))),
    });
  });
  for (const [num, entries] of Object.entries(prRules)) {
    const lines = entries.flatMap((e) => (typeof e === 'string' ? [e] : e.previous_filename ? [e.filename, e.previous_filename] : [e.filename]));
    rules.push({
      match: new RegExp(`^api --paginate repos/\\{owner\\}/\\{repo\\}/pulls/${num}/files\\?per_page=100 --jq \\.\\[\\] \\| \\.filename, \\(\\.previous_filename // empty\\)$`),
      out: lines.join('\n'),
    });
  }

  const bin = fakeGh(p.outside, rules);
  return {
    ...p,
    shas,
    run: (...args) => runScript(kind, args, { root: p.root, bin, script: 'release-check' }),
  };
}

const DEFAULT_PATHS = [
  'owner_review_paths:',
  '  - src/auth/',
  '  - src/shared/*Guard*.ts',
].join('\n');

for (const kind of ['sh', 'ps1']) {
  describe(`release-check.${kind}`, () => {
    const scenario = (name, opts, body) => test(name, () => {
      const p = setup(kind, opts);
      try { body(p); } finally { p.cleanup(); }
    });

    scenario('missing_owner_review_paths_exits_0', {}, (p) => {
      const r = p.run();
      assert.equal(r.code, 0, r.all);
      assert.match(r.stdout, /No owner_review_paths configured in delivery\.yml: nothing to check\./);
      assert.equal(p.read('gh-log'), '');
    });

    scenario('empty_owner_review_paths_exits_0', {
      deliveryExtra: 'owner_review_paths:   # nothing yet\n',
    }, (p) => {
      const r = p.run();
      assert.equal(r.code, 0, r.all);
      assert.match(r.stdout, /No owner_review_paths configured in delivery\.yml: nothing to check\./);
      assert.equal(p.read('gh-log'), '');
    });

    scenario('no_commits_since_release_exits_0', { deliveryExtra: DEFAULT_PATHS }, (p) => {
      const r = p.run();
      assert.equal(r.code, 0, r.all);
      assert.equal(r.stdout.trim(), "Nothing in the owner's areas waits for approval.");
    });

    scenario('no_matching_paths_exits_0', {
      deliveryExtra: DEFAULT_PATHS,
      commits: [{
        message: 'update docs',
        files: { 'docs/notes.md': 'hello\n' },
        prs: [{ number: 10, title: 'Update docs', labels: [] }],
      }],
      prRules: { 10: ['docs/notes.md'] },
    }, (p) => {
      const r = p.run();
      assert.equal(r.code, 0, r.all);
      assert.equal(r.stdout.trim(), "Nothing in the owner's areas waits for approval.");
      assert.ok(!r.stdout.includes('#10'), r.all);
    });

    scenario('all_matching_prs_approved_exits_0', {
      deliveryExtra: DEFAULT_PATHS,
      commits: [
        {
          message: 'auth change',
          files: { 'src/auth/login.ts': 'x\n' },
          prs: [{ number: 10, title: 'Add login guard', labels: ['owner-approved'] }],
        },
        {
          message: 'guard change',
          files: { 'src/shared/AuthGuard.ts': 'y\n' },
          prs: [{ number: 11, title: 'Update AuthGuard', labels: ['agent-ready', 'owner-approved'] }],
        },
      ],
      prRules: {
        10: ['src/auth/login.ts'],
        11: ['src/shared/AuthGuard.ts', 'README.md'],
      },
    }, (p) => {
      const r = p.run();
      assert.equal(r.code, 0, r.all);
      assert.match(r.stdout, /^#10 Add login guard \[owner-approved\] \(src\/auth\/login\.ts\)\r?$/m);
      assert.match(r.stdout, /^#11 Update AuthGuard \[owner-approved\] \(src\/shared\/AuthGuard\.ts\)\r?$/m);
      assert.match(r.stdout, /^Nothing in the owner's areas waits for approval\.\r?$/m);
      assert.doesNotMatch(p.read('gh-log'), /pr (merge|comment|edit)/);
    });

    scenario('unapproved_pr_exits_1', {
      deliveryExtra: DEFAULT_PATHS,
      commits: [
        {
          message: 'approved change',
          files: { 'src/auth/login.ts': 'x\n' },
          prs: [{ number: 10, title: 'Add login check', labels: ['owner-approved'] }],
        },
        {
          message: 'unapproved change',
          files: { 'src/shared/UserGuard.ts': 'y\n' },
          prs: [{ number: 12, title: 'Add UserGuard', labels: ['agent-ready'] }],
        },
      ],
      prRules: {
        10: ['src/auth/login.ts'],
        12: ['src/shared/UserGuard.ts', 'README.md'],
      },
    }, (p) => {
      const r = p.run();
      assert.equal(r.code, 1, r.all);
      assert.match(r.stdout, /^#10 Add login check \[owner-approved\] \(src\/auth\/login\.ts\)\r?$/m);
      assert.match(r.stdout, /^#12 Add UserGuard \[not approved\] \(src\/shared\/UserGuard\.ts\)\r?$/m);
      assert.ok(!r.stdout.includes('README.md'), r.all);
      assert.ok(!r.stdout.includes("Nothing in the owner's areas waits for approval"), r.all);
    });

    scenario('custom_owner_approved_label_is_checked', {
      deliveryExtra: `${DEFAULT_PATHS}\nowner_approved_label: verified-by-owner`,
      commits: [
        {
          message: 'wrong label',
          files: { 'src/auth/a.ts': '1\n' },
          prs: [{ number: 10, title: 'Old label PR', labels: ['owner-approved'] }],
        },
        {
          message: 'right label',
          files: { 'src/auth/b.ts': '2\n' },
          prs: [{ number: 11, title: 'Custom label PR', labels: ['verified-by-owner'] }],
        },
      ],
      prRules: { 10: ['src/auth/a.ts'], 11: ['src/auth/b.ts'] },
    }, (p) => {
      const r = p.run();
      assert.equal(r.code, 1, r.all);
      assert.match(r.stdout, /^#10 Old label PR \[not approved\] \(src\/auth\/a\.ts\)\r?$/m);
      assert.match(r.stdout, /^#11 Custom label PR \[verified-by-owner\] \(src\/auth\/b\.ts\)\r?$/m);
    });

    scenario('folder_matches_nested_and_wildcard_matches_within_one_name', {
      deliveryExtra: DEFAULT_PATHS,
      commits: [
        {
          message: 'nested under auth',
          files: { 'src/auth/nested/token.ts': '1\n' },
          prs: [{ number: 10, title: 'Nested auth', labels: ['owner-approved'] }],
        },
        {
          message: 'sibling folder',
          files: { 'src/auth-extra/a.ts': '2\n' },
          prs: [{ number: 11, title: 'Sibling auth-extra', labels: [] }],
        },
        {
          message: 'nested under shared',
          files: { 'src/shared/sub/AuthGuard.ts': '3\n' },
          prs: [{ number: 12, title: 'Nested guard', labels: [] }],
        },
        {
          message: 'matching guard',
          files: { 'src/shared/Guard.ts': '4\n' },
          prs: [{ number: 13, title: 'Root guard', labels: ['owner-approved'] }],
        },
      ],
      prRules: {
        10: ['src/auth/nested/token.ts'],
        11: ['src/auth-extra/a.ts'],
        12: ['src/shared/sub/AuthGuard.ts'],
        13: ['src/shared/Guard.ts'],
      },
    }, (p) => {
      const r = p.run();
      assert.equal(r.code, 0, r.all);
      assert.match(r.stdout, /^#10 Nested auth \[owner-approved\] \(src\/auth\/nested\/token\.ts\)\r?$/m);
      assert.match(r.stdout, /^#13 Root guard \[owner-approved\] \(src\/shared\/Guard\.ts\)\r?$/m);
      assert.ok(!r.stdout.includes('#11'), r.all);
      assert.ok(!r.stdout.includes('#12'), r.all);
    });

    scenario('direct_push_touching_owner_path_is_listed_and_unapproved', {
      deliveryExtra: DEFAULT_PATHS,
      commits: [
        { message: 'direct docs push', files: { 'README.md': 'ok\n' }, prs: [] },
        { message: 'direct auth hotfix', files: { 'src/auth/hotfix.ts': 'fix\n' }, prs: [] },
      ],
    }, (p) => {
      const r = p.run();
      const hotfixShort = p.shas[1].slice(0, 7);
      assert.equal(r.code, 1, r.all);
      assert.match(r.stdout, new RegExp(`^${hotfixShort} direct auth hotfix \\(direct push, no pull request\\) \\[not approved\\] \\(src/auth/hotfix\\.ts\\)\\r?$`, 'm'));
      assert.ok(!r.stdout.includes('README.md'), r.all);
    });

    scenario('multiple_commits_from_same_pr_are_deduplicated_and_crlf_works', {
      deliveryExtra: DEFAULT_PATHS,
      crlf: true,
      commits: [
        {
          message: 'part 1',
          files: { 'src/auth/a.ts': '1\n' },
          prs: [{ number: 15, title: 'Multi commit PR', labels: [] }],
        },
        {
          message: 'part 2',
          files: { 'src/auth/b.ts': '2\n' },
          prs: [{ number: 15, title: 'Multi commit PR', labels: [] }],
        },
      ],
      prRules: { 15: ['src/auth/a.ts', 'src/auth/b.ts'] },
    }, (p) => {
      const r = p.run();
      assert.equal(r.code, 1, r.all);
      const matches = r.stdout.match(/^#15 Multi commit PR /gm) || [];
      assert.equal(matches.length, 1, r.stdout);
      const fileReads = p.read('gh-log').match(/^api --paginate repos\/\{owner\}\/\{repo\}\/pulls\/15\/files\?per_page=100 /gm) || [];
      assert.equal(fileReads.length, 1, p.read('gh-log'));
    });

    scenario('paginated_pr_files_beyond_100_and_renames_are_checked', {
      deliveryExtra: DEFAULT_PATHS,
      initialFiles: {
        'src/auth/old.ts': 'export const old = 1;\n',
        'src/auth/direct-moved.ts': 'line1\nline2\nline3\nline4\nline5\n',
      },
      commits: [
        {
          message: 'many files and rename in PR',
          files: { 'src/auth/late.ts': 'late\n' },
          renames: { 'src/auth/old.ts': 'src/other/new.ts' },
          prs: [{ number: 16, title: 'Large rename PR', labels: [] }],
        },
        {
          message: 'direct push rename out of auth',
          renames: { 'src/auth/direct-moved.ts': 'src/other/direct-moved.ts' },
          prs: [],
        },
      ],
      prRules: {
        16: [
          ...Array.from({ length: 102 }, (_, i) => `docs/f${i}.md`),
          { filename: 'src/other/new.ts', previous_filename: 'src/auth/old.ts' },
          'src/auth/late.ts',
        ],
      },
    }, (p) => {
      const r = p.run();
      const directShort = p.shas[1].slice(0, 7);
      assert.equal(r.code, 1, r.all);
      assert.match(r.stdout, /^#16 Large rename PR \[not approved\] \(src\/auth\/old\.ts, src\/auth\/late\.ts\)\r?$/m);
      assert.match(r.stdout, new RegExp(`^${directShort} direct push rename out of auth \\(direct push, no pull request\\) \\[not approved\\] \\(src/auth/direct-moved\\.ts\\)\\r?$`, 'm'));
    });

    scenario('squash_merged_release_skips_already_released_files', {
      deliveryExtra: DEFAULT_PATHS,
      commits: [
        {
          message: 'released auth change',
          files: { 'src/auth/released.ts': 'v1\n' },
          prs: [{ number: 17, title: 'Already released PR', labels: [] }],
        },
        {
          message: 'released direct auth change',
          files: { 'src/auth/direct-released.ts': 'v1\n' },
          prs: [],
        },
      ],
      prRules: { 17: ['src/auth/released.ts'] },
      squashIntoMain: true,
    }, (p) => {
      const r = p.run();
      assert.equal(r.code, 0, r.all);
      assert.equal(r.stdout.trim(), "Nothing in the owner's areas waits for approval.");
      assert.ok(!r.stdout.includes('#17'), r.all);
    });

    scenario('partially_released_pr_lists_only_files_still_differing', {
      deliveryExtra: DEFAULT_PATHS,
      commits: [{
        message: 'two auth files',
        files: { 'src/auth/already.ts': 'same\n', 'src/auth/pending.ts': 'diff\n' },
        prs: [{ number: 18, title: 'Partial PR', labels: [] }],
      }],
      prRules: { 18: ['src/auth/already.ts', 'src/auth/pending.ts'] },
      mainFiles: { 'src/auth/already.ts': 'same\n' },
    }, (p) => {
      const r = p.run();
      assert.equal(r.code, 1, r.all);
      assert.match(r.stdout, /^#18 Partial PR \[not approved\] \(src\/auth\/pending\.ts\)\r?$/m);
      assert.ok(!r.stdout.includes('src/auth/already.ts'), r.all);
    });

    scenario('base_branch_and_path_matching_are_case_sensitive', {
      deliveryExtra: DEFAULT_PATHS,
      commits: [
        {
          message: 'wrong-case base PR ignored',
          files: { 'src/auth/case.ts': '1\n' },
          prs: [
            { number: 19, title: 'Uppercase base PR', base: 'DEV', labels: [] },
            { number: 20, title: 'Exact base PR', base: 'dev', labels: ['owner-approved'] },
          ],
        },
        {
          message: 'wrong-case paths ignored',
          files: { 'src/Auth/upper.ts': '1\n', 'src/shared/authguard.ts': '2\n' },
          prs: [{ number: 21, title: 'Wrong case paths', base: 'dev', labels: [] }],
        },
      ],
      prRules: {
        19: ['src/auth/case.ts'],
        20: ['src/auth/case.ts'],
        21: ['src/Auth/upper.ts', 'src/shared/authguard.ts'],
      },
    }, (p) => {
      const r = p.run();
      assert.equal(r.code, 0, r.all);
      assert.match(r.stdout, /^#20 Exact base PR \[owner-approved\] \(src\/auth\/case\.ts\)\r?$/m);
      assert.ok(!r.stdout.includes('#19'), r.all);
      assert.ok(!r.stdout.includes('#21'), r.all);
    });

    scenario('requests_per_page_100_when_listing_commit_prs', {
      deliveryExtra: DEFAULT_PATHS,
      commits: [{
        message: 'check per_page',
        files: { 'src/auth/p.ts': '1\n' },
        prs: [{ number: 22, title: 'Per page PR', labels: ['owner-approved'] }],
      }],
      prRules: { 22: ['src/auth/p.ts'] },
    }, (p) => {
      const r = p.run();
      assert.equal(r.code, 0, r.all);
      assert.ok(p.read('gh-log').includes(`api repos/{owner}/{repo}/commits/${p.shas[0]}/pulls?per_page=100`), p.read('gh-log'));
    });

    scenario('flush_left_owner_review_paths_items_are_read', {
      deliveryExtra: [
        'owner_review_paths:',
        '- protected/',
        '- config/*.yml',
      ].join('\n'),
      commits: [{
        message: 'touch protected file',
        files: { 'protected/secret.ts': '1\n' },
        prs: [{ number: 23, title: 'Protected change', labels: [] }],
      }],
      prRules: { 23: ['protected/secret.ts'] },
    }, (p) => {
      const r = p.run();
      assert.equal(r.code, 1, r.all);
      assert.match(r.stdout, /^#23 Protected change \[not approved\] \(protected\/secret\.ts\)\r?$/m);
    });

    scenario('accented_filenames_match_and_print_cleanly', {
      deliveryExtra: [
        'owner_review_paths:',
        '  - café/',
        '  - src/*é*.ts',
      ].join('\n'),
      commits: [{
        message: 'accented files',
        files: { 'café/menu.ts': '1\n', 'src/résumé.ts': '2\n' },
        prs: [{ number: 24, title: 'Café update', labels: [] }],
      }],
      prRules: { 24: ['café/menu.ts', 'src/résumé.ts'] },
    }, (p) => {
      const r = p.run();
      assert.equal(r.code, 1, r.all);
      assert.match(r.stdout, /^#24 Café update \[not approved\] \(café\/menu\.ts, src\/résumé\.ts\)\r?$/m);
    });
  });
}

test('release-check.ps1 restores Console OutputEncoding after running', () => {
  const { spawnSync } = require('node:child_process');
  const p = setup('ps1', { deliveryExtra: DEFAULT_PATHS });
  try {
    const script = path.resolve(__dirname, '../../skill/parallel-delivery/scripts/release-check.ps1');
    const r = spawnSync('pwsh', [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command',
      `[Console]::OutputEncoding = [System.Text.Encoding]::ASCII; & '${script.replace(/'/g, "''")}' | Out-Null; Write-Output ([Console]::OutputEncoding.CodePage)`,
    ], { cwd: p.root, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout.trim(), '20127');
  } finally {
    p.cleanup();
  }
});
