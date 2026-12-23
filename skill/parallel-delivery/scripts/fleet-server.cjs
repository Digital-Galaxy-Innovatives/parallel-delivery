'use strict';
// Checks a work server and prints setup commands for an administrator. Changes nothing itself.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const GB = 1024 ** 3;
const DEFAULT_AGENTS = ['claude', 'codex', 'agy'];
const NAME_RE = /^[a-z_][a-z0-9_-]{0,31}$/;
const SERVER_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
const TOOL_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const REPO_SEG_RE = /^[A-Za-z0-9_.-]+$/;
const DIR_RE = /^\/[A-Za-z0-9._/-]+$/;
const NUMBER_RE = /^[1-9][0-9]*$/;
const DEFAULT_COMMON_GROUP = 'fleet-common';
const ALLOWED_DIR_ROOTS = ['/srv/', '/opt/', '/mnt/', '/data/'];
const REFUSED_GROUPS = new Set([
  'root', 'sudo', 'admin', 'adm', 'wheel',
  'docker', 'podman', 'lxd', 'incus',
  'libvirt', 'kvm', 'disk', 'shadow', 'systemd-journal',
]);

function usage() {
  return [
    'Usage: node fleet-server.cjs <command> [options]',
    '',
    'Commands (read-only: prints commands for the administrator, changes nothing):',
    '  check [--json]',
    '  user <name>',
    '  runner --repo <owner/name> --server <name> --kind build|check|supervisor [--number <n>] [--tools a,b]',
    '  common <owner/name> [--group <group>] [--dir <folder>]',
    '',
    'There is no monitor command yet: the monitor report-only mode (piece D) does not exist yet.',
  ].join('\n') + '\n';
}

function validateUserOrGroup(value, label) {
  if (!value || !NAME_RE.test(value)) {
    throw new Error(`Invalid ${label}: ${String(value)}`);
  }
  if (label === 'group name' && REFUSED_GROUPS.has(value)) {
    throw new Error(`Refused ${label} (gives administrator or device rights): ${value}`);
  }
  return value;
}

function validateServer(value) {
  if (!value || !SERVER_RE.test(value)) {
    throw new Error(`Invalid server name: ${String(value)}`);
  }
  return value;
}

function validateTool(value) {
  if (!value || !TOOL_RE.test(value)) {
    throw new Error(`Invalid tool name: ${String(value)}`);
  }
  return value;
}

function validateNumber(value) {
  if (!value || !NUMBER_RE.test(String(value))) {
    throw new Error(`Invalid runner number (expected positive integer): ${String(value)}`);
  }
  return String(value);
}

function validateRepo(value) {
  if (!value || typeof value !== 'string') {
    throw new Error(`Invalid repository: ${String(value)}`);
  }
  const parts = value.split('/');
  if (parts.length !== 2) {
    throw new Error(`Invalid repository (expected owner/name): ${value}`);
  }
  for (const seg of parts) {
    if (!REPO_SEG_RE.test(seg) || seg === '.' || seg === '..' || seg.includes('..') || seg.startsWith('-')) {
      throw new Error(`Invalid repository: ${value}`);
    }
  }
  const [owner, rawName] = parts;
  const repoName = rawName.endsWith('.git') ? rawName.slice(0, -4) : rawName;
  if (!repoName || repoName === '.' || repoName === '..') {
    throw new Error(`Invalid repository (empty name): ${value}`);
  }
  return `${owner}/${repoName}`;
}

