'use strict';
// What a pass does next. Pure: a snapshot (board.cjs) and the coordinator's checked answer in, actions out.
const { overlaps } = require('./overlap.cjs');

const MIN = 60000;
const DAY = 24 * 60 * MIN;
const GRACE = 10 * MIN;
const NEW_BUILDS = 3;
const RED = 'working-branch-red';

// Label names are compared without regard to case, as GitHub does; the names given here are in lower case.
const has = (issue, ...names) => !!issue && issue.labels.some((l) => names.includes(l.toLowerCase()));
const owners = (cfg) => [...cfg.labels.decision, ...cfg.labels.person];
const stopped = (cfg, issue) => has(issue, ...owners(cfg), 'needs-attention');
const short = (sha) => String(sha).slice(0, 7);
const code = (text) => `\`${String(text).replace(/[`\r\n]+/g, ' ')}\``;
const series = (branch) => branch.replace(/-a\d+$/, '');
const overKey = (tool, account) => `${tool} ${account}`;

function currentCards(s) {
  const latest = new Map();
  for (const c of s.cards) if (!latest.has(c.server) || c.at > latest.get(c.server).at) latest.set(c.server, c);
  return [...latest.values()].filter((c) => s.now - c.at <= s.cfg.cardDays * DAY).sort((a, b) => a.server.localeCompare(b.server));
}

// Every tool and model in agents: that a current card offers, in the order of agents:.
function offered(s) {
  const list = [];
  for (const a of s.cfg.agents) {
    for (const card of currentCards(s)) {
      for (const t of card.tools.filter((x) => x.tool === a.tool)) {
        for (const model of t.models.filter((m) => !a.model || m === a.model)) {
          list.push({ tool: a.tool, model, server: card.server, account: t.account, jobs: card.jobs });
        }
      }
    }
  }
  return list;
}

// The runners carry these labels and no default ones.
const runnerOf = (server, tool) => ['fleet', `server-${server}`, `agent-${tool}`];
const serverOf = (runner) => runner.find((l) => l.startsWith('server-'))?.slice('server-'.length);

// By id: GitHub lists runs newest first, and results come from the issue and from the pull request.
const newest = (list) => list.reduce((a, r) => (a && a.id > r.id ? a : r), undefined);

function jobState(s, b) {
  const result = newest(s.results.filter((r) => r.brief === b.id));
  if (result) return result.outcome;
  const run = newest(s.runs.filter((r) => r.workflow === 'fleet-build' && r.brief === b.id));
  if (!run) return s.now - b.at < GRACE ? 'running' : 'lost';
  if (run.status !== 'completed') return s.now - b.at > s.cfg.jobTimeout * MIN ? 'timedout' : 'running';
  return run.conclusion === 'success' ? 'done' : 'lost';
}

const reviewRun = (s, number, head) => newest(s.runs.filter((r) => r.workflow === 'fleet-review' && r.pr === number && r.head === head));
// A review has the time a build has: after that it holds no slot and was a try like any other.
const overTime = (s, since) => s.now - since > s.cfg.jobTimeout * MIN;
function reviewRunning(s, number, record) {
  const run = reviewRun(s, number, record.head);
  return run ? run.status !== 'completed' && !overTime(s, record.at) : s.now - record.at < GRACE;
}
// A result that names a brief is a build's, wherever it was posted.
const resultOfReview = (s, number, record) => newest(s.results.filter((r) => r.on === number && !r.brief && r.at >= record.at));

const headReview = (pr) => pr.reviews.filter((r) => pr.head.toLowerCase().startsWith(r.commit.toLowerCase())).sort((a, b) => a.id - b.id).pop();
const verdict = (pr) => headReview(pr)?.verdict ?? null;
const checksGreen = (pr) => pr.checks.length > 0 && pr.checks.every((c) => c.state === 'pass');
const checksDone = (pr) => pr.checks.length > 0 && pr.checks.every((c) => c.state !== 'pending');

