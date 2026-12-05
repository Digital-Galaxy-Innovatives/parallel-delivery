'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { toPath } = require('./util');

/**
 * Branch / worktree lookup that never runs git. `git status` can take the index lock in a
 * worktree an agent is actively using; reading .git/HEAD cannot interfere with anything.
 */
function readText(p) {
  try {
    return fs.readFileSync(p, 'utf8').trim();
  } catch {
    return null;
  }
}

function findDotGit(start) {
  let dir = path.resolve(start);
  for (let i = 0; i < 50; i++) {
    const g = path.join(dir, '.git');
    let st = null;
    try {
      st = fs.statSync(g);
    } catch {
      /* keep walking */
    }
    if (st) return { root: dir, gitPath: g, isFile: st.isFile() };
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

function readGitInfo(cwdIn) {
  const cwd = toPath(cwdIn);
  const empty = { exists: false, branch: null, detached: false, root: null, repoRoot: null, repoName: null, isWorktree: false, worktreeName: null };
  if (!cwd) return empty;
  if (!fs.existsSync(cwd)) return { ...empty, repoName: path.basename(cwd) || null };
  const found = findDotGit(cwd);
  if (!found) return { ...empty, exists: true, repoName: path.basename(cwd) };

  let gitDir = found.gitPath;
  let isWorktree = false;
  if (found.isFile) {
    const txt = readText(found.gitPath) || '';
    const m = /^gitdir:\s*(.+)$/m.exec(txt);
    if (!m) return { ...empty, exists: true, root: found.root, repoRoot: found.root, repoName: path.basename(found.root) };
    gitDir = path.resolve(found.root, m[1].trim());
    isWorktree = true;
  }

  const head = readText(path.join(gitDir, 'HEAD')) || '';
  let branch = null;
  let detached = false;
  const ref = /^ref:\s*refs\/heads\/(.+)$/.exec(head);
  if (ref) branch = ref[1];
  else if (/^[0-9a-f]{7,40}$/i.test(head)) {
    branch = head.slice(0, 7);
    detached = true;
  } else if (head.startsWith('ref:')) branch = head.slice(4).trim();

  let repoRoot = found.root;
  if (isWorktree) {
    const common = readText(path.join(gitDir, 'commondir'));
    const commonDir = common ? path.resolve(gitDir, common) : path.resolve(gitDir, '..', '..');
    repoRoot = path.basename(commonDir) === '.git' ? path.dirname(commonDir) : commonDir;
  }
  return {
    exists: true,
    branch,
    detached,
    root: found.root,
    repoRoot,
    repoName: path.basename(repoRoot),
    isWorktree,
    worktreeName: isWorktree ? path.basename(found.root) : null,
  };
}

/** Small TTL cache so a poll loop over many sessions does not re-read the same files every tick. */
class GitCache {
  constructor(ttlMs = 3000, now = Date.now) {
    this.ttl = ttlMs;
    this.now = now;
    this.map = new Map();
  }
  get(cwd) {
    if (!cwd) return readGitInfo(null);
    const hit = this.map.get(cwd);
    const t = this.now();
    if (hit && t - hit.at < this.ttl) return hit.info;
    const info = readGitInfo(cwd);
    this.map.set(cwd, { at: t, info });
    return info;
  }
}

module.exports = { readGitInfo, GitCache };
