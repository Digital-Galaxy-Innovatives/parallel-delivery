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
// Every setting fleet-workflows reads.
const SETTINGS = [
  'fleet', 'working_branch', 'fleet_supervise_every_minutes',
  'fleet_job_timeout_minutes', 'fleet_check_workflow', 'check_command',
];
const ALLOWED_CHECK_MODES = ['', 'fleet', 'own'];
const EVENT_NAME_RE = /^[A-Za-z_][A-Za-z0-9_-]*$/;
const PUSH_FILTERS = new Set(['branches', 'branches-ignore', 'tags', 'tags-ignore', 'paths', 'paths-ignore']);
const PR_FILTERS = new Set([...PUSH_FILTERS, 'types']);
const BEFORE_CMD_RE = /[\s;&|(`'"]/;
const AFTER_CMD_RE = /[\s;&|)><`'"]/;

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
  '  empty  Look at every .yml and .yaml file in .github/workflows/ except the five fleet',
  '         template files (fleet-build.yml, fleet-check.yml, fleet-preflight.yml,',
  '         fleet-review.yml, fleet-supervise.yml).',
  '         - If none starts on push or pull_request, write fleet-check.yml.',
  '         - If one runs check_command as a whole command on an unlimited push or pull_request',
  '           (no branches, branches-ignore, tags, tags-ignore, paths, paths-ignore, or',
  '           pull_request types filter; branches: [\'**\'] alone counts as unlimited),',
  '           skip fleet-check.yml and name that file.',
  '         - Otherwise, if one starts on push or pull_request (including a limited or unclear',
  '           trigger), or a file\'s events cannot be read, stop with exit 1 before writing',
  '           anything, name the files, and ask you to set fleet_check_workflow: own or fleet',
  '           in delivery.yml.',
  '',
  'If fleet-check.yml is skipped or set to own and an older fleet-check.yml is already there,',
  'it is left alone with a warning that both would run and how to remove it.',
  '',
].join('\n');

const toLf = (text) => String(text).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
const sha256 = (text) => crypto.createHash('sha256').update(text, 'utf8').digest('hex');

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
  const wrong = settings.misspelt(rawText, SETTINGS);
  if (wrong.length) throw new Error(wrong.join('\n'));
  const lines = settings.linesOf(rawText);
  const setting = (key) => settings.value(lines, key);
  const fleet = setting('fleet') || 'off';
  if (fleet !== 'on') return { fleet };

  const workingBranch = setting('working_branch');
  if (!validBranch(workingBranch)) {
    throw new Error(`Invalid or missing working_branch in delivery.yml: '${workingBranch}'.`);
  }

  const superviseEvery = parseIntSetting(setting('fleet_supervise_every_minutes'), 'fleet_supervise_every_minutes', DEFAULT_INTERVAL);
  if (!ALLOWED_INTERVALS.includes(superviseEvery)) {
    throw new Error(`Invalid fleet_supervise_every_minutes in delivery.yml: '${superviseEvery}'. Use one of ${ALLOWED_INTERVALS.join(', ')}.`);
  }

  const jobTimeout = parseIntSetting(setting('fleet_job_timeout_minutes'), 'fleet_job_timeout_minutes', DEFAULT_TIMEOUT);
  if (jobTimeout < MIN_TIMEOUT || jobTimeout > MAX_TIMEOUT) {
    throw new Error(`Invalid fleet_job_timeout_minutes in delivery.yml: '${jobTimeout}'. Use ${MIN_TIMEOUT} to ${MAX_TIMEOUT}.`);
  }

  const checkWorkflow = setting('fleet_check_workflow');
  if (!ALLOWED_CHECK_MODES.includes(checkWorkflow)) {
    throw new Error(`Invalid fleet_check_workflow in delivery.yml: '${checkWorkflow}'. Use fleet, own, or leave empty.`);
  }

  const checkCommand = setting('check_command');
  return { fleet: 'on', workingBranch, superviseEvery, jobTimeout, checkWorkflow, checkCommand };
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

function parseFlowSequenceItems(lines) {
  const flow = collectFlow(lines, 0, lines[0], '[', ']');
  if (!flow) return null;
  const inner = flow.slice(1, -1).trim();
  if (!inner) return [];
  const parts = splitTopLevelCommas(inner);
  if (!parts) return null;
  const items = [];
  for (const part of parts) {
    const val = unquoteScalar(part);
    if (val === null) return null;
    items.push(val);
  }
  return items;
}

// Returns false (unlimited), true (limited), or 'unknown' (cannot tell whether limited).
function checkTriggerFilter(eventName, inlineVal, subLines) {
  if (eventName !== 'push' && eventName !== 'pull_request') return false;
  const known = eventName === 'pull_request' ? PR_FILTERS : PUSH_FILTERS;

  if (inlineVal) {
    if (inlineVal === 'null' || inlineVal === '~') return subLines.length === 0 ? false : 'unknown';
    if (inlineVal.startsWith('{')) {
      const flow = collectFlow([inlineVal, ...subLines.map((l) => l.text)], 0, inlineVal, '{', '}');
      if (!flow) return 'unknown';
      const inner = flow.slice(1, -1).trim();
      if (!inner) return false;
      const parts = splitTopLevelCommas(inner);
      if (!parts || parts.length === 0) return 'unknown';
      const seen = new Set();
      const entries = [];
      for (const part of parts) {
        const pair = splitColon(part);
        if (!pair) return 'unknown';
        const key = unquoteScalar(pair[0]);
        if (!key || seen.has(key)) return 'unknown';
        seen.add(key);
        entries.push({ key, val: pair[1] });
      }
      if (!entries.every((e) => known.has(e.key))) return 'unknown';
      if (entries.length === 1 && entries[0].key === 'branches') {
        const items = parseFlowSequenceItems([entries[0].val]);
        if (!items) return 'unknown';
        return items.length === 1 && items[0] === '**' ? false : true;
      }
      return true;
    }
    return 'unknown';
  }

  if (subLines.length === 0) return false;
  const subIndent = subLines[0].indent;
  const seen = new Set();
  const entries = [];
  for (const line of subLines) {
    if (line.indent < subIndent) return 'unknown';
    if (line.indent === subIndent) {
      if (line.text.startsWith('- ') || line.text === '-') return 'unknown';
      const pair = splitColon(line.text);
      if (!pair) return 'unknown';
      const key = unquoteScalar(pair[0]);
      if (!key || seen.has(key)) return 'unknown';
      seen.add(key);
      entries.push({ key, val: pair[1], children: [] });
    } else if (entries.length === 0) {
      return 'unknown';
    } else {
      entries[entries.length - 1].children.push(line);
    }
  }
  if (entries.length === 0 || !entries.every((e) => known.has(e.key))) return 'unknown';
  if (entries.length === 1 && entries[0].key === 'branches') {
    const { val, children } = entries[0];
    if (val) {
      if (!val.startsWith('[')) return 'unknown';
      const items = parseFlowSequenceItems([val, ...children.map((c) => c.text)]);
      if (!items) return 'unknown';
      return items.length === 1 && items[0] === '**' ? false : true;
    }
    if (children.length === 0) return 'unknown';
    const itemIndent = children[0].indent;
    const items = [];
    for (const c of children) {
      if (c.indent !== itemIndent || !c.text.startsWith('- ')) return 'unknown';
      const item = unquoteScalar(c.text.slice(2));
      if (item === null) return 'unknown';
      items.push(item);
    }
    return items.length === 1 && items[0] === '**' ? false : true;
  }
  return true;
}

// Reads triggers from a workflow's top-level on: ("on":, 'on':) as { name, limited } entries.
function parseWorkflowTriggers(content) {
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
      const triggers = [];
      for (const part of parts) {
        if (open === '[') {
          const name = unquoteScalar(part);
          if (!name || !EVENT_NAME_RE.test(name)) return null;
          triggers.push({ name, limited: false });
        } else {
          const pair = splitColon(part);
          if (!pair) return null;
          const name = unquoteScalar(pair[0]);
          if (!name || !EVENT_NAME_RE.test(name)) return null;
          triggers.push({ name, limited: checkTriggerFilter(name, pair[1], []) });
        }
      }
      return triggers;
    }
    const single = unquoteScalar(onVal);
    if (!single || !EVENT_NAME_RE.test(single)) return null;
    return [{ name: single, limited: false }];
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
  const triggers = [];
  if (isSeq) {
    for (const line of blockLines) {
      if (line.indent < childIndent) return null;
      if (line.indent > childIndent) continue;
      if (!line.text.startsWith('- ')) return null;
      const name = unquoteScalar(line.text.slice(2));
      if (!name || !EVENT_NAME_RE.test(name)) return null;
      triggers.push({ name, limited: false });
    }
  } else {
    let current = null;
    const groups = [];
    for (const line of blockLines) {
      if (line.indent < childIndent) return null;
      if (line.indent > childIndent) {
        if (!current) return null;
        current.subLines.push(line);
        continue;
      }
      if (line.text.startsWith('- ')) return null;
      const pair = splitColon(line.text);
      if (!pair) return null;
      const name = unquoteScalar(pair[0]);
      if (!name || !EVENT_NAME_RE.test(name)) return null;
      current = { name, val: pair[1], subLines: [] };
      groups.push(current);
    }
    for (const g of groups) {
      triggers.push({ name: g.name, limited: checkTriggerFilter(g.name, g.val, g.subLines) });
    }
  }
  return triggers.length > 0 ? triggers : null;
}

