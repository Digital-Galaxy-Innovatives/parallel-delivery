'use strict';
// GitHub's raw answers, made into one plain snapshot. Nothing a comment or a title says is trusted beyond its shape.
const fs = require('node:fs');
const path = require('node:path');
const { runsSince } = require('./rules.cjs');

const STATUS_TITLE = 'Delivery status';
const FLEET_WORKFLOWS = ['fleet-supervise', 'fleet-build', 'fleet-review', 'fleet-preflight'];

const ms = (v) => (typeof v === 'number' ? v : Date.parse(v) || 0);
const word = (v) => typeof v === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,99}$/.test(v);
const ref = (v) => word(v) && !v.includes('..') && !v.includes('//') && !v.endsWith('/');
const count = (v) => Number.isInteger(v) && v >= 0;

// Tells whether what somebody wrote counts: its author is the account this runs as, or can push to the repository.
// GitHub's author_association does not say that: a member or a collaborator may have no more than read access. It is
// asked with permission(login), once per author. When there is no answer this throws, and nothing goes on: to leave the
// comment out instead could hide a review's findings, or the status issue. An app or a deleted account cannot be asked
// about, and does not count.
function counter(me, permission) {
  const known = new Map();
  const canPush = (login) => {
    const unread = (why) => new Error(`could not read whether ${login} can push to this repository, and without that no comment of theirs can be judged: ${why}`);
    let answer;
    try {
      answer = permission(login);
    } catch (e) {
      // GitHub knows no such account any more. Another 404 is about the question, not the person: that is no answer.
      if (/ is not a user \(HTTP 404\)/.test(e.message)) return false;
      throw unread(e.message);
    }
    // GitHub says write for the maintain role too, and read for triage.
    if (!['admin', 'write', 'read', 'none'].includes(answer)) throw unread(`GitHub answered "${answer}"`);
    return answer === 'admin' || answer === 'write';
  };
  return ({ user }) => {
    if (user?.login && user.login === me) return true;
    if (user?.type !== 'User') return false;
    if (!known.has(user.login)) known.set(user.login, canPush(user.login));
    return known.get(user.login);
  };
}

// Each kind of marked comment: whether only the account this runs as may write it, and its shape.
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

function markers(comments, number, me, counts, bad) {
  const found = [];
  for (const c of comments) {
    const [first, ...rest] = String(c.body || '').split(/\r?\n/);
    const m = MARKER.exec(first);
    if (!m || !Object.hasOwn(MARKERS, m[1])) continue;
    const [, kind, json] = m;
    const { mine, ok } = MARKERS[kind];
    const own = c.user?.login === me;
    if (mine && !own) continue;
    let data = null;
    let wrong = null;
    // Anybody may have written this: it can be made so that even the check of its shape throws.
    try {
      data = JSON.parse(json);
      if (!data || typeof data !== 'object' || !ok(data)) wrong = 'lacks what it needs';
    } catch {
      wrong = data ? 'lacks what it needs' : 'is not JSON';
    }
    if (wrong) {
      // Nothing is said of somebody else's: whether they count here is not worth asking for a marker nobody can use.
      if (own) bad.push(`comment ${c.id} on #${number}: its fleet:${kind} marker ${wrong}, so it is ignored.`);
      continue;
    }
    if (!own && !counts(c)) continue;
    found.push({ kind, data, id: c.id, at: ms(c.created_at), body: c.body, text: rest.join('\n').trim() });
  }
  return found;
}

const plainComments = (comments) => comments.filter((c) => !MARKER.test(String(c.body || '').split(/\r?\n/)[0]));

