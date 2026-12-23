'use strict';
// GitHub's raw answers, made into one plain snapshot. Nothing a comment or a title says is trusted beyond its shape.
const fs = require('node:fs');
const { runsSince } = require('./rules.cjs');

const STATUS_TITLE = 'Delivery status';
const FLEET_WORKFLOWS = ['fleet-supervise', 'fleet-build', 'fleet-review', 'fleet-preflight'];
const TRUSTED = ['OWNER', 'MEMBER', 'COLLABORATOR'];

const ms = (v) => (typeof v === 'number' ? v : Date.parse(v) || 0);
const trusted = (c) => TRUSTED.includes(c.author_association);
const word = (v) => typeof v === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,99}$/.test(v);
const ref = (v) => word(v) && !v.includes('..') && !v.includes('//') && !v.endsWith('/');
const count = (v) => Number.isInteger(v) && v >= 0;

// Each kind of marked comment: who may write it, and its shape.
const MARKERS = {
  brief: { mine: true, ok: (d) => count(d.issue) && count(d.attempt) && ['build', 'fix', 'update'].includes(d.kind) && ref(d.branch)
    && ref(d.from) && word(d.tool) && word(d.model) && word(d.effort) && Array.isArray(d.runner) && d.runner.every(word)
    && d.runner.some((l) => /^server-./.test(l))
    && typeof d.counts === 'boolean' },
  status: { mine: true, ok: () => true },
  result: { mine: false, ok: (d) => ['done', 'failed', 'over'].includes(d.outcome) },
  card: { mine: false, ok: (d) => word(d.server) && count(d.jobs) && ms(d.at) > 0 && Array.isArray(d.tools)
    && d.tools.every((t) => t && word(t.tool) && Array.isArray(t.models) && t.models.every(word) && word(t.account)) },
};

const MARKER = /^<!--\s*fleet:([a-z]+)\s+(.*?)\s*-->\s*$/;

function markers(comments, number, me, bad) {
  const found = [];
  for (const c of comments) {
    const [first, ...rest] = String(c.body || '').split(/\r?\n/);
    const m = MARKER.exec(first);
    if (!m || !Object.hasOwn(MARKERS, m[1])) continue;
    const [, kind, json] = m;
    if (MARKERS[kind].mine ? c.user?.login !== me : !trusted(c)) continue;
    let data = null;
    try { data = JSON.parse(json); } catch { bad.push(`comment ${c.id} on #${number}: its fleet:${kind} marker is not JSON, so it is ignored.`); continue; }
    if (!data || typeof data !== 'object' || !MARKERS[kind].ok(data)) {
      bad.push(`comment ${c.id} on #${number}: its fleet:${kind} marker lacks what it needs, so it is ignored.`);
      continue;
    }
    found.push({ kind, data, id: c.id, at: ms(c.created_at), body: c.body, text: rest.join('\n').trim() });
  }
  return found;
}

const plainComments = (comments) => comments.filter((c) => !MARKER.test(String(c.body || '').split(/\r?\n/)[0]));