function parseWorkflowEvents(content) {
  const triggers = parseWorkflowTriggers(content);
  return triggers ? triggers.map((t) => t.name) : null;
}

function fileHoldsCheckCommand(content, checkCommand) {
  const cmd = String(checkCommand || '').trim();
  if (!cmd) return false;
  for (const raw of toLf(content).split('\n')) {
    const clean = stripYamlComment(raw);
    if (!clean) continue;
    // A name: line only labels a workflow, job or step; it does not run the command.
    const pair = splitColon(clean.trimStart().replace(/^-\s+/, ''));
    if (pair && unquoteScalar(pair[0]) === 'name') continue;
    let from = 0;
    while (from <= clean.length - cmd.length) {
      const idx = clean.indexOf(cmd, from);
      if (idx === -1) break;
      const before = idx === 0 ? '' : clean[idx - 1];
      const after = idx + cmd.length === clean.length ? '' : clean[idx + cmd.length];
      if ((before === '' || BEFORE_CMD_RE.test(before)) && (after === '' || AFTER_CMD_RE.test(after))) {
        return true;
      }
      from = idx + 1;
    }
  }
  return false;
}

function decideCheckWorkflow(workflowsDir, cfg, templateNames) {
  if (cfg.checkWorkflow === 'fleet') return { includeCheck: true, message: null, reason: null };
  if (cfg.checkWorkflow === 'own') {
    return {
      includeCheck: false,
      message: `Skipped ${CHECK_TEMPLATE} because fleet_check_workflow is own.`,
      reason: 'fleet_check_workflow is own',
    };
  }

  // Only the five template files are skipped so a project's own fleet-ci.yml still counts.
  const skip = new Set(templateNames.map((n) => n.toLowerCase()));
  let names = [];
  try {
    names = fs.readdirSync(workflowsDir)
      .filter((f) => /\.(yml|yaml)$/i.test(f) && !skip.has(f.toLowerCase()))
      .sort();
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }

  const unreadable = [];
  const unclear = [];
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
    const triggers = parseWorkflowTriggers(content);
    if (!triggers) {
      unreadable.push(name);
      continue;
    }
    const relevant = triggers.filter((t) => t.name === 'push' || t.name === 'pull_request');
    if (relevant.length > 0) {
      const hasUnlimited = relevant.some((t) => t.limited === false);
      if (hasUnlimited && fileHoldsCheckCommand(content, cfg.checkCommand)) {
        matches.push(name);
      } else {
        unclear.push(name);
      }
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
  if (unclear.length > 0) {
    throw new Error(
      `Workflow(s) that start on push or pull_request, but do not clearly run check_command from delivery.yml on every one: ${unclear.join(', ')}. ` +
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
    decision = decideCheckWorkflow(workflowsDir, cfg, templates.map((t) => t.name));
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

module.exports = { SETTINGS, main, readConfig, renderTemplate, isUnmodified, validBranch, parseWorkflowEvents };