function claims(comments, counts) {
  const files = [];
  for (const c of plainComments(comments)) {
    const lines = [...String(c.body).matchAll(/Shared files I will change:\s*(.*)/gi)];
    if (!lines.length || !counts(c)) continue;
    for (const m of lines) {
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

function workingCheck(sha, headRuns, branch) {
  const latest = new Map();
  for (const r of headRuns) {
    // A new story branch starts at this same commit, so only runs for the working branch itself count.
    if (r.head_branch !== branch) continue;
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

const ownBriefs = (comments, number, me) => markers(comments, number, me, () => false, [])
  .filter((m) => m.kind === 'brief' && m.data.issue === number).map((m) => ({ ...m.data, id: m.id }));

// The status issue: the first one titled exactly so whose author counts.
function statusIssue(issues, counts) {
  return issues.filter((i) => !i.pull_request && i.title === STATUS_TITLE).sort((a, b) => a.number - b.number).find(counts) || null;
}

// The open issues whose comments can matter: named are those a pull request or a branch points to.
function wanted(issues, counts, named, cfg) {
  const status = statusIssue(issues, counts);
  const relevant = ['fleet', 'needs-attention', 'overlap', cfg.labels.ready, ...cfg.labels.decision, ...cfg.labels.person];
  return issues.filter((i) => !i.pull_request && i.comments > 0
    && (i.number === status?.number || named.has(i.number) || i.assignees.length || i.labels.some((l) => relevant.includes(l.name.toLowerCase())))).map((i) => i.number);
}

function snapshot(raw, cfg, now) {
  const { me, counts } = raw;
  const bad = [];
  const comments = (n) => raw.comments[n] || [];
  const issuesOnly = raw.issues.filter((i) => !i.pull_request);
  const status = statusIssue(raw.issues, counts);
  const found = new Map(issuesOnly.map((i) => [i.number, markers(comments(i.number), i.number, me, counts, bad)]));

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
    for (const m of markers(comments(p.number), p.number, me, counts, bad)) if (m.kind === 'result') results.push({ ...m.data, id: m.id, on: p.number, at: m.at });
    const reviews = comments(p.number).map((c) => {
      const m = /^Review: (pass|findings) at ([0-9a-fA-F]{7,40})(?=\s|$)/.exec(String(c.body || '').split(/\r?\n/)[0]);
      return m && counts(c) ? { id: c.id, verdict: m[1], commit: m[2].toLowerCase(), at: ms(c.created_at), body: c.body } : null;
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
    const starting = plainComments(list).find((c) => /Starting on branch/i.test(c.body) && counts(c));
    const firstBrief = briefs.filter((b) => b.issue === i.number).sort((a, b) => a.id - b.id)[0];
    const firstPr = prs.filter((p) => p.story === i.number).map((p) => p.createdAt).sort()[0];
    return { number: i.number, title: i.title, body: i.body || '', labels: i.labels.map((l) => l.name),
      assignees: i.assignees.map((a) => a.login), createdAt: ms(i.created_at), updatedAt: ms(i.updated_at), claimed: claims(list, counts),
      claimedAt: (starting && ms(starting.created_at)) || firstBrief?.at || firstPr || null,
      own: list.filter((c) => c.user?.login === me).map((c) => c.body) };
  });

  const card = status ? found.get(status.number).filter((m) => m.kind === 'card') : [];
  const kept = status ? found.get(status.number).filter((m) => m.kind === 'status').pop() : null;
  const s = {
    now, me, cfg, bad, briefs, results, prs, issues,
    working: workingCheck(raw.head, raw.headRuns, cfg.working_branch),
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

// One pass at a time in a checkout. Every pass has a file of its own, <lock>.<process id>, and never touches a living
// pass's. It writes its own before it looks for others, so of two at least one sees the other: both can never go on.
// Both may stand back when they start in the same instant: that is accepted, the next pass does the work.
// Returns null when the lock is taken, else who holds it.
function takeLock(file) {
  const dir = path.dirname(file);
  const prefix = `${path.basename(file)}.`;
  fs.writeFileSync(`${file}.${process.pid}`, '');
  for (const name of fs.readdirSync(dir)) {
    const pid = name.startsWith(prefix) && /^[1-9]\d*$/.test(name.slice(prefix.length)) ? Number(name.slice(prefix.length)) : null;
    if (!pid || pid === process.pid) continue;
    if (alive(pid)) {
      dropLock(file);
      return `process ${pid}`;
    }
    fs.rmSync(path.join(dir, name), { force: true });
  }
  return null;
}

function dropLock(file) {
  fs.rmSync(`${file}.${process.pid}`, { force: true });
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
  const counts = counter(me, gh.permission);
  const issues = gh.openIssues();
  const prs = gh.openPrs();
  const remoteBranches = gh.remoteBranches();
  const pattern = patternRegex(cfg.branch_pattern);
  const named = new Set([...prs.map((p) => storyOf(p.headRefName, p.body, [], cfg.branch_pattern)),
    ...remoteBranches.map((b) => Number(pattern.exec(b)?.[1]))]);
  const comments = {};
  for (const n of [...wanted(issues, counts, named, cfg), ...prs.map((p) => p.number)]) comments[n] = gh.comments(n);
  const head = gh.head(cfg.working_branch);
  const raw = { me, counts, issues, comments, prs, head, merged: gh.mergedPrs(cfg.working_branch), jobRuns: [], headRuns: gh.headRuns(head),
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

module.exports = { read, snapshot, counter, statusIssue, storyBranches, ownBriefs, takeLock, dropLock, readLock, STATUS_TITLE };
