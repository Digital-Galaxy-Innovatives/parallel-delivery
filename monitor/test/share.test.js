'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { tmpdir } = require('./helpers');
const { readGitInfo, normalizeRemote } = require('../src/git');

/** A main repository with an origin, plus a linked worktree of it. */
function repoWithWorktree(url = 'git@github.com:Org/Repo.git') {
  const root = tmpdir('amd-share-');
  const main = path.join(root, 'main');
  const gitDir = path.join(main, '.git');
  fs.mkdirSync(path.join(gitDir, 'worktrees', 'wt'), { recursive: true });
  fs.writeFileSync(path.join(gitDir, 'HEAD'), 'ref: refs/heads/main\n');
  const remote = url ? `[remote "origin"]\n\turl = ${url}\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n` : '';
  fs.writeFileSync(path.join(gitDir, 'config'), `[core]\n\tbare = false\n[remote "upstream"]\n\turl = https://github.com/someone/else\n${remote}`);
  const wt = path.join(root, 'wt');
  fs.mkdirSync(wt);
  fs.writeFileSync(path.join(wt, '.git'), `gitdir: ${path.join(gitDir, 'worktrees', 'wt')}\n`);
  fs.writeFileSync(path.join(gitDir, 'worktrees', 'wt', 'HEAD'), 'ref: refs/heads/feature/x\n');
  fs.writeFileSync(path.join(gitDir, 'worktrees', 'wt', 'commondir'), '../..\n');
  return { root, main, wt };
}

test('normalizeRemote', () => {
  const cases = {
    'git@github.com:Org/Repo.git': 'github.com/org/repo',
    'https://github.com/org/repo': 'github.com/org/repo',
    'https://user:pw@GitHub.com:443/Org/Repo.git/': 'github.com/org/repo',
    'ssh://git@github.com:22/org/repo.git': 'github.com/org/repo',
    'C:/local/bare.git': null,
    '/srv/git/bare.git': null,
    'file:///srv/git/bare.git': null,
    '': null,
  };
  for (const [i, o] of Object.entries(cases)) assert.equal(normalizeRemote(i), o, i);
  assert.equal(normalizeRemote(null), null);
});

test('readGitInfo reads origin from the main repo for a worktree', () => {
  const r = repoWithWorktree();
  assert.equal(readGitInfo(r.wt).remote, 'github.com/org/repo');
  assert.equal(readGitInfo(r.main).remote, 'github.com/org/repo');
  assert.equal(readGitInfo(repoWithWorktree(null).main).remote, null);
});
