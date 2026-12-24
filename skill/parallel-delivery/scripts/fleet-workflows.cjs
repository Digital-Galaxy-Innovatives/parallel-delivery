'use strict';
// Installs or updates the fleet workflow templates in a project's .github/workflows/.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const settings = require('./fleet/settings.cjs');
const { run } = require('./fleet/github.cjs');

const TEMPLATES_DIR = path.resolve(__dirname, '../templates/workflows');
const FINGERPRINT_PREFIX = '# fleet-workflow-sha256: ';
const FINGERPRINT_RE = /^# fleet-workflow-sha256: ([0-9a-f]{64})$/;
const ALLOWED_INTERVALS = [5, 10, 15, 20, 30, 60];
const DEFAULT_INTERVAL = 15;
const DEFAULT_TIMEOUT = 120;
const MIN_TIMEOUT = 10;
const MAX_TIMEOUT = 1440;
const BRANCH_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;

const CHECK_TEMPLATE = 'fleet-check.yml';
const ALLOWED_CHECK_MODES = ['', 'fleet', 'own'];
const EVENT_NAME_RE = /^[A-Za-z_][A-Za-z0-9_-]*$/;

const USAGE = 'Usage: node fleet-workflows.cjs <project folder> [--public-repository-is-safe]\n';
const HELP = [
  USAGE.trimEnd(),
  '',
  'Installs or updates the fleet workflow templates in <project folder>/.github/workflows/',
  'when delivery.yml has fleet: on.',
  '',
  'Options:',
  '  --public-repository-is-safe  Install even if the repository is public or its visibility',
  '                               cannot be checked. This covers fleet-check.yml too.',
  '  -h, --help                   Show this help text and exit.',
  '',
  'How fleet-check.yml is decided (optional fleet_check_workflow line in delivery.yml):',
  '  fleet  Write fleet-check.yml.',
  '  own    Do not write fleet-check.yml.',
  '  empty  Look at every .yml and .yaml file in .github/workflows/ except fleet-*.yml.',
  '         - If none starts on push or pull_request, write fleet-check.yml.',
  '         - If one starts on push or pull_request and holds check_command from delivery.yml,',
  '           skip fleet-check.yml and name that file.',
  '         - If one starts on push or pull_request and none holds check_command, or a file\'s',
  '           events cannot be read, stop with exit 1 before writing anything, name the files,',
  '           and ask you to set fleet_check_workflow: own or fleet in delivery.yml.',
  '',
  'If fleet-check.yml is skipped or set to own and an older fleet-check.yml is already there,',
  'it is left alone with a warning that both would run and how to remove it.',
  '',
].join('\n');

const toLf = (text) => String(text).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
const sha256 = (text) => crypto.createHash('sha256').update(text, 'utf8').digest('hex');

