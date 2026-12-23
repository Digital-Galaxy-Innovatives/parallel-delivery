'use strict';
// Does the actions, one line each, and keeps the status comment.
const fs = require('node:fs');
const path = require('node:path');
const { command, run, runLong } = require('./github.cjs');
const { RED } = require('./rules.cjs');
const { STATUS_TITLE, ownBriefs, readLock } = require('./board.cjs');

const DEPLOY_MINUTES = 30;
const iso = (at) => new Date(at).toISOString();
const short = (sha) => sha.slice(0, 7);

// wait-and-merge beside this program, the PowerShell twin on Windows.
function merge(scripts, root, pr) {
  if (process.platform === 'win32') {
    return run('pwsh', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(scripts, 'wait-and-merge.ps1'),
      String(pr), '-NoWait', '-NoCheck'], { cwd: root, timeout: 10 * 60000 });
  }
  return run('bash', [path.join(scripts, 'wait-and-merge.sh'), String(pr), '--no-wait', '--no-check'], { cwd: root, timeout: 10 * 60000 });
}

// deploy_command is the project's own shell line, run by the shell its wait-and-merge twin uses.
async function deploy(cfg, root) {
  const shell = process.platform === 'win32' ? [...command('pwsh'), '-NoProfile', '-NonInteractive', '-Command'] : ['bash', '-c'];
  const r = await runLong([...shell, cfg.deploy_command], { cwd: root, timeoutMs: DEPLOY_MINUTES * 60000 });
  if (r.timedOut) return `deploy_command did not end within ${DEPLOY_MINUTES} minutes`;
  if (r.code !== 0) return `deploy_command failed (${r.error || `exit ${r.code}`})`;
  if (!cfg.health_url) return null;
  try {
    const answer = await fetch(cfg.health_url, { redirect: 'manual', signal: AbortSignal.timeout(20000) });
    return answer.status === 200 ? null : `health_url answered ${answer.status}`;
  } catch {
    return 'health_url did not answer';
  }
}

