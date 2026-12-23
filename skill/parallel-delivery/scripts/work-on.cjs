'use strict';
// Takes a story issue, claims it, creates or reopens its worktree, and optionally attaches tmux.

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { slotFor } = require('./fleet-slot.cjs');

const DEFAULT_WORKING_BRANCH = 'dev';
const DEFAULT_BRANCH_PATTERN = 'feature/<initials>-<issue>-<slug>';
const DEFAULT_NEEDS_DECISION = 'needs-decision';

function usage() {
  return [
    'Usage: node work-on.cjs <issue> [--attach] [--common <repository>] [--branch <name>] [--initials <xx>]',
    '',
    '  --attach               open or return to the tmux session <repo>-<issue> in the worktree',
    '  --common <repository>  use a shared bare or ordinary repository on this server',
    '  --branch <name>        pick a branch when several pushed branches match the issue',
    '  --initials <xx>        override initials used for a new branch name',
    '',
    'The last line on stdout is the worktree path alone. All other messages go to stderr.',
    'Exit codes: 0 ready, 1 refused or setup failed, 3 tmux is not installed (worktree is ready).',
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
  const lines = String(text || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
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
  const tokens = /<(type|initials|issue|slug)>/g;
  let regexText = '^';
  let lastIndex = 0;
  let hasSlug = false;
  let m;
  while ((m = tokens.exec(pattern)) !== null) {
    regexText += escapeRegex(pattern.slice(lastIndex, m.index));
    const token = m[1];
    if (token === 'issue') {
      regexText += escapeRegex(String(issue));
    } else if (token === 'type') {
      regexText += '[A-Za-z0-9]+';
    } else if (token === 'initials') {
      regexText += '[A-Za-z0-9]+';
    } else if (token === 'slug') {
      regexText += '[A-Za-z0-9][A-Za-z0-9-]*';
      hasSlug = true;
    }
    lastIndex = tokens.lastIndex;
  }
  regexText += escapeRegex(pattern.slice(lastIndex));
  if (!hasSlug) regexText += '(?:-a[0-9]+)?';
  regexText += '$';
  return new RegExp(regexText);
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
  const resolved = fs.existsSync(p) ? fs.realpathSync.native(p) : path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function parseWorktrees(output) {
  const entries = [];
  let current = null;
  for (const line of String(output || '').split(/\r?\n/)) {
    if (line.startsWith('worktree ')) {
      if (current) entries.push(current);
      current = { worktree: line.slice('worktree '.length).trim(), branch: null, bare: false, detached: false };
    } else if (current) {
      if (line.startsWith('branch ')) {
        current.branch = line.slice('branch '.length).trim();
      } else if (line === 'bare') {
        current.bare = true;
      } else if (line === 'detached') {
        current.detached = true;
      }
    }
  }
  if (current) entries.push(current);
  return entries;
}

function parseArgs(argv) {
  const opts = {
    help: false,
    issue: null,
    attach: false,
    common: null,
    branch: null,
    initials: null,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      opts.help = true;
    } else if (arg === '--attach') {
      opts.attach = true;
    } else if (arg === '--common' || arg === '--branch' || arg === '--initials') {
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

function defaultRun(cmd, args, opts) {
  const result = spawnSync(cmd, args, { encoding: 'utf8', shell: false, timeout: 120000, ...opts });
  return result;
}

function defaultRunShell(cmd, opts) {
  return spawnSync(cmd, { encoding: 'utf8', shell: true, timeout: 300000, ...opts });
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

  // 1. Resolve repository and read delivery.yml
  let repoDir;
  let repoName;
  let worktreePath;
  let deliveryText;

  if (opts.common) {
    repoDir = path.resolve(cwd, opts.common);
    if (!fs.existsSync(repoDir)) {
      return fail(`Common repository does not exist: ${repoDir}`);
    }
    const gitDirCheck = git(repoDir, ['rev-parse', '--git-dir']);
    if (gitDirCheck.error || gitDirCheck.status !== 0) {
      return fail(`Not a git repository: ${repoDir}`);
    }
    const bareCheck = git(repoDir, ['rev-parse', '--is-bare-repository']);
    const isBare = bareCheck.status === 0 && bareCheck.stdout.trim() === 'true';
    const base = path.basename(repoDir);
    repoName = isBare && base.endsWith('.git') ? base.slice(0, -4) : base;
    worktreePath = path.join(path.dirname(repoDir), `${repoName}-${issue}`);

    const show = git(repoDir, ['show', 'HEAD:delivery.yml']);
    if (show.error || show.status !== 0) {
      return fail(`Could not read delivery.yml from HEAD of ${repoDir}.`);
    }
    deliveryText = show.stdout;
  } else {
    const commonDirRes = git(cwd, ['rev-parse', '--git-common-dir']);
    if (commonDirRes.error || commonDirRes.status !== 0) {
      return fail('Not inside a git repository.');
    }
    const commonGitDir = path.resolve(cwd, commonDirRes.stdout.trim());
    repoDir = path.dirname(commonGitDir);
    repoName = path.basename(repoDir);
    worktreePath = path.join(path.dirname(repoDir), `${repoName}-${issue}`);

    const deliveryPath = path.join(repoDir, 'delivery.yml');
    if (!fs.existsSync(deliveryPath)) {
      return fail(`No delivery.yml found at ${deliveryPath}.`);
    }
    deliveryText = fs.readFileSync(deliveryPath, 'utf8');
  }

  const config = parseDeliveryYml(deliveryText);
  if (config.workModes) {
    if (opts.common) {
      if (!config.workModes.includes('server-common')) {
        return fail(`work_modes in delivery.yml (${config.workModes.join(', ')}) does not allow server-common.`);
      }
    } else if (!config.workModes.includes('server-user') && !config.workModes.includes('local')) {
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

  const labelNames = (issueData.labels || []).map((l) => (typeof l === 'string' ? l : l.name));
  if (labelNames.includes(config.needsDecisionLabel) || labelNames.includes(DEFAULT_NEEDS_DECISION)) {
    return fail(`Refused: issue #${issue} is labelled ${config.needsDecisionLabel}.`);
  }
  if (labelNames.includes('fleet')) {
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
  if (!alreadyMine) {
    const assignRes = gh(repoDir, ['issue', 'edit', issue, '--add-assignee', me]);
    if (assignRes.error || assignRes.status !== 0) {
      return fail(`Could not assign issue #${issue} to ${me}: ${(assignRes.error?.message || assignRes.stderr || assignRes.stdout).trim()}`);
    }
    const secondRead = readIssue();
    if (secondRead.error) return fail(secondRead.error);
    const othersAfter = otherAssignees(secondRead.data);
    if (othersAfter.length > 0) {
      gh(repoDir, ['issue', 'edit', issue, '--remove-assignee', me]);
      return fail(`Refused: issue #${issue} was also assigned to ${othersAfter.join(', ')}; removed ${me}'s assignment.`);
    }
  }

  // Inspect existing worktrees and target folder before deciding whether to create a new branch.
  const wtListRes = git(repoDir, ['worktree', 'list', '--porcelain']);
  if (wtListRes.error || wtListRes.status !== 0) {
    return fail(`Could not list git worktrees: ${(wtListRes.error?.message || wtListRes.stderr || '').trim()}`);
  }
  const worktrees = parseWorktrees(wtListRes.stdout);
  const wtNorm = normalizePathForCompare(worktreePath);
  const existingEntry = worktrees.find((w) => normalizePathForCompare(w.worktree) === wtNorm) || null;
  const matcher = branchMatcher(config.branchPattern, issue);

  let targetBranch = null;
  let isNewBranch = false;
  let isNewWorktree = false;

  if (fs.existsSync(worktreePath)) {
    const stat = fs.statSync(worktreePath);
    if (getUid && stat.uid !== getUid()) {
      return fail(`Refused: ${worktreePath} belongs to another user.`);
    }
    if (!existingEntry) {
      return fail(`Refused: ${worktreePath} already exists and is not a worktree of this repository.`);
    }
    const checkedOutBranch = existingEntry.branch && existingEntry.branch.startsWith('refs/heads/')
      ? existingEntry.branch.slice('refs/heads/'.length)
      : null;
    if (!checkedOutBranch || !matcher.test(checkedOutBranch)) {
      return fail(`Refused: ${worktreePath} is checked out to another branch (${checkedOutBranch || 'detached HEAD'}).`);
    }
    if (opts.branch && opts.branch !== checkedOutBranch) {
      return fail(`Refused: ${worktreePath} is already checked out to ${checkedOutBranch}, not ${opts.branch}.`);
    }
    targetBranch = checkedOutBranch;
    isNewWorktree = false;
  } else {
    // 4. Fetch and find pushed branches matching branch_pattern for this issue
    const fetchRes = git(repoDir, ['fetch', 'origin']);
    if (fetchRes.error || fetchRes.status !== 0) {
      return fail(`git fetch origin failed: ${(fetchRes.error?.message || fetchRes.stderr || '').trim()}`);
    }

    const lsRes = git(repoDir, ['ls-remote', '--heads', 'origin']);
    if (lsRes.error || lsRes.status !== 0) {
      return fail(`git ls-remote failed: ${(lsRes.error?.message || lsRes.stderr || '').trim()}`);
    }

    const remoteBranches = lsRes.stdout
      .split(/\r?\n/)
      .map((line) => line.split('\t')[1] || '')
      .filter((ref) => ref.startsWith('refs/heads/'))
      .map((ref) => ref.slice('refs/heads/'.length));

    const matching = remoteBranches.filter((name) => matcher.test(name));

    if (opts.branch) {
      if (matching.length > 1 && !matching.includes(opts.branch)) {
        return fail(`Refused: several branches match issue #${issue}:\n  ${matching.join('\n  ')}\nPass --branch with one of them.`);
      }
      if (matching.includes(opts.branch)) {
        targetBranch = opts.branch;
        isNewBranch = false;
      } else if (matching.length === 1) {
        return fail(`Refused: issue #${issue} already has pushed branch ${matching[0]}, not ${opts.branch}.`);
      } else {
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
      return fail(`Refused: several branches match issue #${issue}:\n  ${matching.join('\n  ')}\nRe-run with --branch <name>.`);
    }

    const checkRef = git(repoDir, ['check-ref-format', '--branch', targetBranch]);
    if (checkRef.status !== 0) {
      return fail(`Invalid branch name: ${targetBranch}`);
    }

    // 5. Refuse if the branch is checked out in another worktree
    const elsewhere = worktrees.find((w) => w.branch === `refs/heads/${targetBranch}`);
    if (elsewhere) {
      return fail(`Refused: branch ${targetBranch} is already checked out at ${elsewhere.worktree}.`);
    }

    const refExists = (ref) => git(repoDir, ['show-ref', '--verify', '--quiet', ref]).status === 0;
    const ensureRemoteTrackingRef = (branch) => {
      const tracking = `refs/remotes/origin/${branch}`;
      if (!refExists(tracking)) {
        const f = git(repoDir, ['fetch', 'origin', `refs/heads/${branch}:${tracking}`]);
        if (f.error || f.status !== 0) {
          return fail(`Could not fetch origin/${branch}: ${(f.error?.message || f.stderr || '').trim()}`);
        }
      }
      return 0;
    };

    if (refExists(`refs/heads/${targetBranch}`)) {
      const addRes = git(repoDir, ['worktree', 'add', worktreePath, targetBranch]);
      if (addRes.error || addRes.status !== 0) {
        return fail(`Could not create worktree at ${worktreePath}: ${(addRes.error?.message || addRes.stderr || '').trim()}`);
      }
    } else {
      const baseBranch = isNewBranch ? config.workingBranch : targetBranch;
      if (ensureRemoteTrackingRef(baseBranch) !== 0) return 1;
      const addRes = git(repoDir, ['worktree', 'add', '-b', targetBranch, worktreePath, `refs/remotes/origin/${baseBranch}`]);
      if (addRes.error || addRes.status !== 0) {
        return fail(`Could not create worktree at ${worktreePath}: ${(addRes.error?.message || addRes.stderr || '').trim()}`);
      }
    }
    isNewWorktree = true;

    // 6. Set upstream to its own name on origin (never push)
    const setRemote = git(worktreePath, ['config', `branch.${targetBranch}.remote`, 'origin']);
    const setMerge = git(worktreePath, ['config', `branch.${targetBranch}.merge`, `refs/heads/${targetBranch}`]);
    if (setRemote.status !== 0 || setMerge.status !== 0) {
      return fail(`Could not configure upstream tracking for ${targetBranch}.`);
    }
  }

  err('Push after every commit: git push');

  // 7. Write fleet-env inside the worktree's own git directory
  const wtGitDirRes = git(worktreePath, ['rev-parse', '--git-dir']);
  if (wtGitDirRes.error || wtGitDirRes.status !== 0) {
    return fail(`Could not locate git directory for ${worktreePath}.`);
  }
  const wtGitDir = path.resolve(worktreePath, wtGitDirRes.stdout.trim());
  const fleetEnvPath = path.join(wtGitDir, 'fleet-env');
  const fleetEnvBody = Object.entries(slot.env).map(([k, v]) => `${k}=${v}`).join('\n') + '\n';
  if (isNewWorktree || !fs.existsSync(fleetEnvPath)) {
    fs.writeFileSync(fleetEnvPath, fleetEnvBody, 'utf8');
  }
  err(`Slot environment: ${fleetEnvPath}`);

  if (isNewWorktree && config.setupCommand) {
    const setupRes = runShell(config.setupCommand, {
      cwd: worktreePath,
      env: { ...env, ...slot.env },
      stdio: ['ignore', 'pipe', 'pipe'],
      encoding: 'utf8',
    });
    if (setupRes.stdout) stderr.write(setupRes.stdout);
    if (setupRes.stderr) stderr.write(setupRes.stderr);
    if (setupRes.error || setupRes.status !== 0) {
      const detail = setupRes.error ? setupRes.error.message : `exit ${setupRes.status}`;
      err(`setup_command failed (${detail}). The worktree and issue claim were kept at ${worktreePath}.`);
      stdout.write(`${worktreePath}\n`);
      return 1;
    }
  }

  // Optional --attach via tmux
  if (opts.attach) {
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
    const tmuxRes = run('tmux', tmuxArgs, { cwd: worktreePath, env, stdio: 'inherit' });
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

module.exports = { workOn, parseDeliveryYml, slugify, branchMatcher };
