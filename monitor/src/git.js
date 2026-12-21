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

/**
 * A Claude Code worktree lives at <repo>/.claude/worktrees/<name>. Once it is removed (a finished task)
 * its folder can no longer be read, but its path still says which repository it belonged to.
 */
function repoOfRemovedWorktree(p) {
  const m = /^(.*)[\\/]\.claude[\\/]worktrees[\\/][^\\/]+[\\/]?$/.exec(p);
  return m && m[1] ? m[1] : null;
}

function readGitInfo(cwdIn) {
  const cwd = toPath(cwdIn);
  const empty = { exists: false, branch: null, detached: false, root: null, repoRoot: null, repoName: null, isWorktree: false, worktreeName: null, remote: null };
  if (!cwd) return empty;
  if (!fs.existsSync(cwd)) {
    const repo = repoOfRemovedWorktree(cwd);
    if (!repo) return { ...empty, repoName: path.basename(cwd) || null };
    return { ...empty, repoRoot: repo, repoName: path.basename(repo), isWorktree: true, worktreeName: path.basename(cwd) };
  }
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
  let commonDir = gitDir;
  if (isWorktree) {
    const common = readText(path.join(gitDir, 'commondir'));
    commonDir = common ? path.resolve(gitDir, common) : path.resolve(gitDir, '..', '..');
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
    remote: normalizeRemote(originUrl(readText(path.join(commonDir, 'config')) || '')),
  };
}

/** The `url` of `[remote "origin"]` in a git config file's text, or null. */
function originUrl(configText) {
  let inOrigin = false;
  for (const raw of configText.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith('[')) inOrigin = /^\[remote\s+"origin"\]$/.test(line);
    else if (inOrigin) {
      const m = /^url\s*=\s*(.+)$/.exec(line);
      if (m) return m[1].trim();
    }
  }
  return null;
}

/**
 * A remote URL as `host/owner/repo`, lower-case, without scheme, user, port, `.git` or trailing slash:
 * the same project on every machine, whichever way it was cloned. Local paths give null.
 */
function normalizeRemote(url) {
  if (!url) return null;
  const s = String(url).trim();
  let host;
  let rest;
  const scp = /^(?:[^@/\s]+@)?([^:/\s]+):(?!\/)(.+)$/.exec(s); // git@github.com:Org/Repo.git
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) {
    if (/^file:/i.test(s)) return null;
    let u;
    try {
      u = new URL(s);
    } catch {
      return null;
    }
    host = u.hostname;
    rest = u.pathname;
  } else if (scp && scp[1].length > 1) {
    host = scp[1];
    rest = scp[2];
  } else return null;
  rest = rest.replace(/\/+$/, '').replace(/\.git$/i, '').replace(/^\/+/, '');
  if (!host || !rest.includes('/')) return null;
  return `${host}/${rest}`.toLowerCase();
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

module.exports = { readGitInfo, GitCache, normalizeRemote };