// An agent's words must not notify anyone. GitHub notifies nobody from code, so a fenced block and a closed code span
// stay as written. From the first thing that could be read two ways, every mention is broken.
const breakMentions = (text) => text.replace(/@(?=\w)/g, '@\u200b');
const SPAN = /(?<![\\`])(`+)(?!`).*?(?<!`)\1(?!`)/g;

// The closing line of a fenced block opened at lines[at], or -1. Both stand at most three spaces in, and no line
// between them stands further out than the opening one.
function fenceEnd(lines, at) {
  const [, indent, mark] = /^( {0,3})(`{3,}(?![^\n]*`)|~{3,})/.exec(lines[at]) || [];
  if (!mark) return -1;
  const close = new RegExp(`^ {0,3}${mark[0]}{${mark.length},}[ \t\r]*$`);
  for (let i = at + 1; i < lines.length; i++) {
    if (lines[i].trim() && !lines[i].startsWith(indent)) return -1;
    if (close.test(lines[i])) return i;
  }
  return -1;
}

function quiet(text) {
  const lines = text.split('\n');
  let sure = true;
  for (let i = 0; i < lines.length; i++) {
    const end = sure ? fenceEnd(lines, i) : -1;
    if (end > 0) { i = end; continue; }
    let out = '';
    let from = 0;
    for (const span of lines[i].matchAll(SPAN)) {
      // A tag before it may swallow its backtick, and a pipe in it may cut it in a table.
      if (!sure || /`|<[A-Za-z!?/]/.test(lines[i].slice(from, span.index)) || span[0].includes('|')) break;
      out += breakMentions(lines[i].slice(from, span.index)) + span[0];
      from = span.index + span[0].length;
    }
    const rest = lines[i].slice(from);
    // A backtick left open may close on a later line.
    if (/`|~~~|<[A-Za-z!?/]/.test(rest)) sure = false;
    lines[i] = out + breakMentions(rest);
  }
  return lines.join('\n');
}

const list = (numbers) => numbers.map((n) => `#${n}`).join(', ');

function waitLines(waits, now) {
  const lines = [];
  for (const [kind, label] of [['build', 'a build'], ['review', 'a review'], ['check', 'a check'], ['merge', 'a merge']]) {
    const [n, minutes] = waits.total?.[kind] || [0, 0];
    const open = Object.entries(waits.since || {}).filter(([k]) => k.startsWith(`${kind}:`)).map(([, at]) => at);
    const parts = [];
    if (n) parts.push(`${Math.round(minutes / n)} minutes on average, over ${n}`);
    if (open.length) parts.push(`${open.length} waiting now, the oldest since ${iso(Math.min(...open))}`);
    if (parts.length) lines.push(`- For ${label}: ${parts.join('; ')}.`);
  }
  return lines;
}

function render(s, p, { state, stories, refused, paragraph, down, deploying }) {
  const st = stories;
  const lines = [`<!-- fleet:status ${JSON.stringify(state).replace(/>/g, '\\u003e')} -->`, `## ${STATUS_TITLE}`, ''];
  lines.push(`Working branch \`${s.cfg.working_branch}\` at ${short(s.working.sha)}: ${s.working.check}.`);
  lines.push(`Last merge: ${state.lastMergeAt ? iso(state.lastMergeAt) : 'none yet'}. Last deploy: ${state.lastDeployAt ? iso(state.lastDeployAt) : 'none yet'}.`);
  if (deploying) lines.push(`Deploying ${short(s.working.sha)}.`);
  else if (state.deployTriedSha === s.working.sha && state.deployedSha !== s.working.sha) {
    lines.push(`**The deploy of ${short(s.working.sha)} failed.** It is not tried again for this commit.`);
  }
  if (state.waits.lock) lines.push(`A stale check lock (#${state.waits.lock.pr}, process ${state.waits.lock.pid}) was removed at ${iso(state.waits.lock.at)}.`);

  lines.push('', '### Stories');
  for (const [label, key] of [['Ready', 'ready'], ['In progress', 'inProgress'], ['In review', 'inReview'], ['Overlapping', 'overlapping'], ['Done', 'done']]) {
    lines.push(`- ${label}: ${st[key].length ? list(st[key]) : 'none'}`);
  }
  const owner = [...st.needsDecision.map((n) => `- #${n}: needs a decision`), ...st.humanOnly.map((n) => `- #${n}: for a person (human-only)`),
    ...p.drafts.map((n) => `- #${n}: reviewed and green, still a draft`),
    ...p.readyToMerge.map((n) => `- #${n}: reviewed and green, ready to merge${p.blocked ? ' once the working branch is green' : ''}`),
    ...s.prs.filter((x) => x.fork).map((x) => `- #${x.number}: a pull request from a fork, neither reviewed nor merged by the pass`)];
  lines.push('', '### Waits for the owner', ...(owner.length ? owner : ['Nothing.']));
  const attention = st.needsAttention.map((n) => {
    const issue = s.issues.find((i) => i.number === n);
    const said = p.actions.find((a) => a.type === 'attention' && a.issue === n)?.reason
      ?? issue?.own.filter((b) => b.startsWith('Needs attention: ')).pop()?.slice('Needs attention: '.length);
    return `- #${n}: ${said || 'labelled needs-attention'}`;
  });
  lines.push('', '### Needs attention', ...(attention.length ? attention : ['Nothing.']));
  const waited = waitLines(state.waits, s.now);
  if (waited.length) lines.push('', '### How long stories waited', ...waited);
  const notes = [...p.notes, ...(down && p.waiting ? ['The coordinator gave no usable answer: new stories wait.'] : []), ...s.bad];
  if (notes.length) lines.push('', '### Notes', ...notes.map((n) => `- ${n}`));
  if (refused.length) lines.push('', '### Refused this pass', ...refused.map((r) => `- ${r}`));
  if (paragraph) lines.push('', '### From the coordinator', quiet(paragraph.replace(/\s+/g, ' ')));
  return lines.join('\n').slice(0, 60000);
}

async function perform(s, p, { gh, root, scripts, dryRun, say, refused: already, paragraph, down }) {
  const refused = [...already, ...p.refused];
  const waits = p.state.waits;
  if (s.status.state.waits?.lock) waits.lock = s.status.state.waits.lock;
  const state = { deployedSha: p.state.deployedSha ?? null, deployTriedSha: p.state.deployTriedSha ?? null,
    lastMergeAt: p.state.lastMergeAt ?? null, lastDeployAt: p.state.lastDeployAt ?? null, waits };
  const stories = Object.fromEntries(Object.entries(p.stories).map(([k, v]) => [k, [...v]]));
  const move = (n, to) => {
    for (const key of ['ready', 'inProgress', 'inReview', 'needsDecision', 'humanOnly', 'needsAttention']) stories[key] = stories[key].filter((x) => x !== n);
    stories[to].push(n);
  };
  let statusIssue = s.status.issue;
  let commentId = s.status.commentId;
  let body = s.status.body;

  function writeStatus(deploying = false) {
    const next = render(s, p, { state, stories, refused, paragraph, down, deploying });
    if (next === body) return false;
    if (commentId) gh.editComment(commentId, next);
    else commentId = gh.comment(statusIssue, next);
    body = next;
    return true;
  }

  // Every step is tried, so that one failure does not leave the rest of a claim behind.
  function unclaim(n) {
    const failed = [];
    for (const step of [() => gh.unassign(n, s.me), () => gh.removeLabel(n, 'fleet'), () => gh.removeLabel(n, 'in-progress')]) {
      try {
        step();
      } catch (e) {
        failed.push(e.message);
      }
    }
    if (failed.length) throw new Error(failed.join('; '));
  }

  const does = {
    'create-status': () => {
      say('create the status issue');
      if (!dryRun) statusIssue = gh.createIssue(STATUS_TITLE, 'What the fleet pass is doing. It keeps one comment here up to date.');
    },
    release: (a) => {
      say(`release #${a.issue}: claimed and never briefed`);
      if (dryRun) return;
      unclaim(a.issue);
    },
    'close-pr': (a) => {
      say(`close #${a.pr}: an older attempt of #${a.issue}`);
      if (dryRun) return;
      gh.comment(a.pr, a.body);
      gh.closePr(a.pr);
    },
    'delete-branch': (a) => {
      say(`delete the branch of an older attempt of #${a.issue}`);
      if (!dryRun) gh.deleteBranch(a.branch);
    },
    red: () => {
      say('working branch red: label the status issue');
      if (!dryRun) gh.addLabels(statusIssue, [RED]);
    },
    unred: () => {
      say('working branch green again: remove the label');
      if (!dryRun) gh.removeLabel(statusIssue, RED);
    },
    'remove-lock': (a) => {
      say(`remove the stale check lock (process ${a.pid} has ended)`);
      if (dryRun) return;
      // Read again: the lock may have been removed and taken by a check that started since the board was read.
      const now = readLock(gh.lockFile());
      if (now?.pid !== a.pid || now.alive) { say('the check lock has changed: left alone'); return; }
      fs.rmSync(gh.lockFile(), { force: true });
      waits.lock = { pr: a.pr, pid: a.pid, at: s.now };
    },
    deploy: async (a) => {
      if (dryRun) { say(`deploy ${short(a.sha)}`); return; }
      const elsewhere = gh.catchUp(s.cfg.working_branch, a.sha);
      if (elsewhere) {
        say(`deploy ${short(a.sha)}: not started`);
        refused.push(`deploy of ${short(a.sha)}: ${elsewhere}.`);
        return;
      }
      // Recorded before the command runs, so a pass that dies here does not deploy the commit twice.
      state.deployTriedSha = a.sha;
      writeStatus(true);
      const why = await deploy(s.cfg, root);
      say(`deploy ${short(a.sha)}: ${why ? 'failed' : 'passed'}`);
      if (why) refused.push(`deploy of ${short(a.sha)}: ${why}.`);
      else Object.assign(state, { deployedSha: a.sha, lastDeployAt: Date.now() });
    },
    merge: (a) => {
      if (dryRun) { say(`merge #${a.pr}`); return; }
      const r = merge(scripts, root, a.pr);
      // 4: merged, and the working branch was not checked here.
      if (r.code === 0 || r.code === 4) {
        state.lastMergeAt = Date.now();
        const story = s.prs.find((x) => x.number === a.pr)?.story;
        if (stories.inReview.includes(story)) {
          stories.inReview = stories.inReview.filter((n) => n !== story);
          stories.done.push(story);
        }
        say(`merge #${a.pr}: merged`);
      } else {
        say(`merge #${a.pr}: refused (exit ${r.code})`);
        refused.push(`merge #${a.pr}: refused. ${(r.stderr.trim().split('\n').pop() || '').slice(0, 300)}`);
      }
    },
    comment: (a) => {
      say(`comment on #${a.issue}: ${a.why}`);
      if (!dryRun) gh.comment(a.issue, a.body);
    },
    label: (a) => {
      say(`${a.on ? 'label' : 'unlabel'} #${a.issue} ${a.name}`);
      if (dryRun) return;
      if (a.on) gh.addLabels(a.issue, [a.name]);
      else gh.removeLabel(a.issue, a.name);
    },
    attention: (a) => {
      say(`#${a.issue} needs attention`);
      move(a.issue, 'needsAttention');
      if (dryRun) return;
      gh.addLabels(a.issue, ['needs-attention']);
      gh.comment(a.issue, `Needs attention: ${quiet(a.reason)}`);
    },
    'cancel-run': (a) => {
      say(`cancel the run of #${a.issue ?? a.pr}: over its time`);
      if (!dryRun) gh.cancelRun(a.id);
    },
    job: (a) => {
      const b = a.brief;
      const line = `start ${b.kind} for #${a.issue}: ${b.tool} ${b.model} on ${a.server} (attempt ${b.attempt})`;
      if (dryRun) { say(line); return; }
      if (a.claim) {
        // Labels first: a pass that dies here must not leave an assigned story that looks like a person's.
        gh.addLabels(a.issue, ['fleet', 'in-progress']);
        gh.assign(a.issue, s.me);
        const now = gh.issue(a.issue).assignees.map((x) => x.login);
        if (now.length !== 1 || now[0] !== s.me) {
          say(`#${a.issue}: someone else claimed it, nothing started`);
          unclaim(a.issue);
          return;
        }
        move(a.issue, 'inProgress');
      }
      const id = gh.comment(a.issue, `<!-- fleet:brief ${JSON.stringify(b).replace(/>/g, '\\u003e')} -->\n${quiet(a.text)}`);
      // A brief of this issue that was not there when the board was read, and is older than this one, is another pass
      // at work, on another machine: it goes first.
      const known = new Set(s.briefs.map((x) => x.id));
      if (ownBriefs(gh.comments(a.issue), a.issue, s.me).some((x) => x.id < id && !known.has(x.id))) {
        gh.editComment(id, 'Not used: another pass briefed this job first.');
        say(`#${a.issue}: another pass briefed this job first, nothing started`);
        return;
      }
      gh.startWorkflow('fleet-build.yml', { issue: b.issue, attempt: b.attempt, kind: b.kind, tool: b.tool, model: b.model, effort: b.effort,
        runner: JSON.stringify(b.runner), brief: id, branch: b.branch, from: b.from });
      say(line);
    },
    review: (a) => {
      const line = `review #${a.pr}: ${a.tool} ${a.model} on ${a.server} (round ${a.round})`;
      if (dryRun) { say(line); return; }
      // Counted before the start, so a workflow that will not start is not tried for ever.
      waits.reviews[a.pr] = { head: a.head, at: Date.now(), tries: a.tries, tool: a.tool, server: a.server, account: a.account };
      gh.startWorkflow('fleet-review.yml', { pr: a.pr, issue: a.issue ?? '', tool: a.tool, model: a.model, effort: a.effort,
        runner: JSON.stringify(a.runner), head: a.head, round: a.round });
      say(line);
    },
  };

  const actions = s.status.issue === null ? [{ type: 'create-status' }, ...p.actions] : p.actions;
  for (const action of actions) {
    try {
      await does[action.type](action);
    } catch (e) {
      const what = `${action.type}${action.pr || action.issue ? ` #${action.pr ?? action.issue}` : ''}`;
      say(`${what}: failed`);
      refused.push(`${what}: ${e.message}`);
    }
  }
  if (!dryRun && statusIssue) {
    try {
      if (writeStatus()) say('status comment updated');
    } catch (e) {
      say('status comment: failed');
    }
  }
  return { state, stories };
}

module.exports = { perform, render, quiet };