// Reads the raw string value of a top-level key the same way settings.cjs does.
function rawKey(text, key) {
  const line = String(text).split(/\r?\n/).find((l) => l.startsWith(`${key}:`));
  if (line === undefined) return '';
  return line.slice(key.length + 1).trimStart().replace(/^#.*$/, '').replace(/\s+#.*$/, '').trimEnd();
}

function validBranch(name) {
  if (!name || !BRANCH_RE.test(name)) return false;
  if (name.includes('..') || name.includes('//') || name.includes('/.') || name.includes('.lock/')) return false;
  if (name.endsWith('/') || name.endsWith('.') || name.endsWith('.lock')) return false;
  return true;
}

function parseIntSetting(raw, name, fallback) {
  if (!raw) return fallback;
  if (!/^\d+$/.test(raw)) throw new Error(`Invalid ${name} in delivery.yml: '${raw}'.`);
  return Number(raw);
}

function readConfig(rawText) {
  const text = rawText.replace(/^\uFEFF/, '');
  const cfg = settings.parse(text);
  if (cfg.fleet !== 'on') return { fleet: cfg.fleet };

  if (!validBranch(cfg.working_branch)) {
    throw new Error(`Invalid or missing working_branch in delivery.yml: '${cfg.working_branch}'.`);
  }

  const superviseEvery = parseIntSetting(rawKey(text, 'fleet_supervise_every_minutes'), 'fleet_supervise_every_minutes', DEFAULT_INTERVAL);
  if (!ALLOWED_INTERVALS.includes(superviseEvery)) {
    throw new Error(`Invalid fleet_supervise_every_minutes in delivery.yml: '${superviseEvery}'. Use one of ${ALLOWED_INTERVALS.join(', ')}.`);
  }

  const jobTimeout = parseIntSetting(rawKey(text, 'fleet_job_timeout_minutes'), 'fleet_job_timeout_minutes', DEFAULT_TIMEOUT);
  if (jobTimeout < MIN_TIMEOUT || jobTimeout > MAX_TIMEOUT) {
    throw new Error(`Invalid fleet_job_timeout_minutes in delivery.yml: '${jobTimeout}'. Use ${MIN_TIMEOUT} to ${MAX_TIMEOUT}.`);
  }

  const checkWorkflow = rawKey(text, 'fleet_check_workflow');
  if (!ALLOWED_CHECK_MODES.includes(checkWorkflow)) {
    throw new Error(`Invalid fleet_check_workflow in delivery.yml: '${checkWorkflow}'. Use fleet, own, or leave empty.`);
  }

  const checkCommand = rawKey(text, 'check_command');
  return { fleet: 'on', workingBranch: cfg.working_branch, superviseEvery, jobTimeout, checkWorkflow, checkCommand };
}

function stripYamlComment(line) {
  let quote = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote === "'") {
      if (ch === "'" && line[i + 1] === "'") { i++; continue; }
      if (ch === "'") quote = null;
    } else if (quote === '"') {
      if (ch === '\\') { i++; continue; }
      if (ch === '"') quote = null;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (ch === '#' && (i === 0 || /\s/.test(line[i - 1]))) {
      return line.slice(0, i).trimEnd();
    }
  }
  return line.trimEnd();
}

function splitColon(text) {
  let quote = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote === "'") {
      if (ch === "'" && text[i + 1] === "'") { i++; continue; }
      if (ch === "'") quote = null;
    } else if (quote === '"') {
      if (ch === '\\') { i++; continue; }
      if (ch === '"') quote = null;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (ch === ':' && (i + 1 === text.length || /\s/.test(text[i + 1]))) {
      return [text.slice(0, i).trim(), text.slice(i + 1).trim()];
    }
  }
  return null;
}

