'use strict';
const fs = require('node:fs');
const path = require('node:path');

/**
 * Which sessions may go to a team hub. Two things must both hold: the developer listed the
 * project for that hub (their own config), and the project's committed delivery.yml names that hub,
 * in the session's own checkout and in the main checkout alike.
 */

const TTL_MS = 5000;
const cache = new Map(); // dir -> { at, hub }

/** Lower-case scheme and host, no trailing slash: two spellings of one hub compare equal. */
function normHubUrl(url) {
  const s = String(url || '').trim();
  try {
    const u = new URL(s);
    const port = u.port ? `:${u.port}` : '';
    return `${u.protocol}//${u.hostname}${port}${u.pathname.replace(/\/+$/, '')}`;
  } catch {
    return s.replace(/\/+$/, '').toLowerCase();
  }
}

/** The `team_hub:` named by `<dir>/delivery.yml`, normalised, or null. Read at most every 5 s per folder. */
function readTeamHub(dir, now = Date.now()) {
  if (!dir) return null;
  const hit = cache.get(dir);
  if (hit && now - hit.at < TTL_MS) return hit.hub;
  let hub = null;
  try {
    const text = fs.readFileSync(path.join(dir, 'delivery.yml'), 'utf8');
    const m = /^team_hub:\s*["']?([^"'\s#]+)/m.exec(text);
    if (m) hub = normHubUrl(m[1]);
  } catch {
    /* no delivery.yml: not shared */
  }
  cache.set(dir, { at: now, hub });
  return hub;
}

/** May a session with this git info go to this hub ({ url, projects })? */
function isShared(git, hub, now = Date.now()) {
  if (!git || !git.remote || !git.root || !git.repoRoot || !hub) return false;
  if (!(hub.projects || []).includes(git.remote)) return false;
  const want = normHubUrl(hub.url);
  if (readTeamHub(git.root, now) !== want) return false;
  return git.repoRoot === git.root || readTeamHub(git.repoRoot, now) === want;
}

module.exports = { isShared, readTeamHub, normHubUrl };