function validateDir(value) {
  if (!value || !DIR_RE.test(value)) {
    throw new Error(`Invalid directory path: ${String(value)}`);
  }
  const segments = value.split('/');
  if (value.includes('//') || segments.includes('.') || segments.includes('..')) {
    throw new Error(`Invalid directory path: ${value}`);
  }
  const normalized = value.length > 1 && value.endsWith('/') ? value.slice(0, -1) : value;
  if (!ALLOWED_DIR_ROOTS.some((root) => normalized.startsWith(root) && normalized.length > root.length)) {
    throw new Error(`Invalid directory path (must be below /srv, /opt, /mnt or /data): ${value}`);
  }
  return normalized;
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

function suggestBuildRunners(totalMemBytes, cpuCount) {
  const memGb = totalMemBytes / GB;
  const byMem = Math.floor((memGb - 2) / 4);
  const byCpu = Math.floor(cpuCount / 2);
  return Math.max(1, Math.min(byMem, byCpu));
}

function readAgentToolsFromDelivery(cwd) {
  let dir = path.resolve(cwd);
  let deliveryPath = null;
  for (;;) {
    const candidate = path.join(dir, 'delivery.yml');
    if (fs.existsSync(candidate)) {
      deliveryPath = candidate;
      break;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  if (!deliveryPath) return DEFAULT_AGENTS;
  const text = fs.readFileSync(deliveryPath, 'utf8').replace(/\r\n/g, '\n');
  for (const line of text.split('\n')) {
    const m = /^agents:\s*(.*)$/.exec(line);
    if (!m) continue;
    const cleaned = m[1].replace(/\s+#.*$/, '').replace(/^#.*$/, '').trim();
    if (!cleaned) return DEFAULT_AGENTS;
    const tools = cleaned
      .split(/[,\s]+/)
      .map((entry) => entry.replace(/^['"]|['"]$/g, '').split(':')[0].trim())
      .filter((t) => t && TOOL_RE.test(t));
    if (tools.length === 0) return DEFAULT_AGENTS;
    return [...new Set(tools)];
  }
  return DEFAULT_AGENTS;
}

function defaultRun(cmd, args, opts) {
  return spawnSync(cmd, args, { encoding: 'utf8', shell: false, timeout: 15000, ...opts });
}

function defaultFreeDiskBytes(dir) {
  const stats = fs.statfsSync(dir);
  return stats.bavail * stats.bsize;
}

function formatGb(bytes) {
  return (bytes / GB).toFixed(1);
}

function checkServer(args, deps) {
  let asJson = false;
  for (const arg of args) {
    if (arg === '--json') asJson = true;
    else throw new Error(`Unknown option for check: ${arg}`);
  }

  const platform = deps.platform ?? process.platform;
  const nodeVersion = deps.nodeVersion ?? process.versions.node;
  const username = deps.username ?? (() => {
    try { return os.userInfo().username; } catch { return ''; }
  })();
  const totalMemBytes = deps.totalMemBytes ?? os.totalmem();
  const cpuCount = deps.cpuCount ?? os.cpus().length;
  const cwd = deps.cwd ?? process.cwd();
  const run = deps.run ?? defaultRun;
  const env = deps.env ?? process.env;

  const checks = [];
  const add = (status, name, message, fix = null) => {
    checks.push({ status, name, message, fix });
  };

  // Platform
  if (platform === 'linux') {
    add('OK', 'platform', 'Linux');
  } else {
    add('WARN', 'platform', `running on ${platform}; work servers are Linux`, 'run work servers on Linux');
  }

  // git
  const gitRes = run('git', ['--version'], { env });
  if (!gitRes.error && gitRes.status === 0) {
    add('OK', 'git', gitRes.stdout.trim() || 'installed');
  } else {
    add('FAIL', 'git', 'git is not installed', 'sudo apt install git');
  }

  // gh (installed and signed in)
  const ghRes = run('gh', ['--version'], { env });
  if (ghRes.error || ghRes.status !== 0) {
    add('FAIL', 'gh', 'gh is not installed', 'install the GitHub CLI, then run gh auth login');
  } else {
    const authRes = run('gh', ['auth', 'status'], { env });
    if (!authRes.error && authRes.status === 0) {
      add('OK', 'gh', (ghRes.stdout.split(/\r?\n/)[0] || 'installed').trim() + ', signed in');
    } else {
      add('FAIL', 'gh', 'gh is installed but not signed in', 'gh auth login');
    }
  }

  // Node 22 or later
  const nodeMajor = Number(String(nodeVersion).split('.')[0]);
  if (Number.isFinite(nodeMajor) && nodeMajor >= 22) {
    add('OK', 'node', `v${nodeVersion}`);
  } else {
    add('FAIL', 'node', `v${nodeVersion} is older than Node 22`, 'install Node 22 or later');
  }

  // tmux
  const tmuxRes = run('tmux', ['-V'], { env });
  if (!tmuxRes.error && tmuxRes.status === 0) {
    const tmuxOut = (tmuxRes.stdout || tmuxRes.stderr || '').trim();
    const ver = parseTmuxVersion(tmuxOut);
    if (ver && !isTmuxAtLeast(ver, 3, 2)) {
      add('WARN', 'tmux', `${tmuxOut} is older than 3.2 (--attach needs 3.2 for new-session -e)`, 'install tmux 3.2 or later');
    } else {
      add('OK', 'tmux', tmuxOut || 'installed');
    }
  } else {
    add('FAIL', 'tmux', 'tmux is not installed', 'sudo apt install tmux');
  }

  // Agent tools
  const agentTools = readAgentToolsFromDelivery(cwd);
  for (const tool of agentTools) {
    const res = run(tool, ['--version'], { env });
    if (!res.error && res.status === 0) {
      add('OK', `agent:${tool}`, (res.stdout.split(/\r?\n/)[0] || 'installed').trim());
    } else {
      add('WARN', `agent:${tool}`, `${tool} is not installed`, `install ${tool} and sign in`);
    }
  }

  // Free disk
  let freeDiskBytes = deps.freeDiskBytes;
  if (freeDiskBytes === undefined) {
    try {
      freeDiskBytes = defaultFreeDiskBytes(cwd);
    } catch {
      freeDiskBytes = null;
    }
  }
  if (freeDiskBytes === null) {
    add('WARN', 'disk', 'could not read free disk space', 'check disk usage with df -h');
  } else if (freeDiskBytes < 5 * GB) {
    add('FAIL', 'disk', `${formatGb(freeDiskBytes)} GB free`, 'free disk space or expand the volume');
  } else if (freeDiskBytes < 20 * GB) {
    add('WARN', 'disk', `${formatGb(freeDiskBytes)} GB free`, 'consider freeing space before running many worktrees');
  } else {
    add('OK', 'disk', `${formatGb(freeDiskBytes)} GB free`);
  }

  // Memory, processors, suggested build runners
  const suggestedRunners = suggestBuildRunners(totalMemBytes, cpuCount);
  add(
    'OK',
    'capacity',
    `${formatGb(totalMemBytes)} GB memory, ${cpuCount} processors, suggested build runners: ${suggestedRunners}`,
  );

  // Linger (Linux only)
  const lingerUser = username && NAME_RE.test(username) ? username : '<user>';
  if (platform !== 'linux') {
    add('WARN', 'linger', 'linger check applies only on Linux', `on a Linux server run: sudo loginctl enable-linger ${lingerUser}`);
  } else {
    const lingerRes = run('loginctl', ['show-user', lingerUser, '--property=Linger'], { env });
    if (!lingerRes.error && lingerRes.status === 0 && /Linger=yes/.test(lingerRes.stdout)) {
      add('OK', 'linger', `processes survive log-out for ${lingerUser}`);
    } else if (!lingerRes.error && lingerRes.status === 0 && /Linger=no/.test(lingerRes.stdout)) {
      add('FAIL', 'linger', `processes do not survive log-out for ${lingerUser}`, `sudo loginctl enable-linger ${lingerUser}`);
    } else {
      add('WARN', 'linger', `could not verify linger for ${lingerUser}`, `sudo loginctl enable-linger ${lingerUser}`);
    }
  }

  const ok = !checks.some((c) => c.status === 'FAIL');
  if (asJson) {
    deps.stdout.write(JSON.stringify({ ok, suggestedRunners, checks }, null, 2) + '\n');
  } else {
    for (const c of checks) {
      deps.stdout.write(`${c.status.padEnd(4)} ${c.name}: ${c.message}\n`);
      if (c.fix) deps.stdout.write(`       fix: ${c.fix}\n`);
    }
  }
  return ok ? 0 : 1;
}

function userCommands(args, stdout) {
  if (args.length !== 1) {
    throw new Error('Usage: node fleet-server.cjs user <name>');
  }
  const name = validateUserOrGroup(args[0], 'user name');
  const lines = [
    `# Commands for the administrator (not run). Creates ${name} with no sudo, docker or podman rights.`,
    `# Does nothing if ${name} already exists. To add a second key later:`,
    `#   sudo tee -a /home/${name}/.ssh/authorized_keys < <path-to-second-key-file> >/dev/null`,
    `(`,
    `  set -e`,
    `  # Replace <path-to-public-key-file> with the user's SSH public key file:`,
    `  KEY_FILE='<path-to-public-key-file>'`,
    `  if id -u ${name} >/dev/null 2>&1; then`,
    `    echo "User ${name} already exists; nothing done."`,
    `  elif ! test -r "$KEY_FILE"; then`,
    `    echo "Cannot read public key file $KEY_FILE; nothing done." >&2`,
    `    exit 1`,
    `  else`,
    `    sudo useradd --create-home --shell /bin/bash ${name}`,
    `    sudo chmod 700 /home/${name}`,
    `    sudo install -d -m 700 -o ${name} -g ${name} /home/${name}/.ssh`,
    `    sudo test -e /home/${name}/.ssh/authorized_keys || sudo install -m 600 -o ${name} -g ${name} "$KEY_FILE" /home/${name}/.ssh/authorized_keys`,
    `    sudo loginctl enable-linger ${name}`,
    `  fi`,
    `)`,
  ];
  stdout.write(lines.join('\n') + '\n');
  return 0;
}

function runnerCommands(args, stdout) {
  let repo = null;
  let server = null;
  let kind = null;
  let number = '1';
  let toolsRaw = null;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--repo' || arg === '--server' || arg === '--kind' || arg === '--number' || arg === '--tools') {
      const value = args[i + 1];
      if (!value || value.startsWith('--')) throw new Error(`Missing value for ${arg}.`);
      if (arg === '--repo') repo = value;
      else if (arg === '--server') server = value;
      else if (arg === '--kind') kind = value;
      else if (arg === '--number') number = value;
      else if (arg === '--tools') toolsRaw = value;
      i += 1;
    } else {
      throw new Error(`Unknown option for runner: ${arg}`);
    }
  }

  if (!repo || !server || !kind) {
    throw new Error('Usage: node fleet-server.cjs runner --repo <owner/name> --server <name> --kind build|check|supervisor [--number <n>] [--tools a,b]');
  }

  const validRepo = validateRepo(repo);
  const validServer = validateServer(server);
  const validNumber = validateNumber(number);
  if (kind !== 'build' && kind !== 'check' && kind !== 'supervisor') {
    throw new Error(`Invalid runner kind (expected build, check or supervisor): ${kind}`);
  }
  if (toolsRaw !== null && kind !== 'build') {
    throw new Error(`--tools is only allowed with --kind build, not --kind ${kind}.`);
  }

  const tools = toolsRaw
    ? [...new Set(toolsRaw.split(',').map((t) => validateTool(t.trim())))]
    : [];

  let labels;
  if (kind === 'build') {
    labels = ['fleet', `server-${validServer}`, ...tools.map((t) => `agent-${t}`)];
  } else if (kind === 'check') {
    labels = ['fleet', `server-${validServer}`, 'fleet-check'];
  } else {
    labels = ['supervisor'];
  }

  const [owner, repoName] = validRepo.split('/');
  const runnerName = `${validServer}-${owner}-${repoName}-${kind}-${validNumber}`.toLowerCase();
  if (runnerName.length > 64) {
    throw new Error(`Runner name is ${runnerName.length} characters (maximum 64): ${runnerName}`);
  }
  const runnerDir = `/home/fleet/actions-runner-${runnerName}`;
  const tokenUrl = `https://github.com/${validRepo}/settings/actions/runners/new`;

  const lines = [
    `# WARNING: ${validRepo} MUST be private. Self-hosted runners execute workflow and pull-request code; on a public repository anyone could run arbitrary code on this server.`,
    '',
    `# Get <RUNNER_REGISTRATION_TOKEN>, <RUNNER_ARCHIVE_URL> and <RUNNER_ARCHIVE_SHA256> in GitHub at:`,
    `#   ${tokenUrl}`,
    `# (Repository Settings -> Actions -> Runners -> New self-hosted runner)`,
    `# Run as an administrator after creating the fleet user.`,
    `# Note: sudo may write the registration token to the server's log; it is short-lived.`,
  ];
  if (kind === 'build' && tools.length === 0) {
    lines.push('# Note: no --tools given, so no agent label is set.');
  }
  lines.push(
    `sudo -u fleet -H bash -c 'mkdir -p ${runnerDir} && cd ${runnerDir} && curl -fsSL -o actions-runner.tar.gz <RUNNER_ARCHIVE_URL> && echo "<RUNNER_ARCHIVE_SHA256>  actions-runner.tar.gz" | sha256sum -c - && tar xzf actions-runner.tar.gz && rm -f actions-runner.tar.gz'`,
    `sudo -u fleet -H bash -c 'cd ${runnerDir} && ./config.sh --url https://github.com/${validRepo} --token <RUNNER_REGISTRATION_TOKEN> --name ${runnerName} --labels ${labels.join(',')} --no-default-labels --unattended'`,
    `sudo bash -c 'cd ${runnerDir} && ./svc.sh install fleet && ./svc.sh start'`,
  );
  stdout.write(lines.join('\n') + '\n');
  return 0;
}

function commonCommands(args, stdout) {
  let repo = null;
  let group = DEFAULT_COMMON_GROUP;
  let dir = '/srv/fleet';

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--group' || arg === '--dir') {
      const value = args[i + 1];
      if (!value || value.startsWith('--')) throw new Error(`Missing value for ${arg}.`);
      if (arg === '--group') group = value;
      else dir = value;
      i += 1;
    } else if (arg.startsWith('-')) {
      throw new Error(`Unknown option for common: ${arg}`);
    } else if (repo === null) {
      repo = arg;
    } else {
      throw new Error(`Unexpected argument for common: ${arg}`);
    }
  }

  if (!repo) {
    throw new Error('Usage: node fleet-server.cjs common <owner/name> [--group <group>] [--dir <folder>]');
  }

  const validRepo = validateRepo(repo);
  const validGroup = validateUserOrGroup(group, 'group name');
  const validDir = validateDir(dir);
  const repoName = validRepo.split('/')[1];
  const repoPath = `${validDir}/${repoName}.git`;

  const lines = [
    `# Commands for the administrator (not run). Creates a shared bare repository at ${repoPath}.`,
    `sudo groupadd -f ${validGroup}`,
    `# Every administrator who runs these lines must be a member of ${validGroup} first (and sign in again).`,
    `# Add each person who shares the repository: sudo usermod -aG ${validGroup} <user>`,
    `test -d ${validDir} || sudo install -d -m 3770 -o "$(id -un)" -g ${validGroup} ${validDir}`,
    `test -d ${repoPath} || git clone --bare -c core.sharedRepository=group git@github.com:${validRepo}.git ${repoPath}`,
    `git -C ${repoPath} config core.sharedRepository group`,
    `git -C ${repoPath} config remote.origin.fetch "+refs/heads/*:refs/remotes/origin/*"`,
    `sudo chgrp -R ${validGroup} ${repoPath}`,
    `sudo chmod -R g+rwX,o-rwx ${repoPath}`,
    `sudo find ${repoPath} -type d -exec chmod g+s {} +`,
    `# Git needs safe.directory because the people using this repository do not own it.`,
    `git config --system --get-all safe.directory | grep -qxF ${repoPath} || sudo git config --system --add safe.directory ${repoPath}`,
  ];
  stdout.write(lines.join('\n') + '\n');
  return 0;
}

function fleetServer(argv = process.argv.slice(2), deps = {}) {
  const stdout = deps.stdout ?? process.stdout;
  const stderr = deps.stderr ?? process.stderr;
  const fail = (msg) => {
    stderr.write(`${msg}\n`);
    return 1;
  };

  if (argv.length === 0 || argv[0] === '-h' || argv[0] === '--help') {
    stdout.write(usage());
    return argv.length === 0 ? 1 : 0;
  }

  const [cmd, ...rest] = argv;
  try {
    if (cmd === 'check') return checkServer(rest, { ...deps, stdout, stderr });
    if (cmd === 'user') return userCommands(rest, stdout);
    if (cmd === 'runner') return runnerCommands(rest, stdout);
    if (cmd === 'common') return commonCommands(rest, stdout);
    if (cmd === 'monitor') {
      return fail('There is no monitor command yet: the monitor report-only mode (piece D) does not exist yet.');
    }
    return fail(`Unknown command: ${cmd}\n${usage().trimEnd()}`);
  } catch (err) {
    return fail(err.message);
  }
}

if (require.main === module) {
  process.exitCode = fleetServer();
}

module.exports = { fleetServer, suggestBuildRunners, readAgentToolsFromDelivery };