function unquoteScalar(raw) {
  const s = raw.trim();
  if (!s) return null;
  if (s.startsWith("'")) {
    if (!s.endsWith("'") || s.length < 2) return null;
    return s.slice(1, -1).replace(/''/g, "'");
  }
  if (s.startsWith('"')) {
    if (!s.endsWith('"') || s.length < 2) return null;
    try { return JSON.parse(s); } catch { return null; }
  }
  if (/^[&*!|>{[\]]/.test(s)) return null;
  return s;
}

function splitTopLevelCommas(inner) {
  const parts = [];
  let start = 0;
  let depth = 0;
  let quote = null;
  for (let i = 0; i <= inner.length; i++) {
    const ch = inner[i];
    if (quote === "'") {
      if (ch === "'" && inner[i + 1] === "'") { i++; continue; }
      if (ch === "'") quote = null;
    } else if (quote === '"') {
      if (ch === '\\') { i++; continue; }
      if (ch === '"') quote = null;
    } else if (i === inner.length || (ch === ',' && !quote && depth === 0)) {
      const part = inner.slice(start, i).trim();
      if (part) parts.push(part);
      start = i + 1;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (ch === '[' || ch === '{') {
      depth++;
    } else if (ch === ']' || ch === '}') {
      depth--;
      if (depth < 0) return null;
    }
  }
  if (quote || depth !== 0) return null;
  return parts;
}

function collectFlow(rawLines, startIdx, initialText, open, close) {
  let buf = '';
  for (let i = startIdx; i < rawLines.length; i++) {
    const chunk = i === startIdx ? initialText : stripYamlComment(rawLines[i]);
    if (!chunk) continue;
    buf = buf ? `${buf} ${chunk.trim()}` : chunk.trim();
    let depth = 0;
    let quote = null;
    for (let j = 0; j < buf.length; j++) {
      const ch = buf[j];
      if (quote === "'") {
        if (ch === "'" && buf[j + 1] === "'") { j++; continue; }
        if (ch === "'") quote = null;
      } else if (quote === '"') {
        if (ch === '\\') { j++; continue; }
        if (ch === '"') quote = null;
      } else if (ch === "'" || ch === '"') {
        quote = ch;
      } else if (ch === open) {
        depth++;
      } else if (ch === close) {
        depth--;
        if (depth === 0) {
          return buf.slice(j + 1).trim() === '' ? buf : null;
        }
      }
    }
    if (quote) return null;
  }
  return null;
}

// Reads trigger event names from a workflow's top-level on: ("on":, 'on':) in scalar, list, or mapping form.
function parseWorkflowEvents(content) {
  const text = toLf(content).replace(/^\uFEFF/, '');
  const rawLines = text.split('\n');
  let onIdx = -1;
  let onVal = '';

  for (let i = 0; i < rawLines.length; i++) {
    const raw = rawLines[i];
    if (/^\s*#/.test(raw) || /^\s*$/.test(raw)) continue;
    if (raw.startsWith('\t')) return null;
    const indent = /^( *)/.exec(raw)[1].length;
    if (indent !== 0) continue;
    const clean = stripYamlComment(raw);
    if (!clean || clean === '---') continue;
    if (clean === '...') break;
    const pair = splitColon(clean);
    if (!pair) continue;
    if (unquoteScalar(pair[0]) === 'on') {
      if (onIdx !== -1) return null;
      onIdx = i;
      onVal = pair[1];
    }
  }

  if (onIdx === -1) return null;

  if (onVal) {
    if (onVal.startsWith('[') || onVal.startsWith('{')) {
      const open = onVal[0];
      const close = open === '[' ? ']' : '}';
      const flow = collectFlow(rawLines, onIdx, onVal, open, close);
      if (!flow) return null;
      const inner = flow.slice(1, -1).trim();
      if (!inner) return null;
      const parts = splitTopLevelCommas(inner);
      if (!parts || parts.length === 0) return null;
      const events = [];
      for (const part of parts) {
        let name;
        if (open === '[') {
          name = unquoteScalar(part);
        } else {
          const pair = splitColon(part);
          if (!pair) return null;
          name = unquoteScalar(pair[0]);
        }
        if (!name || !EVENT_NAME_RE.test(name)) return null;
        events.push(name);
      }
      return events;
    }
    const single = unquoteScalar(onVal);
    if (!single || !EVENT_NAME_RE.test(single)) return null;
    return [single];
  }

  const blockLines = [];
  for (let i = onIdx + 1; i < rawLines.length; i++) {
    const raw = rawLines[i];
    if (/^\s*#/.test(raw) || /^\s*$/.test(raw)) continue;
    const indent = /^( *)/.exec(raw)[1].length;
    if (raw[indent] === '\t') return null;
    const clean = stripYamlComment(raw.slice(indent));
    if (!clean) continue;
    if (indent === 0) break;
    blockLines.push({ indent, text: clean });
  }
  if (blockLines.length === 0) return null;

  const childIndent = blockLines[0].indent;
  const isSeq = blockLines[0].text.startsWith('- ') || blockLines[0].text === '-';
  const events = [];
  for (const line of blockLines) {
    if (line.indent < childIndent) return null;
    if (line.indent > childIndent) continue;
    if (isSeq) {
      if (!line.text.startsWith('- ')) return null;
      const name = unquoteScalar(line.text.slice(2));
      if (!name || !EVENT_NAME_RE.test(name)) return null;
      events.push(name);
    } else {
      if (line.text.startsWith('- ')) return null;
      const pair = splitColon(line.text);
      if (!pair) return null;
      const name = unquoteScalar(pair[0]);
      if (!name || !EVENT_NAME_RE.test(name)) return null;
      events.push(name);
    }
  }
  return events.length > 0 ? events : null;
}

function fileHoldsCheckCommand(content, checkCommand) {
  if (!checkCommand) return false;
  for (const raw of toLf(content).split('\n')) {
    const clean = stripYamlComment(raw);
    if (clean && clean.includes(checkCommand)) return true;
  }
  return false;
}

function decideCheckWorkflow(workflowsDir, cfg) {
  if (cfg.checkWorkflow === 'fleet') return { includeCheck: true, message: null, reason: null };
  if (cfg.checkWorkflow === 'own') {
    return {
      includeCheck: false,
      message: `Skipped ${CHECK_TEMPLATE} because fleet_check_workflow is own.`,
      reason: 'fleet_check_workflow is own',
    };
  }

  let names = [];
  try {
    names = fs.readdirSync(workflowsDir)
      .filter((f) => /\.(yml|yaml)$/i.test(f) && !/^fleet-.*\.yml$/i.test(f))
      .sort();
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }

  const unreadable = [];
  const triggers = [];
  const matches = [];
  for (const name of names) {
    const full = path.join(workflowsDir, name);
    const st = lstatOrNull(full);
    if (!st || st.isSymbolicLink() || !st.isFile()) {
      unreadable.push(name);
      continue;
    }
    let content;
    try {
      content = fs.readFileSync(full, 'utf8');
    } catch {
      unreadable.push(name);
      continue;
    }
    const events = parseWorkflowEvents(content);
    if (!events) {
      unreadable.push(name);
      continue;
    }
    if (events.includes('push') || events.includes('pull_request')) {
      triggers.push(name);
      if (fileHoldsCheckCommand(content, cfg.checkCommand)) matches.push(name);
    }
  }

  if (unreadable.length > 0) {
    throw new Error(
      `Could not read events from workflow file(s): ${unreadable.join(', ')}. ` +
      'Cannot tell whether to install fleet-check.yml; set fleet_check_workflow: own or fleet in delivery.yml.',
    );
  }
  if (matches.length > 0) {
    return {
      includeCheck: false,
      message: `Skipped ${CHECK_TEMPLATE}: project check workflow found in ${matches.join(', ')}.`,
      reason: `the project already has a check workflow (${matches.join(', ')})`,
    };
  }
  if (triggers.length > 0) {
    throw new Error(
      `Found push/pull_request workflow(s) without check_command from delivery.yml: ${triggers.join(', ')}. ` +
      'Cannot tell whether to install fleet-check.yml; set fleet_check_workflow: own or fleet in delivery.yml.',
    );
  }
  return { includeCheck: true, message: null, reason: null };
}

function loadTemplates() {
  return fs.readdirSync(TEMPLATES_DIR)
    .filter((name) => name.endsWith('.yml'))
    .sort()
    .map((name) => ({ name, raw: fs.readFileSync(path.join(TEMPLATES_DIR, name), 'utf8') }));
}

function renderTemplate(raw, { workingBranch, superviseEvery, jobTimeout }) {
  const cron = superviseEvery === 60 ? '0 * * * *' : `*/${superviseEvery} * * * *`;
  const body = toLf(raw)
    .replaceAll('__FLEET_WORKING_BRANCH__', workingBranch)
    .replaceAll('__FLEET_SUPERVISE_CRON__', cron)
    .replaceAll('__FLEET_JOB_TIMEOUT_MINUTES__', String(jobTimeout));
  return `${FINGERPRINT_PREFIX}${sha256(body)}\n${body}`;
}

function isUnmodified(content) {
  const normalized = toLf(content);
  const nl = normalized.indexOf('\n');
  if (nl < 0) return false;
  const match = FINGERPRINT_RE.exec(normalized.slice(0, nl));
  if (!match) return false;
  return sha256(normalized.slice(nl + 1)) === match[1];
}

function lstatOrNull(target) {
  try {
    return fs.lstatSync(target);
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
}

function checkDir(target) {
  const st = lstatOrNull(target);
  if (!st) return;
  if (st.isSymbolicLink()) throw new Error(`Refusing to write through a symbolic link: ${target}`);
  if (!st.isDirectory()) throw new Error(`Expected a folder at ${target}.`);
}

function checkFile(target) {
  const st = lstatOrNull(target);
  if (!st) return null;
  if (st.isSymbolicLink()) throw new Error(`Refusing to write through a symbolic link: ${target}`);
  if (!st.isFile()) throw new Error(`Expected a regular file at ${target}.`);
  return st;
}

function existingFleetWorkflows(projectDir, templates) {
  const dir = path.join(projectDir, '.github', 'workflows');
  return templates.map((t) => t.name).filter((name) => lstatOrNull(path.join(dir, name)) !== null);
}

function readVisibility(projectDir) {
  const r = run('gh', ['repo', 'view', '--json', 'visibility'], { cwd: projectDir, timeout: 30000 });
  if (r.code !== 0) return null;
  try {
    const data = JSON.parse(r.stdout || 'null');
    return typeof data?.visibility === 'string' ? data.visibility.toUpperCase() : null;
  } catch {
    return null;
  }
}

function parseArgs(args) {
  let projectDir = null;
  let publicSafe = false;
  for (const arg of args) {
    if (arg === '--public-repository-is-safe') publicSafe = true;
    else if (arg.startsWith('-')) throw new Error(`Unknown option: ${arg}\n${USAGE.trimEnd()}`);
    else if (projectDir !== null) throw new Error(`Give one project folder.\n${USAGE.trimEnd()}`);
    else projectDir = arg;
  }
  if (!projectDir) throw new Error(USAGE.trimEnd());
  return { projectDir: path.resolve(projectDir), publicSafe };
}

function main(argv = process.argv.slice(2), io = { stdout: process.stdout, stderr: process.stderr }) {
  const out = (line) => io.stdout.write(`${line}\n`);
  const err = (line) => io.stderr.write(`${line}\n`);

  if (argv.includes('-h') || argv.includes('--help')) {
    io.stdout.write(HELP);
    return 0;
  }

  let opts;
  try {
    opts = parseArgs(argv);
  } catch (e) {
    err(e.message);
    return 1;
  }

  let st;
  try {
    st = fs.statSync(opts.projectDir);
  } catch {
    err(`No folder at '${opts.projectDir}'.`);
    return 1;
  }
  if (!st.isDirectory()) {
    err(`No folder at '${opts.projectDir}'.`);
    return 1;
  }

  const templates = loadTemplates();
  const deliveryPath = path.join(opts.projectDir, 'delivery.yml');
  if (!fs.existsSync(deliveryPath)) {
    const old = existingFleetWorkflows(opts.projectDir, templates);
    if (old.length) {
      err(`WARNING: fleet is not on in delivery.yml, but these fleet workflow(s) are still in .github/workflows and remain active: ${old.join(', ')}. To stop them, disable them in GitHub Actions or delete them from .github/workflows and push to the default branch.`);
    }
    return 0;
  }

  let cfg;
  try {
    cfg = readConfig(fs.readFileSync(deliveryPath, 'utf8'));
  } catch (e) {
    err(e.message);
    return 1;
  }

  if (cfg.fleet !== 'on') {
    const old = existingFleetWorkflows(opts.projectDir, templates);
    if (old.length) {
      err(`WARNING: fleet is not on in delivery.yml, but these fleet workflow(s) are still in .github/workflows and remain active: ${old.join(', ')}. To stop them, disable them in GitHub Actions or delete them from .github/workflows and push to the default branch.`);
    }
    return 0;
  }

  const visibility = readVisibility(opts.projectDir);
  if (visibility !== 'PRIVATE' && visibility !== 'INTERNAL') {
    const reason = visibility ? `visibility is ${visibility}` : 'repository visibility could not be determined';
    err(`WARNING: ${reason}. Fleet workflows run on self-hosted runners, so on a public repository anyone could run code on the owner's servers.`);
    if (!opts.publicSafe) {
      err('Refusing to install fleet workflows. Make the repository PRIVATE or INTERNAL, or pass --public-repository-is-safe if you accept that risk.');
      return 1;
    }
  }

  const githubDir = path.join(opts.projectDir, '.github');
  const workflowsDir = path.join(githubDir, 'workflows');
  const plan = [];
  let decision;
  try {
    checkDir(githubDir);
    checkDir(workflowsDir);
    decision = decideCheckWorkflow(workflowsDir, cfg);
    const selectedTemplates = decision.includeCheck
      ? templates
      : templates.filter((tpl) => tpl.name !== CHECK_TEMPLATE);
    for (const tpl of selectedTemplates) {
      const dest = path.join(workflowsDir, tpl.name);
      const tmp = path.join(workflowsDir, `${tpl.name}.${process.pid}.tmp`);
      const rendered = renderTemplate(tpl.raw, cfg);
      const existingStat = checkFile(dest);
      checkFile(tmp);
      if (!existingStat) {
        plan.push({ name: tpl.name, dest, tmp, rendered, action: 'install' });
      } else {
        const existing = fs.readFileSync(dest, 'utf8');
        if (!isUnmodified(existing)) {
          plan.push({ name: tpl.name, dest, tmp, rendered, action: 'changed' });
        } else if (toLf(existing) === rendered) {
          plan.push({ name: tpl.name, dest, tmp, rendered, action: 'keep' });
        } else {
          plan.push({ name: tpl.name, dest, tmp, rendered, action: 'update' });
        }
      }
    }
  } catch (e) {
    err(e.message);
    return 1;
  }

  const needsWrite = plan.some((item) => item.action === 'install' || item.action === 'update');
  if (needsWrite) fs.mkdirSync(workflowsDir, { recursive: true });

  for (const item of plan) {
    if (item.action === 'keep') {
      out(`Kept ${item.name}`);
    } else if (item.action === 'changed') {
      err(`WARNING: ${item.name} was changed by the project or has no fingerprint, so it was left alone. To take the new one, delete .github/workflows/${item.name} and run the installer again.`);
    } else {
      try {
        fs.writeFileSync(item.tmp, item.rendered, 'utf8');
        fs.renameSync(item.tmp, item.dest);
      } catch (e) {
        try { fs.rmSync(item.tmp, { force: true }); } catch { /* ignore cleanup error */ }
        err(`Could not write ${item.name}: ${e.message}`);
        return 1;
      }
      out(`${item.action === 'install' ? 'Installed' : 'Updated'} ${item.name}`);
    }
  }

  if (decision.message) {
    out(decision.message);
    if (lstatOrNull(path.join(workflowsDir, CHECK_TEMPLATE)) !== null) {
      err(`WARNING: ${CHECK_TEMPLATE} is already in .github/workflows, but ${decision.reason}, so both workflows would run. It was left alone; to remove it, disable it in GitHub Actions or delete .github/workflows/${CHECK_TEMPLATE} and push to the default branch.`);
    }
  }

  out('Note: the fleet workflows start only once they are on the repository\'s default branch, which GitHub requires for the timer and for starting by hand.');
  return 0;
}

if (require.main === module) {
  process.exitCode = main();
}

module.exports = { main, readConfig, renderTemplate, isUnmodified, validBranch, parseWorkflowEvents };
