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

const { isShared, readTeamHub, normHubUrl } = require('../src/share');

/** Git info for a worktree and its main checkout, each with its own delivery.yml (or none). */
function git({ both, worktree = both, main = both, remote = 'github.com/org/repo' } = {}) {
  const root = tmpdir('amd-hub-');
  const wt = path.join(root, 'wt');
  const repo = path.join(root, 'main');
  fs.mkdirSync(wt);
  fs.mkdirSync(repo);
  if (worktree) fs.writeFileSync(path.join(wt, 'delivery.yml'), `project: x\nteam_hub: ${worktree}\n`);
  if (main) fs.writeFileSync(path.join(repo, 'delivery.yml'), `team_hub: ${main}\n`);
  return { root: wt, repoRoot: repo, remote };
}

test('isShared needs the project listed and team_hub in both delivery.yml copies', () => {
  const hub = { url: 'https://hub.example.com', projects: ['github.com/org/repo'] };
  assert.equal(isShared(git({ both: 'https://hub.example.com/' }), hub), true);
  assert.equal(isShared(git({ both: 'https://other.example.com' }), hub), false);
  assert.equal(isShared(git({ worktree: 'https://hub.example.com', main: null }), hub), false);
  assert.equal(isShared(git({ worktree: null, main: 'https://hub.example.com' }), hub), false);
  assert.equal(isShared(git({ both: 'https://hub.example.com', remote: 'github.com/org/other' }), hub), false);
  assert.equal(isShared({ remote: null, root: null, repoRoot: null }, hub), false);
  assert.equal(isShared(git({ both: 'https://hub.example.com' }), { url: 'https://hub.example.com', projects: [] }), false);
});

test('isShared with one checkout reads the one delivery.yml', () => {
  const g = git({ both: 'https://hub.example.com' });
  assert.equal(isShared({ ...g, repoRoot: g.root }, { url: 'https://hub.example.com', projects: ['github.com/org/repo'] }), true);
});

test('readTeamHub ignores comments and quotes', () => {
  const dir = tmpdir('amd-yml-');
  fs.writeFileSync(path.join(dir, 'delivery.yml'), "# team_hub: https://x.example.com\nteam_hub: 'https://Hub.example.com/'  # ours\n");
  assert.equal(readTeamHub(dir), 'https://hub.example.com');
  assert.equal(readTeamHub(tmpdir('amd-none-')), null);
  assert.equal(normHubUrl('HTTPS://Hub.Example.com:8443/'), 'https://hub.example.com:8443');
});
