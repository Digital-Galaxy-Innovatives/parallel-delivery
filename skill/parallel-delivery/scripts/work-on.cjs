'use strict';
// Takes a story issue, claims it, creates or reopens its worktree, and optionally attaches tmux.

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { slotFor } = require('./fleet-slot.cjs');
const { linesOf, misspelt } = require('./fleet/settings.cjs');

const DEFAULT_WORKING_BRANCH = 'dev';
const DEFAULT_RELEASE_BRANCH = 'main';
const DEFAULT_BRANCH_PATTERN = 'feature/<initials>-<issue>-<slug>';
const DEFAULT_NEEDS_DECISION = 'needs-decision';
const SETUP_MARKER_FILE = 'fleet-setup-incomplete';
const FETCH_REFSPEC = '+refs/heads/*:refs/remotes/origin/*';
// Every setting parseDeliveryYml reads; labels/x is the name x under labels:.
const SETTINGS = ['working_branch', 'release_branch', 'branch_pattern', 'setup_command', 'work_modes', 'labels', 'labels/needs_decision'];

function usage() {
  return [
    'Usage: node work-on.cjs <issue> [--attach] [--branch <name>] [--initials <xx>]',
    '',
    '  --attach               open or return to the tmux session <repo>-<issue> in the worktree',
    '  --branch <name>        pick a branch when several pushed branches match the issue',
    '  --initials <xx>        override initials used for a new branch name',
    '',
    'The last line on stdout is the worktree path alone. All other messages go to stderr.',
    'Exit codes: 0 ready, 1 refused or setup failed, 3 tmux is missing or older than 3.2 (worktree is ready).',
  ].join('\n') + '\n';
}

function stripInlineComment(raw) {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
    } else if (ch === '"' && !inSingle && raw[i - 1] !== '\\') {
      inDouble = !inDouble;
    } else if (ch === '#' && !inSingle && !inDouble && (i === 0 || /\s/.test(raw[i - 1]))) {
      return raw.slice(0, i).trim();
    }
  }
  return raw.trim();
}

function unquote(value) {
  if (value.length >= 2) {
    const first = value[0];
    const last = value[value.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      const inner = value.slice(1, -1);
      return first === '"' ? inner.replace(/\\"/g, '"').replace(/\\\\/g, '\\') : inner;
    }
  }
  return value;
}

function parseListValue(value) {
  const trimmed = value.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    return trimmed
      .slice(1, -1)
      .split(',')
      .map((s) => unquote(s.trim()))
      .filter(Boolean);
  }
  return trimmed
    .split(/[,\s]+/)
    .map((s) => unquote(s.trim()))
    .filter(Boolean);
}