// What the pass knows of one story's own jobs; null for a story it never briefed.
function fleetStory(s, issue) {
  const briefs = s.briefs.filter((b) => b.issue === issue.number).sort((a, b) => a.id - b.id);
  if (!briefs.length) return null;
  const current = Math.max(...briefs.map((b) => b.attempt));
  const branch = briefs.filter((b) => b.attempt === current).pop().branch;
  const latest = briefs[briefs.length - 1];
  const counted = briefs.filter((b) => jobState(s, b) !== 'over');
  let updates = 0;
  for (let i = counted.length - 1; i >= 0 && counted[i].kind === 'update'; i--) updates++;
  return {
    issue, briefs, current, branch, latest, updates,
    state: jobState(s, latest),
    // A story someone else is assigned to, or without the fleet label, is a person's.
    driven: has(issue, 'fleet') && issue.assignees.length > 0 && issue.assignees.every((a) => a === s.me),
    pr: s.prs.find((p) => !p.fork && p.branch === branch) || null,
    merged: s.merged.some((m) => m.branch === branch),
    used: counted.filter((b) => b.counts).length,
    rounds: counted.filter((b) => b.kind === 'fix' && !b.counts).length,
  };
}

// The newest attempt branch that exists on the remote: what the next attempt is cut from.
function pushedBranch(s, story) {
  return story.briefs.filter((b) => s.remoteBranches.includes(b.branch)).sort((a, b) => a.attempt - b.attempt).pop() || null;
}

function storyBranch(cfg, issue) {
  const slug = String(issue.title).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+/, '').slice(0, 40).replace(/-+$/, '') || 'story';
  let pattern = cfg.branch_pattern || 'feature/<initials>-<issue>-<slug>';
  if (!pattern.includes('<issue>')) pattern += '-<issue>';
  return pattern.replace(/<type>/g, 'feature').replace(/<initials>/g, 'fleet').replace(/<issue>/g, String(issue.number))
    .replace(/<slug>/g, slug).replace(/<[^>]*>/g, 'story').replace(/[^A-Za-z0-9._/-]+/g, '-');
}

function classify(s, overlapping) {
  const st = { ready: [], inProgress: [], inReview: [], needsDecision: [], humanOnly: [], needsAttention: [], done: [], overlapping };
  const merged = new Set(s.merged.map((m) => m.story).filter((n) => n !== null));
  const open = new Set(s.prs.map((p) => p.story));
  for (const i of s.issues) {
    if (i.number === s.status.issue) continue;
    if (has(i, 'needs-attention')) st.needsAttention.push(i.number);
    else if (has(i, ...s.cfg.labels.decision)) st.needsDecision.push(i.number);
    else if (has(i, ...s.cfg.labels.person)) st.humanOnly.push(i.number);
    else if (open.has(i.number)) st.inReview.push(i.number);
    else if (merged.has(i.number)) continue;
    else if (i.assignees.length || has(i, 'fleet')) st.inProgress.push(i.number);
    else if (has(i, s.cfg.labels.ready)) st.ready.push(i.number);
  }
  st.done = [...merged].sort((a, b) => a - b);
  return st;
}

// How long stories waited, kept in the status comment: "since" for what waits now, "total" for [count, minutes].
function waits(s) {
  const old = s.status.state.waits || {};
  const since = {};
  const total = JSON.parse(JSON.stringify(old.total || {}));
  const add = (kind, ms) => {
    const [n, minutes] = total[kind] || [0, 0];
    total[kind] = [n + 1, minutes + Math.max(0, Math.round(ms / MIN))];
  };
  const waiting = new Map();
  const taken = new Set([...s.prs, ...s.merged].map((p) => p.story));
  const merged = new Map(s.merged.map((m) => [`merge:${m.number}`, m.mergedAt]));
  for (const i of s.issues) {
    if (has(i, s.cfg.labels.ready) && !i.assignees.length && !stopped(s.cfg, i) && !taken.has(i.number)) waiting.set(`build:${i.number}`, true);
  }
  for (const p of s.prs.filter((x) => x.base === s.cfg.working_branch && !x.fork)) {
    if (!verdict(p)) waiting.set(`review:${p.number}:${short(p.head)}`, true);
    if (!checksDone(p)) waiting.set(`check:${p.number}:${short(p.head)}`, true);
    if (verdict(p) === 'pass' && checksGreen(p)) waiting.set(`merge:${p.number}`, true);
  }
  for (const [key, at] of Object.entries(old.since || {})) {
    const [kind, id, head] = key.split(':');
    if (waiting.has(key)) { since[key] = at; continue; }
    if (kind === 'build') {
      const briefed = s.briefs.filter((b) => b.issue === Number(id) && b.at >= at)[0];
      if (briefed) add(kind, briefed.at - at);
      else if (s.issues.some((i) => i.number === Number(id) && i.assignees.length)) add(kind, s.now - at);
    } else if (kind === 'merge') {
      if (merged.has(key)) add(kind, merged.get(key) - at);
    } else {
      const p = s.prs.find((x) => x.number === Number(id) && short(x.head) === head);
      if (p && kind === 'review') add(kind, (headReview(p)?.at ?? s.now) - at);
      if (p && kind === 'check') add(kind, s.now - at);
    }
  }
  for (const key of waiting.keys()) since[key] ??= s.now;
  return { since, total };
}