function claims(comments) {
  const files = [];
  for (const c of plainComments(comments).filter(trusted)) {
    for (const m of String(c.body).matchAll(/Shared files I will change:\s*(.*)/gi)) {
      const line = m[1].split(/\.\s+(?:Migration|Branch)\b/i)[0];
      const quoted = [...line.matchAll(/`([^`]+)`/g)].map((q) => q[1]);
      const names = quoted.length ? quoted : line.replace(/\.\s*$/, '').split(',').map((x) => x.trim());
      files.push(...names.filter((x) => x && x.toLowerCase() !== 'none'));
    }
  }
  return [...new Set(files)];
}

function patternRegex(pattern) {
  const parts = (pattern || 'feature/<initials>-<issue>-<slug>').split(/(<[^>]*>)/).map((p) => {
    if (p === '<issue>') return '(\\d+)';
    if (p === '<slug>') return '.+';
    if (/^<.*>$/.test(p)) return '[^/]+?';
    return p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  });
  return new RegExp(`^${parts.join('')}$`);
}

function storyOf(branch, body, briefs, pattern) {
  const brief = briefs.find((b) => b.branch === branch);
  if (brief) return brief.issue;
  const closes = /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s+#(\d+)/i.exec(body || '');
  // A pattern without <issue> captures nothing.
  const number = (closes || patternRegex(pattern).exec(branch))?.[1];
  return number ? Number(number) : null;
}

function checkState(c) {
  if (c.__typename === 'StatusContext') return c.state === 'SUCCESS' ? 'pass' : ['PENDING', 'EXPECTED'].includes(c.state) ? 'pending' : 'fail';
  if (c.status !== 'COMPLETED') return 'pending';
  if (['SUCCESS', 'NEUTRAL', 'SKIPPED'].includes(c.conclusion)) return 'pass';
  return c.conclusion === 'CANCELLED' ? 'cancel' : 'fail';
}

const workflowName = (run) => String(run.path || '').split('@')[0].split('/').pop().replace(/\.ya?ml$/, '');

function workingCheck(sha, headRuns) {
  const latest = new Map();
  for (const r of headRuns) {
    if (FLEET_WORKFLOWS.includes(workflowName(r)) || FLEET_WORKFLOWS.includes(r.name)) continue;
    const key = `${r.path || r.name} ${r.event}`;
    if (!latest.has(key) || r.id > latest.get(key).id) latest.set(key, r);
  }
  const runs = [...latest.values()];
  const done = runs.filter((r) => r.status === 'completed');
  const failed = done.filter((r) => !['success', 'neutral', 'skipped'].includes(r.conclusion)).map((r) => r.name);
  const check = failed.length ? 'red' : done.length < runs.length ? 'running' : runs.length ? 'green' : 'missing';
  return { sha, check, failed };
}

function jobRun(r) {
  const workflow = workflowName(r);
  const title = String(r.display_title || '');
  const build = workflow === 'fleet-build' && /^fleet-build issue=(\d+) brief=(\d+)/.exec(title);
  const review = workflow === 'fleet-review' && /^fleet-review pr=(\d+) head=([0-9a-f]+) round=(\d+)/.exec(title);
  const base = { workflow, id: r.id, status: r.status, conclusion: r.conclusion, createdAt: ms(r.created_at) };
  if (build) return { ...base, issue: Number(build[1]), brief: Number(build[2]) };
  if (review) return { ...base, pr: Number(review[1]), head: review[2], round: Number(review[3]) };
  return null;
}

const ownBriefs = (comments, number, me) => markers(comments, number, me, [])
  .filter((m) => m.kind === 'brief' && m.data.issue === number).map((m) => ({ ...m.data, id: m.id }));

// The status issue: titled exactly so, and opened by someone who may write here.
function statusIssue(issues, me) {
  return issues.filter((i) => !i.pull_request && i.title === STATUS_TITLE && (i.user?.login === me || trusted(i)))
    .sort((a, b) => a.number - b.number)[0] || null;
}

// The open issues whose comments can matter: named are those a pull request or a branch points to.
function wanted(issues, me, named, cfg) {
  const status = statusIssue(issues, me);
  const relevant = ['fleet', 'needs-attention', 'overlap', cfg.labels.ready, ...cfg.labels.decision, ...cfg.labels.person];
  return issues.filter((i) => !i.pull_request && i.comments > 0
    && (i.number === status?.number || named.has(i.number) || i.assignees.length || i.labels.some((l) => relevant.includes(l.name.toLowerCase())))).map((i) => i.number);
}

function snapshot(raw, cfg, now) {
  const { me } = raw;
  const bad = [];
  const comments = (n) => raw.comments[n] || [];
  const issuesOnly = raw.issues.filter((i) => !i.pull_request);
  const status = statusIssue(raw.issues, me);
  const found = new Map(issuesOnly.map((i) => [i.number, markers(comments(i.number), i.number, me, bad)]));

  const briefs = [];
  const results = [];
  for (const [number, list] of found) {
    for (const m of list) {
      if (m.kind === 'brief' && m.data.issue === number) briefs.push({ ...m.data, id: m.id, at: m.at, text: m.text });
      if (m.kind === 'result') results.push({ ...m.data, id: m.id, on: number, at: m.at });
    }
  }
  const storyIn = (p) => storyOf(p.headRefName, p.body, briefs, cfg.branch_pattern);
  const prs = raw.prs.map((p) => {
    const own = comments(p.number).filter((c) => c.user?.login === me).map((c) => c.body);
    for (const m of markers(comments(p.number), p.number, me, bad)) if (m.kind === 'result') results.push({ ...m.data, id: m.id, on: p.number, at: m.at });
    const reviews = comments(p.number).filter((c) => trusted(c) || c.user?.login === me).map((c) => {
      const m = /^Review: (pass|findings) at ([0-9a-fA-F]{7,40})(?=\s|$)/.exec(String(c.body || '').split(/\r?\n/)[0]);
      return m ? { id: c.id, verdict: m[1], commit: m[2].toLowerCase(), at: ms(c.created_at), body: c.body } : null;
    }).filter(Boolean);
    return { number: p.number, branch: p.headRefName, head: p.headRefOid, base: p.baseRefName, mergeable: p.mergeable, draft: !!p.isDraft,
      fork: !!p.isCrossRepository, createdAt: ms(p.createdAt),
      // Anyone can open a fork's pull request and name any issue in it: it counts for a story only once merged.
      story: p.isCrossRepository ? null : storyIn(p),
      checks: (p.statusCheckRollup || []).filter((c) => !FLEET_WORKFLOWS.includes(c.workflowName)).map((c) => {
        const url = String(c.detailsUrl || c.targetUrl || '');
        return { name: String(c.name || c.context), state: checkState(c), url: /^https:\/\/\S+$/.test(url) ? url : '' };
      }), reviews, own };
  });
  for (const r of results) {
    r.brief = Number(r.brief) || null;
    r.resetAt = ms(r.resetAt) || null;
    r.account = word(r.account) ? r.account : null;
  }

  const issues = issuesOnly.map((i) => {
    const list = comments(i.number);
    const starting = plainComments(list).filter(trusted).find((c) => /Starting on branch/i.test(c.body));
    const firstBrief = briefs.filter((b) => b.issue === i.number).sort((a, b) => a.id - b.id)[0];
    const firstPr = prs.filter((p) => p.story === i.number).map((p) => p.createdAt).sort()[0];
    return { number: i.number, title: i.title, body: i.body || '', labels: i.labels.map((l) => l.name),
      assignees: i.assignees.map((a) => a.login), createdAt: ms(i.created_at), updatedAt: ms(i.updated_at), claimed: claims(list),
      claimedAt: (starting && ms(starting.created_at)) || firstBrief?.at || firstPr || null,
      own: list.filter((c) => c.user?.login === me).map((c) => c.body) };
  });

  const card = status ? found.get(status.number).filter((m) => m.kind === 'card') : [];
  const kept = status ? found.get(status.number).filter((m) => m.kind === 'status').pop() : null;
  const s = {
    now, me, cfg, bad, briefs, results, prs, issues,
    working: workingCheck(raw.head, raw.headRuns),
    status: { issue: status?.number ?? null, labels: status ? status.labels.map((l) => l.name) : [], commentId: kept?.id ?? null,
      body: kept?.body ?? '', state: kept?.data ?? {} },
    cards: card.map((m) => ({ ...m.data, at: ms(m.data.at) })),
    merged: raw.merged.map((p) => ({ number: p.number, branch: p.headRefName, mergedAt: ms(p.mergedAt),
      story: storyIn(p) })),
    runs: raw.jobRuns.map(jobRun).filter(Boolean),
    remoteBranches: raw.remoteBranches,
    changes: [],
    lock: raw.lock,
  };
  return s;
}

// The open story branches, whose changed files the overlap watch compares.
function storyBranches(s) {
  const open = new Map(s.issues.filter((i) => i.number !== s.status.issue).map((i) => [i.number, i]));
  const branches = new Map();
  const fleet = new Map();
  for (const b of [...s.briefs].sort((a, b) => a.attempt - b.attempt || a.id - b.id)) fleet.set(b.issue, b.branch);
  const add = (story, branch) => {
    if (open.has(story) && s.remoteBranches.includes(branch) && ![s.cfg.working_branch, s.cfg.release_branch].includes(branch)) {
      branches.set(branch, story);
    }
  };
  const superseded = new Set(s.briefs.map((b) => b.branch).filter((b) => ![...fleet.values()].includes(b)));
  for (const [story, branch] of fleet) add(story, branch);
  for (const p of s.prs) if (!p.fork && p.base === s.cfg.working_branch && !superseded.has(p.branch)) add(p.story, p.branch);
  const pattern = patternRegex(s.cfg.branch_pattern);
  for (const branch of s.remoteBranches) {
    const m = pattern.exec(branch);
    if (m && !superseded.has(branch) && open.get(Number(m[1]))?.assignees.length && !fleet.has(Number(m[1]))) add(Number(m[1]), branch);
  }
  return [...branches].map(([branch, story]) => ({ story, branch }));
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

// Who holds a pass lock, or null when its owner has ended.
function lockHolder(file) {
  let pid = 0;
  try {
    pid = Number(fs.readFileSync(file, 'utf8').trim());
  } catch {
    // Unreadable, or gone: its age decides.
  }
  if (pid > 0) return alive(pid) ? `process ${pid}` : null;
  // Its owner may be between creating the file and writing its id into it.
  const made = fs.statSync(file, { throwIfNoEntry: false });
  return made && Date.now() - made.mtimeMs < 10000 ? 'just starting' : null;
}

// One pass at a time in a checkout. Returns null when the lock is taken, else who holds it.
function takeLock(file) {
  const aside = `${file}.${process.pid}`;
  for (;;) {
    try {
      fs.writeFileSync(file, `${process.pid}\n`, { flag: 'wx' });
      return null;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
    }
    const holder = lockHolder(file);
    if (holder) return holder;
    // Renaming the dead owner's file away is a step only one pass can take: the others find it gone.
    try {
      fs.renameSync(file, aside);
    } catch (e) {
      if (e.code === 'ENOENT') continue;
      throw e;
    }
    // It may have become a living pass's lock since it was read: then it goes back, never over a newer one.
    const kept = lockHolder(aside);
    if (kept) {
      try {
        fs.linkSync(aside, file);
      } catch (e) {
        if (e.code !== 'EEXIST') throw e;
      }
    }
    fs.rmSync(aside, { force: true });
    if (kept) return kept;
  }
}

// Only a lock that still names this process: another pass may hold it by now.
function dropLock(file) {
  if (fs.existsSync(file) && Number(fs.readFileSync(file, 'utf8')) === process.pid) fs.rmSync(file, { force: true });
}

// "<pull request> <pid> <start>", as wait-and-merge writes it.
function readLock(file) {
  if (!fs.existsSync(file)) return null;
  const [pr, pid] = fs.readFileSync(file, 'utf8').split('\n')[0].trim().split(/\s+/);
  const number = (v) => (/^\d+$/.test(v || '') && Number(v) > 0 ? Number(v) : null);
  return { pr: number(pr), pid: number(pid), alive: number(pid) ? alive(number(pid)) : false };
}

// Asks GitHub and git for everything, then makes the snapshot.
function read(gh, cfg, now) {
  gh.fetch();
  const me = gh.me();
  const issues = gh.openIssues();
  const prs = gh.openPrs();
  const remoteBranches = gh.remoteBranches();
  const pattern = patternRegex(cfg.branch_pattern);
  const named = new Set([...prs.map((p) => storyOf(p.headRefName, p.body, [], cfg.branch_pattern)),
    ...remoteBranches.map((b) => Number(pattern.exec(b)?.[1]))]);
  const comments = {};
  for (const n of [...wanted(issues, me, named, cfg), ...prs.map((p) => p.number)]) comments[n] = gh.comments(n);
  const head = gh.head(cfg.working_branch);
  const raw = { me, issues, comments, prs, head, merged: gh.mergedPrs(cfg.working_branch), jobRuns: [], headRuns: gh.headRuns(head),
    remoteBranches, lock: readLock(gh.lockFile()) };
  const s = snapshot(raw, cfg, now);
  // Read last: how far back they are needed depends on the briefs and reviews.
  s.runs = gh.jobRuns(runsSince(s)).map(jobRun).filter(Boolean);
  s.changes = storyBranches(s).flatMap((b) => {
    try {
      return [{ ...b, files: gh.changedFiles(cfg.working_branch, b.branch) }];
    } catch {
      s.bad.push(`The branch of #${b.story} cannot be compared with ${cfg.working_branch}: the overlap watch leaves it out.`);
      return [];
    }
  });
  return s;
}

module.exports = { read, snapshot, storyBranches, ownBriefs, takeLock, dropLock, readLock, STATUS_TITLE };