function parseDeliveryYml(text) {
  const lines = linesOf(text);
  const map = new Map();
  let currentKey = null;
  let currentList = null;
  let inLabels = false;
  let needsDecisionLabel = DEFAULT_NEEDS_DECISION;

  for (const rawLine of lines) {
    if (/^\s*$/.test(rawLine) || /^\s*#/.test(rawLine)) continue;

    if (inLabels) {
      const sub = /^[\t ]+([A-Za-z0-9_-]+):\s*(.*)$/.exec(rawLine);
      if (sub) {
        if (sub[1] === 'needs_decision') {
          const val = unquote(stripInlineComment(sub[2]));
          if (val) needsDecisionLabel = val;
        }
        continue;
      }
      if (!/^[\t ]/.test(rawLine)) inLabels = false;
    }

    if (currentKey === 'work_modes' && currentList) {
      const item = /^[\t ]*-\s+(.*)$/.exec(rawLine);
      if (item) {
        const val = unquote(stripInlineComment(item[1]));
        if (val) currentList.push(val);
        continue;
      }
      if (!/^[\t ]/.test(rawLine)) {
        currentKey = null;
        currentList = null;
      }
    }

    const match = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(rawLine);
    if (!match) continue;
    const key = match[1];
    const value = stripInlineComment(match[2]);

    if (key === 'labels') {
      inLabels = true;
      currentKey = null;
      currentList = null;
      continue;
    }

    if (key === 'work_modes') {
      if (value) {
        map.set(key, parseListValue(value));
        currentKey = null;
        currentList = null;
      } else {
        const list = [];
        map.set(key, list);
        currentKey = 'work_modes';
        currentList = list;
      }
      continue;
    }

    currentKey = null;
    currentList = null;
    map.set(key, unquote(value));
  }

  const rawModes = map.get('work_modes');
  const workModes = Array.isArray(rawModes) && rawModes.length > 0 ? rawModes : null;

  return {
    workingBranch: map.get('working_branch') || DEFAULT_WORKING_BRANCH,
    releaseBranch: map.get('release_branch') || DEFAULT_RELEASE_BRANCH,
    branchPattern: map.get('branch_pattern') || DEFAULT_BRANCH_PATTERN,
    setupCommand: map.get('setup_command') || '',
    workModes,
    needsDecisionLabel,
  };
}

function slugify(title) {
  const slug = String(title || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/g, '');
  return slug || 'story';
}

function escapeRegex(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function branchMatcher(pattern, issue) {
  if (!String(pattern || '').includes('<issue>')) {
    throw new Error(`branch_pattern (${pattern}) must contain <issue>.`);
  }
  const tokens = /<(type|initials|issue|slug)>/g;
  const parts = [];
  let lastIndex = 0;
  let hasSlug = false;
  let m;
  while ((m = tokens.exec(pattern)) !== null) {
    if (m.index > lastIndex) {
      parts.push({ type: 'lit', value: pattern.slice(lastIndex, m.index) });
    }
    const token = m[1];
    if (token === 'slug') hasSlug = true;
    parts.push({ type: 'tok', value: token });
    lastIndex = tokens.lastIndex;
  }
  if (lastIndex < pattern.length) {
    parts.push({ type: 'lit', value: pattern.slice(lastIndex) });
  }

  let regexText = '^';
  const endsWithSepSlug = parts.length >= 2
    && parts[parts.length - 1].type === 'tok'
    && parts[parts.length - 1].value === 'slug'
    && parts[parts.length - 2].type === 'lit'
    && /[-_./]$/.test(parts[parts.length - 2].value);

  for (let i = 0; i < parts.length; i += 1) {
    if (endsWithSepSlug && i === parts.length - 2) {
      const lit = parts[i].value;
      const prefix = lit.slice(0, -1);
      const sep = lit.slice(-1);
      regexText += escapeRegex(prefix);
      regexText += `(?:${escapeRegex(sep)}[A-Za-z0-9][A-Za-z0-9._-]*)?`;
      break;
    }
    const part = parts[i];
    if (part.type === 'lit') {
      regexText += escapeRegex(part.value);
    } else if (part.value === 'issue') {
      regexText += escapeRegex(String(issue));
    } else if (part.value === 'type') {
      regexText += '[A-Za-z0-9]+';
    } else if (part.value === 'initials') {
      regexText += '[A-Za-z0-9][A-Za-z0-9.]*';
    } else if (part.value === 'slug') {
      regexText += '[A-Za-z0-9][A-Za-z0-9._-]*';
    }
  }

  if (!hasSlug) regexText += '(?:-a[0-9]+)?';
  regexText += '$';
  return new RegExp(regexText);
}

function parseTmuxVersion(text) {
  const m = /(?:next-)?(\d+)\.(\d+)/.exec(String(text || ''));
  if (!m) return null;
  return { major: Number(m[1]), minor: Number(m[2]), raw: String(text || '').trim() };
}

function isTmuxAtLeast(version, reqMajor, reqMinor) {
  if (!version) return true;
  return version.major > reqMajor || (version.major === reqMajor && version.minor >= reqMinor);
}

function buildBranchName(pattern, { initials, issue, slug }) {
  return pattern
    .replace(/<type>/g, 'feature')
    .replace(/<initials>/g, initials)
    .replace(/<issue>/g, String(issue))
    .replace(/<slug>/g, slug);
}

function sanitizeInitials(raw) {
  return String(raw || '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

function initialsFromName(name) {
  const words = String(name || '').match(/[A-Za-z0-9]+/g) || [];
  return words.map((w) => w[0].toLowerCase()).join('');
}

function normalizePathForCompare(p) {
  let current = path.resolve(p);
  const rest = [];
  while (!fs.existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) break;
    rest.unshift(path.basename(current));
    current = parent;
  }
  const base = fs.existsSync(current) ? fs.realpathSync.native(current) : current;
  const resolved = rest.length > 0 ? path.join(base, ...rest) : base;
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function refspecTarget(spec) {
  const trimmed = String(spec || '').trim();
  if (!trimmed || trimmed.startsWith('^')) return '';
  const colon = trimmed.indexOf(':');
  if (colon < 0) return '';
  return trimmed.slice(colon + 1).trim();
}

function refspecWritesToRefsHeads(spec) {
  const target = refspecTarget(spec);
  if (!target) return false;
  if (!target.startsWith('refs/')) return true;
  if (target === 'refs/heads' || target.startsWith('refs/heads/')) return true;
  const star = target.indexOf('*');
  if (star >= 0 && 'refs/heads/'.startsWith(target.slice(0, star))) return true;
  return false;
}

function parseWorktrees(output) {
  const entries = [];
  let current = null;
  for (const line of String(output || '').split(/\r?\n/)) {
    if (line.startsWith('worktree ')) {
      if (current) entries.push(current);
      current = { worktree: line.slice('worktree '.length).trim(), branch: null, detached: false };
    } else if (current) {
      if (line.startsWith('branch ')) {
        current.branch = line.slice('branch '.length).trim();
      } else if (line === 'detached') {
        current.detached = true;
      }
    }
  }
  if (current) entries.push(current);
  return entries;
}

function readWorktreeBranches(entry, git, repoCommonGitDir) {
  if (entry.branch && entry.branch.startsWith('refs/heads/')) {
    const name = entry.branch.slice('refs/heads/'.length);
    return { primary: name, all: [name] };
  }
  if (!entry.detached || !fs.existsSync(entry.worktree)) {
    return { primary: null, all: [] };
  }
  const wtGitRes = git(entry.worktree, ['rev-parse', '--git-dir', '--git-common-dir']);
  if (wtGitRes.error || wtGitRes.status !== 0) {
    return { primary: null, all: [] };
  }
  const lines = wtGitRes.stdout.trim().split(/\r?\n/);
  if (lines.length < 2) return { primary: null, all: [] };
  const detachedGitDir = path.resolve(entry.worktree, lines[0].trim());
  const detachedCommonDir = path.resolve(entry.worktree, lines[1].trim());
  if (normalizePathForCompare(detachedCommonDir) !== normalizePathForCompare(repoCommonGitDir)) {
    return { primary: null, all: [] };
  }

  let primary = null;
  const all = [];
  for (const rebaseDir of ['rebase-merge', 'rebase-apply']) {
    const headNamePath = path.join(detachedGitDir, rebaseDir, 'head-name');
    if (fs.existsSync(headNamePath)) {
      const headName = fs.readFileSync(headNamePath, 'utf8').trim();
      if (headName.startsWith('refs/heads/')) {
        const name = headName.slice('refs/heads/'.length);
        if (!primary) primary = name;
        all.push(name);
      }
    }
  }
  const updateRefsPath = path.join(detachedGitDir, 'rebase-merge', 'update-refs');
  if (fs.existsSync(updateRefsPath)) {
    for (const rawLine of fs.readFileSync(updateRefsPath, 'utf8').split(/\r?\n/)) {
      const line = rawLine.trim();
      if (line.startsWith('refs/heads/')) {
        all.push(line.slice('refs/heads/'.length).split(/\s+/)[0]);
      }
    }
  }
  const bisectStartPath = path.join(detachedGitDir, 'BISECT_START');
  if (fs.existsSync(bisectStartPath)) {
    const bisectStart = fs.readFileSync(bisectStartPath, 'utf8').trim();
    if (bisectStart && bisectStart !== 'HEAD' && !/^[0-9a-f]{40}([0-9a-f]{24})?$/i.test(bisectStart)) {
      const name = bisectStart.startsWith('refs/heads/') ? bisectStart.slice('refs/heads/'.length) : bisectStart;
      if (!primary) primary = name;
      all.push(name);
    }
  }
  return { primary, all: [...new Set(all)] };
}

function worktreeBranch(entry, git, repoCommonGitDir) {
  return readWorktreeBranches(entry, git, repoCommonGitDir).primary;
}

function worktreeBranches(entry, git, repoCommonGitDir) {
  return readWorktreeBranches(entry, git, repoCommonGitDir).all;
}

function parseArgs(argv) {
  const opts = {
    help: false,
    issue: null,
    attach: false,
    branch: null,
    initials: null,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      opts.help = true;
    } else if (arg === '--attach') {
      opts.attach = true;
    } else if (arg === '--branch' || arg === '--initials') {
      const value = argv[i + 1];
      if (!value || value.startsWith('--')) {
        throw new Error(`Missing value for ${arg}.`);
      }
      opts[arg.slice(2)] = value;
      i += 1;
    } else if (arg.startsWith('-')) {
      throw new Error(`Unknown option: ${arg}`);
    } else if (opts.issue === null) {
      opts.issue = arg;
    } else {
      throw new Error(`Unexpected argument: ${arg}`);
    }
  }
  return opts;
}

function defaultRun(cmd, args, opts, spawn = spawnSync) {
  const merged = { encoding: 'utf8', shell: false, timeout: 120000, ...opts };
  if (merged.timeout === 0 || merged.timeout === undefined) delete merged.timeout;
  return spawn(cmd, args, merged);
}

function defaultRunShell(cmd, opts, spawn = spawnSync) {
  const merged = { encoding: 'utf8', shell: true, timeout: 300000, ...opts };
  if (merged.timeout === 0 || merged.timeout === undefined) delete merged.timeout;
  return spawn(cmd, merged);
}

function workOn(argv = process.argv.slice(2), deps = {}) {
  const cwd = deps.cwd ?? process.cwd();
  const env = deps.env ?? process.env;
  const stdout = deps.stdout ?? process.stdout;
  const stderr = deps.stderr ?? process.stderr;
  const run = deps.run ?? defaultRun;
  const runShell = deps.runShell ?? defaultRunShell;
  const getUid = deps.getUid !== undefined ? deps.getUid : (typeof process.getuid === 'function' ? () => process.getuid() : null);

  const err = (msg) => stderr.write(`${msg}\n`);
  const fail = (msg, code = 1) => {
    err(msg);
    return code;
  };

  let opts;
  try {
    opts = parseArgs(argv);
  } catch (e) {
    return fail(`${e.message}\n${usage().trimEnd()}`);
  }

  if (opts.help) {
    stdout.write(usage());
    return 0;
  }

  if (opts.issue === null) {
    return fail(`Missing issue number.\n${usage().trimEnd()}`);
  }

  let slot;
  try {
    slot = slotFor(opts.issue);
  } catch (e) {
    return fail(e.message);
  }
  const issue = String(Number(opts.issue));

  const git = (dir, args) => run('git', ['-C', dir, ...args], { env });
  const gh = (dir, args) => run('gh', args, { cwd: dir, env });
  const fetchOrigin = (dir) => git(dir, ['fetch', '--no-write-fetch-head', '--refmap=', '--no-tags', '--no-prune', 'origin', FETCH_REFSPEC]);
  const gitErr = (res) => (res.error?.message || res.stderr || res.stdout || '').trim();

  // 1. Resolve repository and read delivery.yml
  const repoCheck = git(cwd, ['rev-parse', '--git-common-dir', '--is-bare-repository']);
  if (repoCheck.error || repoCheck.status !== 0) {
    const detail = gitErr(repoCheck);
    return fail(`Not inside a git repository.${detail ? ` ${detail}` : ''}`);
  }
  const checkLines = repoCheck.stdout.trim().split(/\r?\n/);
  if (checkLines.length < 2) {
    return fail(`Could not inspect git repository at ${cwd}.`);
  }
  const [gitCommonRaw, isBareStr] = checkLines;
  if (isBareStr.trim() === 'true') {
    return fail('Refused: this is a bare repository. Use an ordinary clone.');
  }
  const repoCommonGitDir = path.resolve(cwd, gitCommonRaw.trim());
  const coreBareRes = git(repoCommonGitDir, ['config', '--bool', '--get', 'core.bare']);
  if (coreBareRes.error || (coreBareRes.status !== 0 && coreBareRes.status !== 1)) {
    return fail(`Could not read core.bare in ${repoCommonGitDir}: ${gitErr(coreBareRes)}`);
  }
  if (coreBareRes.status === 0 && coreBareRes.stdout.trim() === 'true') {
    return fail('Refused: this is a worktree of a bare repository. Use an ordinary clone.');
  }

  const repoDir = path.dirname(repoCommonGitDir);
  const repoName = path.basename(repoDir);
  const worktreePath = path.join(path.dirname(repoDir), `${repoName}-${issue}`);

  const mirrorRes = git(repoDir, ['config', '--bool', '--get', 'remote.origin.mirror']);
  if (mirrorRes.error || (mirrorRes.status !== 0 && mirrorRes.status !== 1)) {
    return fail(`Could not read remote.origin.mirror: ${gitErr(mirrorRes)}`);
  }
  if (mirrorRes.status === 0 && mirrorRes.stdout.trim() === 'true') {
    return fail('Refused: remote.origin.mirror is true. Use an ordinary clone.');
  }

  const fetchRulesRes = git(repoDir, ['config', '--get-all', 'remote.origin.fetch']);
  if (fetchRulesRes.error || (fetchRulesRes.status !== 0 && fetchRulesRes.status !== 1)) {
    return fail(`Could not read remote.origin.fetch: ${gitErr(fetchRulesRes)}`);
  }
  if (fetchRulesRes.status === 0) {
    const badRule = fetchRulesRes.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((rule) => refspecWritesToRefsHeads(rule));
    if (badRule) {
      return fail(`Refused: remote.origin.fetch (${badRule}) writes into refs/heads/. Use an ordinary clone.`);
    }
  }

  const deliveryPath = path.join(repoDir, 'delivery.yml');
  if (!fs.existsSync(deliveryPath)) {
    return fail(`No delivery.yml found at ${deliveryPath}.`);
  }
  const deliveryText = fs.readFileSync(deliveryPath, 'utf8');

  const wrong = misspelt(deliveryText, SETTINGS);
  if (wrong.length) return fail(wrong.join('\n'));
  const config = parseDeliveryYml(deliveryText);
  if (!config.branchPattern.includes('<issue>')) {
    return fail(`Refused: branch_pattern (${config.branchPattern}) must contain <issue>.`);
  }
  if (opts.branch && (opts.branch === config.workingBranch || opts.branch === config.releaseBranch)) {
    return fail(`Refused: --branch cannot be the working branch (${config.workingBranch}) or release branch (${config.releaseBranch}).`);
  }
  if (config.workModes) {
    if (!config.workModes.includes('server-user') && !config.workModes.includes('local')) {
      if (config.workModes.includes('server-common')) {
        return fail(`work_modes in delivery.yml (${config.workModes.join(', ')}) does not allow server-user or local. The common clone is not built yet.`);
      }
      return fail(`work_modes in delivery.yml (${config.workModes.join(', ')}) does not allow server-user or local.`);
    }
  }

  // 2. Read issue and check refusals
  const readIssue = () => {
    const res = gh(repoDir, ['issue', 'view', issue, '--json', 'number,title,state,labels,assignees']);
    if (res.error) return { error: `Could not run gh: ${res.error.message}` };
    if (res.status !== 0) return { error: `Could not read issue #${issue}: ${(res.stderr || res.stdout).trim()}` };
    try {
      return { data: JSON.parse(res.stdout) };
    } catch (e) {
      return { error: `Could not parse gh issue output: ${e.message}` };
    }
  };

  const firstRead = readIssue();
  if (firstRead.error) return fail(firstRead.error);
  const issueData = firstRead.data;

  if (String(issueData.state || '').toUpperCase() !== 'OPEN') {
    return fail(`Refused: issue #${issue} is closed.`);
  }

  const labelNamesLower = (issueData.labels || []).map((l) => String(typeof l === 'string' ? l : l.name || '').toLowerCase());
  if (labelNamesLower.includes(config.needsDecisionLabel.toLowerCase()) || labelNamesLower.includes(DEFAULT_NEEDS_DECISION.toLowerCase())) {
    return fail(`Refused: issue #${issue} is labelled ${config.needsDecisionLabel}.`);
  }
  if (labelNamesLower.includes('fleet')) {
    return fail(`Refused: issue #${issue} is labelled fleet (the fleet is building it).`);
  }

  const userRes = gh(repoDir, ['api', 'user', '--jq', '.login']);
  if (userRes.error) return fail(`Could not run gh: ${userRes.error.message}`);
  if (userRes.status !== 0) return fail(`Could not identify the signed-in GitHub user: ${(userRes.stderr || userRes.stdout).trim()}`);
  const me = userRes.stdout.trim();
  if (!me) return fail('Could not determine the signed-in GitHub login.');
  const meLower = me.toLowerCase();

  const assigneeLogins = (data) => (data.assignees || []).map((a) => (typeof a === 'string' ? a : a.login)).filter(Boolean);
  const otherAssignees = (data) => assigneeLogins(data).filter((login) => login.toLowerCase() !== meLower);

  const othersBefore = otherAssignees(issueData);
  if (othersBefore.length > 0) {
    return fail(`Refused: issue #${issue} is assigned to ${othersBefore.join(', ')}.`);
  }

  // 3. Claim issue (with race check)
  const alreadyMine = assigneeLogins(issueData).some((login) => login.toLowerCase() === meLower);
  let claimedNow = false;
  if (!alreadyMine) {
    const assignRes = gh(repoDir, ['issue', 'edit', issue, '--add-assignee', me]);
    if (assignRes.error || assignRes.status !== 0) {
      return fail(`Could not assign issue #${issue} to ${me}: ${(assignRes.error?.message || assignRes.stderr || assignRes.stdout).trim()}`);
    }
    claimedNow = true;
    const secondRead = readIssue();
    if (secondRead.error) return fail(`${secondRead.error} Issue #${issue} stays assigned to ${me}.`);
    const meAfter = assigneeLogins(secondRead.data).some((login) => login.toLowerCase() === meLower);
    if (!meAfter) {
      return fail(`Refused: issue #${issue} does not show ${me} as assigned after assigning.`);
    }
    const othersAfter = otherAssignees(secondRead.data);
    if (othersAfter.length > 0) {
      const remRes = gh(repoDir, ['issue', 'edit', issue, '--remove-assignee', me]);
      if (remRes.error || remRes.status !== 0) {
        const detail = (remRes.error?.message || remRes.stderr || remRes.stdout || '').trim();
        return fail(`Refused: issue #${issue} was also assigned to ${othersAfter.join(', ')}; could not remove ${me}'s assignment${detail ? ` (${detail})` : ''}, so ${me} is still assigned.`);
      }
      return fail(`Refused: issue #${issue} was also assigned to ${othersAfter.join(', ')}; removed ${me}'s assignment.`);
    }
  }

  const failAfterClaim = (msg, code = 1) => fail(claimedNow ? `${msg} Issue #${issue} stays assigned to ${me}.` : msg, code);

  // Inspect existing worktrees and target folder before deciding whether to create a new branch.
  const wtListRes = git(repoDir, ['worktree', 'list', '--porcelain']);
  if (wtListRes.error || wtListRes.status !== 0) {
    return failAfterClaim(`Could not list git worktrees: ${gitErr(wtListRes)}`);
  }
  const worktrees = parseWorktrees(wtListRes.stdout);
  const wtNorm = normalizePathForCompare(worktreePath);
  const existingEntry = worktrees.find((w) => normalizePathForCompare(w.worktree) === wtNorm) || null;
  const matcher = branchMatcher(config.branchPattern, issue);

  let targetBranch = null;
  let isNewBranch = false;
  let isNewWorktree = false;
  let wtGitDir = null;

  if (fs.existsSync(worktreePath)) {
    const stat = fs.statSync(worktreePath);
    if (getUid && stat.uid !== getUid()) {
      return failAfterClaim(`Refused: ${worktreePath} belongs to another user.`);
    }
    const wtCommonRes = git(worktreePath, ['rev-parse', '--git-common-dir']);
    if (wtCommonRes.error || wtCommonRes.status !== 0) {
      return failAfterClaim(`Refused: ${worktreePath} already exists and is not a worktree of this repository.`);
    }
    const wtCommonAbs = path.resolve(worktreePath, wtCommonRes.stdout.trim());
    if (normalizePathForCompare(wtCommonAbs) !== normalizePathForCompare(repoCommonGitDir)) {
      return failAfterClaim(`Refused: ${worktreePath} belongs to another repository, not ${repoDir}.`);
    }
    if (!existingEntry) {
      return failAfterClaim(`Refused: ${worktreePath} already exists and is not a worktree of this repository.`);
    }
    const checkedOutBranch = worktreeBranch(existingEntry, git, repoCommonGitDir);
    if (!checkedOutBranch || !matcher.test(checkedOutBranch)) {
      return failAfterClaim(`Refused: ${worktreePath} is checked out to another branch (${checkedOutBranch || 'detached HEAD'}).`);
    }
    if (checkedOutBranch === config.workingBranch || checkedOutBranch === config.releaseBranch) {
      return failAfterClaim(`Refused: ${worktreePath} is checked out to the working or release branch (${checkedOutBranch}).`);
    }
    if (opts.branch && opts.branch !== checkedOutBranch) {
      return failAfterClaim(`Refused: ${worktreePath} is already checked out to ${checkedOutBranch}, not ${opts.branch}.`);
    }
    targetBranch = checkedOutBranch;
    isNewWorktree = false;
  } else {
    if (existingEntry) {
      return failAfterClaim(`Refused: ${worktreePath} is a registered worktree whose folder is gone. Run git worktree prune to clean it up.`);
    }

    // 4. Fetch and find pushed branches matching branch_pattern for this issue
    const fetchRes = fetchOrigin(repoDir);
    if (fetchRes.error || fetchRes.status !== 0) {
      return failAfterClaim(`git fetch origin failed: ${gitErr(fetchRes)}`);
    }

    const lsRes = git(repoDir, ['ls-remote', '--heads', 'origin']);
    if (lsRes.error || lsRes.status !== 0) {
      return failAfterClaim(`git ls-remote failed: ${gitErr(lsRes)}`);
    }

    const remoteBranches = lsRes.stdout
      .split(/\r?\n/)
      .map((line) => line.split('\t')[1] || '')
      .filter((ref) => ref.startsWith('refs/heads/'))
      .map((ref) => ref.slice('refs/heads/'.length));

    const matching = remoteBranches.filter((name) => matcher.test(name));

    if (opts.branch) {
      if (matching.length > 1 && !matching.includes(opts.branch)) {
        return failAfterClaim(`Refused: several branches match issue #${issue}:\n  ${matching.join('\n  ')}\nPass --branch with one of them.`);
      }
      if (matching.includes(opts.branch)) {
        targetBranch = opts.branch;
        isNewBranch = false;
      } else if (matching.length === 1) {
        return failAfterClaim(`Refused: issue #${issue} already has pushed branch ${matching[0]}, not ${opts.branch}.`);
      } else {
        if (!matcher.test(opts.branch)) {
          return failAfterClaim(`Refused: new branch name ${opts.branch} does not match branch_pattern (${config.branchPattern}).`);
        }
        targetBranch = opts.branch;
        isNewBranch = true;
      }
    } else if (matching.length === 0) {
      let initials = sanitizeInitials(opts.initials);
      if (!initials) {
        const cfgInitials = git(repoDir, ['config', '--get', 'delivery.initials']);
        if (cfgInitials.status === 0) initials = sanitizeInitials(cfgInitials.stdout.trim());
      }
      if (!initials) {
        const cfgName = git(repoDir, ['config', '--get', 'user.name']);
        if (cfgName.status === 0) initials = initialsFromName(cfgName.stdout.trim());
      }
      if (!initials) initials = 'xx';

      const slug = slugify(issueData.title);
      targetBranch = buildBranchName(config.branchPattern, { initials, issue, slug });
      isNewBranch = true;
    } else if (matching.length === 1) {
      targetBranch = matching[0];
      isNewBranch = false;
    } else {
      return failAfterClaim(`Refused: several branches match issue #${issue}:\n  ${matching.join('\n  ')}\nRe-run with --branch <name>.`);
    }

    if (targetBranch === config.workingBranch || targetBranch === config.releaseBranch) {
      return failAfterClaim(`Refused: branch ${targetBranch} is the working branch (${config.workingBranch}) or release branch (${config.releaseBranch}).`);
    }

    const checkRef = git(repoDir, ['check-ref-format', '--branch', targetBranch]);
    if (checkRef.status !== 0) {
      return failAfterClaim(`Invalid branch name: ${targetBranch}`);
    }

    // 5. Refuse if the branch is checked out in another worktree
    const elsewhere = worktrees.find((w) => worktreeBranches(w, git, repoCommonGitDir).includes(targetBranch));
    if (elsewhere) {
      const missingNote = fs.existsSync(elsewhere.worktree)
        ? ''
        : ' Its folder is gone; run git worktree prune if it was deleted.';
      return failAfterClaim(`Refused: branch ${targetBranch} is already checked out at ${elsewhere.worktree}.${missingNote}`);
    }

    if (isNewBranch) {
      const localRes = git(repoDir, ['for-each-ref', '--format=%(refname:short)', 'refs/heads']);
      if (!localRes.error && localRes.status === 0) {
        const unpushedLocal = localRes.stdout
          .split(/\r?\n/)
          .map((s) => s.trim())
          .filter((name) => name && matcher.test(name) && !remoteBranches.includes(name));
        if (unpushedLocal.length > 0) {
          err(`Note: unpushed local branch${unpushedLocal.length > 1 ? 'es' : ''} already exist${unpushedLocal.length > 1 ? '' : 's'} for issue #${issue}: ${unpushedLocal.join(', ')}.`);
        }
      }
      const wholeIssueRe = new RegExp(`(?<!\\d)${escapeRegex(issue)}(?!\\d)`);
      const otherRemoteWithIssue = remoteBranches.filter((name) => !matching.includes(name) && wholeIssueRe.test(name));
      if (otherRemoteWithIssue.length > 0) {
        err(`Note: other pushed branch${otherRemoteWithIssue.length > 1 ? 'es' : ''} mention issue #${issue} but did not match branch_pattern: ${otherRemoteWithIssue.join(', ')}.`);
      }
    }

    const refExists = (ref) => git(repoDir, ['show-ref', '--verify', '--quiet', ref]).status === 0;
    const ensureRemoteTrackingRef = (branch) => {
      const tracking = `refs/remotes/origin/${branch}`;
      if (!refExists(tracking)) {
        const f = git(repoDir, ['fetch', '--no-write-fetch-head', '--refmap=', '--no-tags', '--no-prune', 'origin', `refs/heads/${branch}:${tracking}`]);
        if (f.error || f.status !== 0) {
          return failAfterClaim(`Could not fetch origin/${branch}: ${gitErr(f)}`);
        }
      }
      return 0;
    };

    let needsFastForward = false;
    if (refExists(`refs/heads/${targetBranch}`)) {
      if (!isNewBranch) {
        if (ensureRemoteTrackingRef(targetBranch) !== 0) return 1;
        const localShaRes = git(repoDir, ['rev-parse', `refs/heads/${targetBranch}`]);
        const originShaRes = git(repoDir, ['rev-parse', `refs/remotes/origin/${targetBranch}`]);
        if (localShaRes.error || localShaRes.status !== 0 || originShaRes.error || originShaRes.status !== 0) {
          return failAfterClaim(`Could not compare ${targetBranch} with origin/${targetBranch}.`);
        }
        const localSha = localShaRes.stdout.trim();
        const originSha = originShaRes.stdout.trim();
        if (localSha !== originSha) {
          const behindRes = git(repoDir, ['merge-base', '--is-ancestor', localSha, originSha]);
          if (behindRes.error || (behindRes.status !== 0 && behindRes.status !== 1)) {
            return failAfterClaim(`Could not compare ${targetBranch} with origin/${targetBranch}: ${gitErr(behindRes)}`);
          }
          if (behindRes.status === 0) {
            needsFastForward = true;
          } else {
            const aheadRes = git(repoDir, ['merge-base', '--is-ancestor', originSha, localSha]);
            if (aheadRes.error || (aheadRes.status !== 0 && aheadRes.status !== 1)) {
              return failAfterClaim(`Could not compare ${targetBranch} with origin/${targetBranch}: ${gitErr(aheadRes)}`);
            }
            if (aheadRes.status === 0) {
              err(`Note: local branch ${targetBranch} is ahead of origin/${targetBranch} and has commits that are not pushed; using it as it is.`);
            } else {
              return failAfterClaim(`Refused: local branch ${targetBranch} (${localSha}) has parted from origin/${targetBranch} (${originSha}).`);
            }
          }
        }
      }
      const addRes = git(repoDir, ['worktree', 'add', worktreePath, targetBranch]);
      if (addRes.error || addRes.status !== 0) {
        return failAfterClaim(`Could not create worktree at ${worktreePath}: ${gitErr(addRes)}`);
      }
    } else {
      const baseBranch = isNewBranch ? config.workingBranch : targetBranch;
      if (ensureRemoteTrackingRef(baseBranch) !== 0) return 1;
      const addRes = git(repoDir, ['worktree', 'add', '-b', targetBranch, worktreePath, `refs/remotes/origin/${baseBranch}`]);
      if (addRes.error || addRes.status !== 0) {
        return failAfterClaim(`Could not create worktree at ${worktreePath}: ${gitErr(addRes)}`);
      }
    }
    isNewWorktree = true;

    // 6. Set upstream to its own name on origin (never push)
    const setRemote = git(worktreePath, ['config', `branch.${targetBranch}.remote`, 'origin']);
    const setMerge = git(worktreePath, ['config', `branch.${targetBranch}.merge`, `refs/heads/${targetBranch}`]);
    if (setRemote.status !== 0 || setMerge.status !== 0) {
      return failAfterClaim(`Could not configure upstream tracking for ${targetBranch}.`);
    }

    const newWtGitDirRes = git(worktreePath, ['rev-parse', '--git-dir']);
    if (newWtGitDirRes.error || newWtGitDirRes.status !== 0) {
      return failAfterClaim(`Could not locate git directory for ${worktreePath}.`);
    }
    wtGitDir = path.resolve(worktreePath, newWtGitDirRes.stdout.trim());
    if (config.setupCommand) {
      fs.writeFileSync(path.join(wtGitDir, SETUP_MARKER_FILE), `${config.setupCommand}\n`, 'utf8');
    }

    if (needsFastForward) {
      const mergeRes = git(worktreePath, ['merge', '--ff-only', `refs/remotes/origin/${targetBranch}`]);
      if (mergeRes.error || mergeRes.status !== 0) {
        return failAfterClaim(`Could not fast-forward ${targetBranch} to origin/${targetBranch}: ${gitErr(mergeRes)}. The worktree was kept at ${worktreePath}.`);
      }
    }
  }

  err('Push after every commit: git push');

  // 7. Write fleet-env inside the worktree's own git directory
  if (!wtGitDir) {
    const wtGitDirRes = git(worktreePath, ['rev-parse', '--git-dir']);
    if (wtGitDirRes.error || wtGitDirRes.status !== 0) {
      return failAfterClaim(`Could not locate git directory for ${worktreePath}.`);
    }
    wtGitDir = path.resolve(worktreePath, wtGitDirRes.stdout.trim());
  }
  const fleetEnvPath = path.join(wtGitDir, 'fleet-env');
  const fleetEnvBody = Object.entries(slot.env).map(([k, v]) => `${k}=${v}`).join('\n') + '\n';
  if (isNewWorktree || !fs.existsSync(fleetEnvPath)) {
    fs.writeFileSync(fleetEnvPath, fleetEnvBody, 'utf8');
  }
  err(`Slot environment: ${fleetEnvPath}`);

  const setupMarkerPath = path.join(wtGitDir, SETUP_MARKER_FILE);
  if (!isNewWorktree && fs.existsSync(setupMarkerPath)) {
    const savedCmd = config.setupCommand || fs.readFileSync(setupMarkerPath, 'utf8').trim();
    err(`Note: setup_command did not finish in ${worktreePath}. Run it there with the slot environment from ${fleetEnvPath}:`);
    if (savedCmd) err(`  ${savedCmd}`);
    err(`Then remove ${setupMarkerPath}.`);
  }

  if (!isNewWorktree) {
    const localShaRes = git(repoDir, ['rev-parse', '--verify', `refs/heads/${targetBranch}`]);
    const originShaRes = git(repoDir, ['rev-parse', '--verify', `refs/remotes/origin/${targetBranch}`]);
    if (!localShaRes.error && localShaRes.status === 0 && !originShaRes.error && originShaRes.status === 0) {
      const localSha = localShaRes.stdout.trim();
      const originSha = originShaRes.stdout.trim();
      if (localSha && originSha && localSha !== originSha) {
        const behindRes = git(repoDir, ['merge-base', '--is-ancestor', localSha, originSha]);
        if (!behindRes.error && behindRes.status === 0) {
          err(`Note: ${targetBranch} is behind origin/${targetBranch}. Run in ${worktreePath}: git merge --ff-only origin/${targetBranch}`);
        }
      }
    }
  }

  if (isNewWorktree && config.setupCommand) {
    const setupRes = runShell(config.setupCommand, {
      cwd: worktreePath,
      env: { ...env, ...slot.env },
      stdio: ['ignore', 2, 2],
      encoding: 'utf8',
      timeout: 0,
      maxBuffer: Infinity,
    });
    if (setupRes.stdout) stderr.write(setupRes.stdout);
    if (setupRes.stderr) stderr.write(setupRes.stderr);
    if (setupRes.error || setupRes.status !== 0) {
      const detail = setupRes.error ? setupRes.error.message : `exit ${setupRes.status}`;
      err(`setup_command failed (${detail}). The worktree and issue claim were kept at ${worktreePath}.`);
      stdout.write(`${worktreePath}\n`);
      return 1;
    }
    fs.rmSync(setupMarkerPath, { force: true });
  }

  // Optional --attach via tmux
  if (opts.attach) {
    const verRes = run('tmux', ['-V'], { cwd: worktreePath, env });
    if (verRes.error && verRes.error.code === 'ENOENT') {
      err('tmux is not installed. Ask the administrator to install the tmux package (for example: sudo apt install tmux).');
      stdout.write(`${worktreePath}\n`);
      return 3;
    }
    if (!verRes.error && verRes.status === 0) {
      const ver = parseTmuxVersion(verRes.stdout || verRes.stderr);
      if (ver && !isTmuxAtLeast(ver, 3, 2)) {
        err(`tmux ${ver.raw || 'older than 3.2'} is too old. --attach needs tmux 3.2 or later (new-session -e).`);
        stdout.write(`${worktreePath}\n`);
        return 3;
      }
    }

    const sessionName = `${repoName}-${issue}`;
    const tmuxArgs = [
      'new-session',
      '-A',
      '-s', sessionName,
      '-c', worktreePath,
      '-e', `FLEET_SLOT=${slot.env.FLEET_SLOT}`,
      '-e', `FLEET_PORT_BASE=${slot.env.FLEET_PORT_BASE}`,
      '-e', `FLEET_DB_SUFFIX=${slot.env.FLEET_DB_SUFFIX}`,
    ];
    const tmuxRes = run('tmux', tmuxArgs, { cwd: worktreePath, env, stdio: 'inherit', timeout: 0 });
    if (tmuxRes.error && tmuxRes.error.code === 'ENOENT') {
      err('tmux is not installed. Ask the administrator to install the tmux package (for example: sudo apt install tmux).');
      stdout.write(`${worktreePath}\n`);
      return 3;
    }
    if (tmuxRes.error || tmuxRes.status !== 0) {
      err(`tmux failed: ${(tmuxRes.error?.message || tmuxRes.stderr || `exit ${tmuxRes.status}`).trim()}`);
      stdout.write(`${worktreePath}\n`);
      return tmuxRes.status || 1;
    }
  }

  // 8. Last line of stdout is the worktree path alone
  stdout.write(`${worktreePath}\n`);
  return 0;
}

if (require.main === module) {
  process.exitCode = workOn();
}

module.exports = { SETTINGS, workOn, parseDeliveryYml, slugify, branchMatcher, parseTmuxVersion, isTmuxAtLeast, defaultRun, defaultRunShell };