// Tools that have no allowance left, "tool account" -> when it comes back.
function overAccounts(s) {
  const over = { ...(s.status.state.waits?.over || {}) };
  const note = (toolName, account, r) => {
    if (!toolName || !account) return;
    const until = r.resetAt ?? r.at + 60 * MIN;
    over[overKey(toolName, account)] = Math.max(until, over[overKey(toolName, account)] || 0);
  };
  for (const r of s.results.filter((x) => x.outcome === 'over')) {
    const b = s.briefs.find((x) => x.id === r.brief);
    if (b) note(b.tool, r.account || b.account, r);
  }
  for (const [number, record] of Object.entries(s.status.state.waits?.reviews || {})) {
    const r = resultOfReview(s, Number(number), record);
    if (r?.outcome === 'over') note(record.tool, r.account || record.account, r);
  }
  return Object.fromEntries(Object.entries(over).filter(([, until]) => until > s.now));
}

// How far back the job runs are read: to the oldest brief or review whose run can still change what is done. An old
// brief matters while it is the latest of a story the pass still drives and has no result.
function runsSince(s) {
  const times = [s.now];
  const answered = new Set(s.results.map((r) => r.brief));
  for (const b of s.briefs.filter((x) => !answered.has(x.id))) {
    const latest = !s.briefs.some((x) => x.issue === b.issue && x.id > b.id);
    const driven = !stopped(s.cfg, s.issues.find((i) => i.number === b.issue)) && !s.merged.some((m) => m.branch === b.branch);
    if (!overTime(s, b.at) || (latest && driven)) times.push(b.at);
  }
  for (const p of s.prs) {
    const record = s.status.state.waits?.reviews?.[p.number];
    if (record && (!overTime(s, record.at) || (record.head === p.head && !verdict(p)))) times.push(record.at);
  }
  // An hour's margin: a review record carries this machine's clock, a run GitHub's.
  return Math.min(...times) - 60 * MIN;
}

function plan(s, answer) {
  const actions = [];
  const refused = [];
  const notes = [];
  const asked = { start: [], fixes: [], retries: [], reviews: [] };
  let waiting = false;
  const reply = (list, key, n) => answer?.[list]?.find((e) => e[key] === n) || null;
  const issueOf = (n) => s.issues.find((i) => i.number === n);

  const all = offered(s);
  const over = overAccounts(s);
  const isOver = (o) => over[overKey(o.tool, o.account)] !== undefined;
  const allOver = all.length > 0 && all.every(isOver);
  const earliestReset = allOver ? Math.min(...all.map((o) => over[overKey(o.tool, o.account)])) : null;

  const stories = s.issues.map((i) => fleetStory(s, i)).filter(Boolean);
  const storyOf = (n) => stories.find((x) => x.issue.number === n);

  const load = {};
  const busy = (server) => { load[server] = (load[server] || 0) + 1; };
  for (const b of s.briefs) if (jobState(s, b) === 'running') busy(serverOf(b.runner));
  const reviews = s.status.state.waits?.reviews || {};
  for (const [number, record] of Object.entries(reviews)) if (reviewRunning(s, Number(number), record)) busy(record.server);

  const usable = (o) => !isOver(o) && (load[o.server] || 0) < o.jobs;
  // The best free place: the wanted tool on another server than avoid, then the wanted tool, then the rest in order.
  function pick({ only = () => true, prefer = null, avoid = null } = {}) {
    const rank = (o) => (prefer && !(o.tool === prefer.tool && o.model === prefer.model) ? 2 : 0) + (o.server === avoid ? 1 : 0);
    return all.filter((o) => usable(o) && only(o)).sort((a, b) => rank(a) - rank(b))[0] || null;
  }
  const exactly = (e) => (o) => o.tool === e.tool && o.model === e.model;

  // Cleanup: stale attempts and claims that never got a brief.
  const closing = new Set();
  for (const story of stories) {
    if (!story.driven || has(story.issue, ...owners(s.cfg))) continue;
    const old = [...new Set(story.briefs.filter((b) => b.attempt < story.current).map((b) => b.branch))];
    const newest = pushedBranch(s, story)?.attempt ?? 0;
    for (const p of s.prs.filter((x) => !x.fork && old.includes(x.branch))) {
      closing.add(p.number);
      actions.push({ type: 'close-pr', pr: p.number, issue: story.issue.number,
        body: `Closed by the fleet pass: attempt ${story.current} of #${story.issue.number} replaces this one.` });
    }
    for (const b of story.briefs.filter((x) => x.attempt < newest && s.remoteBranches.includes(x.branch))) {
      if (!actions.some((a) => a.type === 'delete-branch' && a.branch === b.branch)) {
        actions.push({ type: 'delete-branch', issue: story.issue.number, branch: b.branch });
      }
    }
  }
  for (const i of s.issues) {
    if (has(i, 'fleet') && !stopped(s.cfg, i) && !storyOf(i.number) && i.assignees.length === 1 && i.assignees[0] === s.me && s.now - i.updatedAt > GRACE) {
      actions.push({ type: 'release', issue: i.number });
    }
  }

  // The working branch, then deploy and merge.
  let labelled = s.status.labels.some((l) => l.toLowerCase() === RED);
  if (s.working.check === 'red' && !labelled) { actions.push({ type: 'red', failed: s.working.failed }); labelled = true; }
  if (s.working.check === 'green' && labelled) { actions.push({ type: 'unred' }); labelled = false; }
  const blocked = labelled || s.working.check !== 'green';
  if (s.lock?.pid && !s.lock.alive) actions.push({ type: 'remove-lock', pid: s.lock.pid, pr: s.lock.pr });
  const state = s.status.state;
  if (!blocked && s.cfg.deploy_command && state.deployedSha !== s.working.sha && state.deployTriedSha !== s.working.sha) {
    actions.push({ type: 'deploy', sha: s.working.sha });
  }
  const reviewedGreen = s.prs.filter((p) => p.base === s.cfg.working_branch && !p.fork && !p.draft && !closing.has(p.number)
    && p.mergeable === 'MERGEABLE' && checksGreen(p) && verdict(p) === 'pass'
    && !stopped(s.cfg, issueOf(p.story)) && storyOf(p.story)?.state !== 'running')
    .sort((a, b) => a.createdAt - b.createdAt);
  // Only "coordinator" lets an agent merge; otherwise people do, and are told what is ready.
  const mayMerge = s.cfg.merge_working_branch_by === 'coordinator';
  const readyToMerge = mayMerge ? [] : reviewedGreen.map((p) => p.number);
  const merging = (mayMerge && !blocked && s.cfg.working_branch !== s.cfg.release_branch && reviewedGreen[0]) || null;
  if (merging) actions.push({ type: 'merge', pr: merging.number });

  // The overlap watch.
  const found = overlaps(s.changes.filter((c) => issueOf(c.story)).map((c) => {
    const i = issueOf(c.story);
    return { ...c, claimed: i.claimed, claimedAt: i.claimedAt };
  }), s.cfg.overlapIgnore);
  const overlapping = new Set(found.flatMap((o) => [o.first, o.later]));
  const later = new Set(found.map((o) => o.later));
  for (const o of found) {
    const files = o.files.map(code).join(', ');
    for (const [n, other, end] of [
      [o.first, o.later, `#${o.later} was claimed later and is labelled \`overlap\` until this is gone.`],
      [o.later, o.first, 'This story was claimed later: it is labelled `overlap` until this is gone.']]) {
      const body = `Overlap with #${other}: both change ${files}. ${end}`;
      if (!issueOf(n).own.includes(body)) actions.push({ type: 'comment', issue: n, body, why: 'overlap' });
    }
  }
  for (const i of s.issues) {
    if (later.has(i.number) !== has(i, 'overlap')) actions.push({ type: 'label', issue: i.number, name: 'overlap', on: later.has(i.number) });
  }
  // A person's conflicting branch: said once per head commit.
  for (const p of s.prs) {
    const story = p.story === null ? null : storyOf(p.story);
    if (p.mergeable !== 'CONFLICTING' || p.base !== s.cfg.working_branch || closing.has(p.number) || (story?.driven && story.branch === p.branch)) continue;
    const body = `This branch conflicts with ${code(s.cfg.working_branch)} at ${short(p.head)}: merge ${code(s.cfg.working_branch)} into it and resolve the conflict.`;
    if (!p.own.includes(body)) actions.push({ type: 'comment', issue: p.number, body, why: 'conflict' });
  }

  for (const p of s.prs.filter((x) => x.checks.some((c) => c.state === 'cancel') && !x.checks.some((c) => c.state === 'fail'))) {
    notes.push(`A check of #${p.number} was cancelled: it is neither merged nor fixed until the check runs again.`);
  }

  // Fixes and retries.
  const started = new Set();
  const attention = (issue, reason) => actions.push({ type: 'attention', issue, reason });
  function job(story, brief, text, place) {
    busy(place.server);
    started.add(story);
    actions.push({ type: 'job', claim: false, issue: story, server: place.server, text,
      brief: { ...brief, tool: place.tool, model: place.model, runner: runnerOf(place.server, place.tool), account: place.account } });
  }
  function nextAttempt(story, { counts, text, effort }, place) {
    const attempt = story.current + 1;
    job(story.issue.number, { issue: story.issue.number, attempt, kind: 'build', branch: `${series(story.branch)}-a${attempt}`,
      from: pushedBranch(s, story)?.branch ?? s.cfg.working_branch, tool: null, model: null, effort, runner: null, counts }, text, place);
  }
  const sameAttempt = (story, kind, counts, effort) => ({ issue: story.issue.number, attempt: story.current, kind, branch: story.branch,
    from: story.branch, tool: null, model: null, effort, runner: null, counts });
  const noPlace = (n) => notes.push(`#${n} waits: no current server has room and allowance for it.`);

  for (const story of stories) {
    const n = story.issue.number;
    if (!story.driven || stopped(s.cfg, story.issue) || story.merged || story.state === 'running') continue;
    const last = story.latest;
    const previous = { tool: last.tool, model: last.model };
    const pr = story.pr && story.pr.base === s.cfg.working_branch ? story.pr : null;
    // Nothing is left to do for a pull request that is reviewed, green and mergeable, whatever became of its job.
    if (pr && verdict(pr) === 'pass' && checksGreen(pr) && pr.mergeable === 'MERGEABLE') continue;

    if (story.state === 'over') {
      if (allOver) continue;
      const place = pick({ prefer: previous, avoid: serverOf(last.runner) });
      if (!place) noPlace(n);
      else if (last.kind === 'build') nextAttempt(story, last, place);
      else job(n, sameAttempt(story, last.kind, last.counts, last.effort), last.text, place);
      continue;
    }
    if (['failed', 'lost', 'timedout'].includes(story.state)) {
      if (story.state === 'timedout') {
        const run = newest(s.runs.filter((r) => r.workflow === 'fleet-build' && r.brief === last.id));
        actions.push({ type: 'cancel-run', id: run.id, issue: n });
      }
      if (story.used >= s.cfg.maxAttempts) { attention(n, `The job failed, timed out or was lost after ${story.used} attempt(s).`); continue; }
      if (allOver) continue;
      asked.retries.push({ issue: n, attempt: story.current, outcome: story.state, brief: story.briefs[0].text });
      const entry = reply('retries', 'issue', n);
      if (!entry) { waiting = true; continue; }
      if (!entry.again) { attention(n, `The coordinator would not try again. ${code(entry.note || '')}`); continue; }
      const place = pick({ prefer: previous, avoid: serverOf(last.runner) });
      const text = `${story.briefs[0].text}\n\nThe last attempt did not finish. ${entry.note || ''}`.trim();
      if (!place) noPlace(n);
      else nextAttempt(story, { counts: true, effort: last.effort, text }, place);
      continue;
    }
    if (!pr) continue;

    let why = null;
    if (pr.mergeable === 'CONFLICTING') why = 'conflict';
    else if (pr.checks.some((c) => c.state === 'fail')) why = 'check';
    else if (verdict(pr) === 'findings') why = 'findings';
    if (!why) continue;
    if (why === 'conflict' && story.updates >= s.cfg.maxAttempts) { attention(n, `The conflict on #${pr.number} is still there after ${story.updates} update(s).`); continue; }
    if (why === 'check' && story.used >= s.cfg.maxAttempts) { attention(n, `The checks of #${pr.number} still fail after ${story.used} attempt(s).`); continue; }
    if (why === 'findings' && story.rounds >= s.cfg.maxRounds) { attention(n, `Review findings remain on #${pr.number} after ${story.rounds} round(s).`); continue; }
    if (allOver) continue;

    const failing = pr.checks.filter((c) => c.state === 'fail').map((c) => `${code(c.name)} ${c.url}`.trim()).join(', ');
    asked.fixes.push({ issue: n, pr: pr.number, why, brief: story.briefs[0].text,
      details: why === 'check' ? failing : why === 'findings' ? headReview(pr).body : '' });
    const entry = reply('fixes', 'issue', n);
    // Findings need judgement; a failing check or a conflict has a brief the script can write.
    if (!entry && why === 'findings') { waiting = true; continue; }
    const place = entry ? pick({ only: exactly(entry) }) : pick({ prefer: previous });
    if (!place) { noPlace(n); continue; }
    let text = entry?.brief;
    if (!text && why === 'conflict') {
      text = `Branch ${code(story.branch)} conflicts with ${code(s.cfg.working_branch)}. Merge origin/${s.cfg.working_branch} into it, resolve the conflict, run the check command and push. Do not merge the pull request.`;
    }
    if (!text) text = `A check of #${pr.number} fails. Fix it on branch ${code(story.branch)}, run the check command and push. Do not merge the pull request.`;
    if (why === 'check') text += `\n\nFailing check: ${failing}`;
    job(n, sameAttempt(story, why === 'conflict' ? 'update' : 'fix', why === 'check', entry?.effort ?? last.effort), text, place);
  }

  // Reviews. One over its time is cancelled; the loop below already treats it as ended.
  for (const run of s.runs.filter((r) => r.workflow === 'fleet-review' && r.status !== 'completed')) {
    const record = reviews[run.pr]?.head === run.head ? reviews[run.pr] : null;
    if (overTime(s, record?.at ?? run.createdAt)) actions.push({ type: 'cancel-run', id: run.id, pr: run.pr });
  }
  const records = {};
  for (const p of s.prs) if (reviews[p.number]) records[p.number] = reviews[p.number];
  const tools = [...new Set(all.map((o) => o.tool))];
  for (const p of [...s.prs].sort((a, b) => a.createdAt - b.createdAt)) {
    if (p.base !== s.cfg.working_branch || p.fork || closing.has(p.number) || verdict(p)) continue;
    const issue = p.story === null ? undefined : issueOf(p.story);
    const story = p.story === null ? undefined : storyOf(p.story);
    const built = story && series(story.branch) === series(p.branch) ? story : null;
    if (stopped(s.cfg, issue) || started.has(p.story) || (built?.driven && built.state === 'running')) continue;
    const record = reviews[p.number]?.head === p.head ? reviews[p.number] : null;
    const run = reviewRun(s, p.number, p.head);
    if (record ? reviewRunning(s, p.number, record) : run && run.status !== 'completed' && !overTime(s, run.createdAt)) continue;
    const tries = record ? record.tries - (resultOfReview(s, p.number, record)?.outcome === 'over' ? 1 : 0) : 0;
    if (tries >= s.cfg.maxAttempts) {
      if (built?.driven) attention(p.story, `The review of #${p.number} did not finish after ${tries} try(s).`);
      else notes.push(`The review of #${p.number} did not finish after ${tries} try(s).`);
      continue;
    }
    if (allOver) continue;

    // Never the tool that built the change while another one is on a current card.
    const builders = built ? built.briefs.map((b) => b.tool) : [];
    let banned = new Set(builders);
    if (!tools.some((t) => !banned.has(t))) banned = new Set(builders.slice(-1));
    if (!tools.some((t) => !banned.has(t))) banned = new Set();
    const round = built ? built.rounds + 1 : p.reviews.length + 1;
    asked.reviews.push({ pr: p.number, issue: p.story, builtBy: [...new Set(builders)] });
    let entry = reply('reviews', 'pr', p.number);
    if (entry && banned.has(entry.tool)) {
      refused.push(`review of #${p.number} by ${entry.tool}: it built the change.`);
      entry = null;
    }
    const allowed = (o) => !banned.has(o.tool);
    const place = (entry && pick({ only: exactly(entry) })) || pick({ only: allowed });
    if (!place) { notes.push(`The review of #${p.number} waits: no current server has room and allowance for it.`); continue; }
    busy(place.server);
    actions.push({ type: 'review', pr: p.number, issue: issue ? p.story : null, server: place.server, tool: place.tool, model: place.model,
      effort: entry?.effort ?? 'medium', runner: runnerOf(place.server, place.tool), head: p.head, round, tries: tries + 1, account: place.account });
  }

  // New builds.
  const hasRoom = all.some(usable);
  const ready = s.issues.filter((i) => {
    if (!has(i, s.cfg.labels.ready) || i.assignees.length || stopped(s.cfg, i) || i.number === s.status.issue) return false;
    if (s.prs.some((p) => p.story === i.number) || s.merged.some((m) => m.story === i.number)) return false;
    return !s.briefs.some((b) => b.issue === i.number && jobState(s, b) === 'running');
  }).sort((a, b) => a.number - b.number);
  if (!allOver && hasRoom) {
    for (const i of ready) asked.start.push({ issue: i.number, title: i.title, body: i.body });
    if (ready.length && !answer) waiting = true;
    let count = 0;
    for (const entry of answer?.start || []) {
      if (count >= NEW_BUILDS) break;
      const i = ready.find((x) => x.number === entry.issue);
      if (!i) continue;
      const place = pick({ only: exactly(entry) });
      if (!place) { noPlace(i.number); continue; }
      count++;
      const story = storyOf(i.number);
      const attempt = story ? story.current + 1 : 1;
      const base = story ? series(story.branch) : storyBranch(s.cfg, i);
      job(i.number, { issue: i.number, attempt, kind: 'build', branch: `${base}-a${attempt}`,
        from: (story && pushedBranch(s, story)?.branch) ?? s.cfg.working_branch, tool: null, model: null, effort: entry.effort,
        runner: null, counts: true }, entry.brief, place);
      actions[actions.length - 1].claim = true;
    }
  }

  if (allOver) notes.push(`Every account is over: nothing new starts. The earliest reset is ${new Date(earliestReset).toISOString()}.`);
  else if (ready.length && !hasRoom) notes.push('New stories wait: no current server has room for them.');

  return { actions, asked, refused, notes, waiting, earliestReset, readyToMerge, blocked, stories: classify(s, [...overlapping].sort((a, b) => a - b)),
    state: { ...state, waits: { ...waits(s), over, reviews: records } } };
}

module.exports = { plan, offered, currentCards, jobState, verdict, storyBranch, runsSince, RED };
