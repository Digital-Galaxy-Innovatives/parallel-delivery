'use strict';
// Tests for the fleet workflow templates, fleet-workflows.cjs, and both installers (install.sh and install.ps1).
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { findBash, fakeGh, git } = require('./harness');
const h = require('./fleet-pass-helpers');

const repoRoot = path.resolve(__dirname, '../..');
const templatesDir = path.join(repoRoot, 'skill/parallel-delivery/templates/workflows');
const scriptsDir = path.join(repoRoot, 'skill/parallel-delivery/scripts');
const workflowsScript = path.join(scriptsDir, 'fleet-workflows.cjs');
const installSh = path.join(repoRoot, 'install.sh');
const installPs1 = path.join(repoRoot, 'install.ps1');
const EXPECTED_TEMPLATES = ['fleet-build.yml', 'fleet-check.yml', 'fleet-preflight.yml', 'fleet-review.yml', 'fleet-supervise.yml'];
const BOARD_IGNORED_TEMPLATES = ['fleet-build.yml', 'fleet-preflight.yml', 'fleet-review.yml', 'fleet-supervise.yml'];
const FORBIDDEN_EVENTS = ['pull_request', 'pull_request_target', 'issues', 'issue_comment', 'workflow_run'];
const DEFAULT_RUNNER_LABELS = ['self-hosted', 'linux', 'x64'];
const posix = (p) => p.replace(/\\/g, '/');

// ---- Strict reader for the small subset of YAML the fleet workflow templates use ----

function stripComment(line) {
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
  if (quote) throw new Error(`Unterminated quote in YAML line: ${line}`);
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

function parseScalar(raw) {
  const s = raw.trim();
  if (s === '') return null;
  if (s.startsWith('[') && s.endsWith(']')) return parseFlowSequence(s);
  if (s.startsWith('{') || s.startsWith('[')) throw new Error(`Unsupported YAML flow value: ${s}`);
  if (/^[>|]/.test(s)) throw new Error(`Unsupported YAML block scalar: ${s}`);
  if (/^[&*!]/.test(s)) throw new Error(`Unsupported YAML anchor/alias/tag: ${s}`);
  if (s.startsWith("'")) {
    if (!s.endsWith("'") || s.length < 2) throw new Error(`Invalid single-quoted YAML string: ${s}`);
    return s.slice(1, -1).replace(/''/g, "'");
  }
  if (s.startsWith('"')) {
    if (!s.endsWith('"') || s.length < 2) throw new Error(`Invalid double-quoted YAML string: ${s}`);
    return JSON.parse(s);
  }
  if (s === 'true') return true;
  if (s === 'false') return false;
  if (s === 'null' || s === '~') return null;
  if (/^-?\d+$/.test(s)) return Number(s);
  return s;
}

function parseFlowSequence(text) {
  const inner = text.slice(1, -1).trim();
  if (!inner) return [];
  const items = [];
  let start = 0;
  let quote = null;
  for (let i = 0; i <= inner.length; i++) {
    const ch = inner[i];
    if (quote === "'") {
      if (ch === "'" && inner[i + 1] === "'") { i++; continue; }
      if (ch === "'") quote = null;
    } else if (quote === '"') {
      if (ch === '\\') { i++; continue; }
      if (ch === '"') quote = null;
    } else if (i === inner.length || (ch === ',' && !quote)) {
      const part = inner.slice(start, i).trim();
      if (!part) throw new Error(`Empty item in YAML flow sequence: ${text}`);
      if (part.startsWith('[') || part.startsWith('{')) throw new Error(`Nested flow collection not supported: ${text}`);
      items.push(parseScalar(part));
      start = i + 1;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
    }
  }
  return items;
}

function parseYaml(text) {
  const rawLines = String(text).replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  const lines = [];
  for (let idx = 0; idx < rawLines.length; idx++) {
    const raw = rawLines[idx];
    if (/^\s*#/.test(raw) || /^\s*$/.test(raw)) continue;
    const indentMatch = /^( *)/.exec(raw);
    if (raw[indentMatch[1].length] === '\t') throw new Error(`Tab indentation not allowed at line ${idx + 1}`);
    const content = stripComment(raw.slice(indentMatch[1].length));
    if (!content) continue;
    if (content === '---' || content === '...') throw new Error(`Unsupported YAML document marker at line ${idx + 1}`);
    lines.push({ indent: indentMatch[1].length, text: content, line: idx + 1 });
  }
  if (!lines.length) throw new Error('Empty YAML document');

  let pos = 0;
  function parseBlock(minIndent) {
    if (pos >= lines.length || lines[pos].indent < minIndent) return null;
    const indent = lines[pos].indent;
    if (lines[pos].text.startsWith('- ') || lines[pos].text === '-') return parseSequence(indent);
    return parseMapping(indent);
  }

  function parseSequence(indent) {
    const out = [];
    while (pos < lines.length && lines[pos].indent === indent && (lines[pos].text.startsWith('- ') || lines[pos].text === '-')) {
      const entry = lines[pos];
      const rest = entry.text.slice(1).trimStart();
      pos++;
      if (!rest) {
        if (pos < lines.length && lines[pos].indent > indent) out.push(parseBlock(lines[pos].indent));
        else throw new Error(`Empty sequence item at line ${entry.line}`);
        continue;
      }
      const pair = splitColon(rest);
      if (pair) {
        const [k, v] = pair;
        const obj = Object.create(null);
        const keyIndent = indent + entry.text.indexOf(rest);
        if (v === '') {
          obj[k] = pos < lines.length && lines[pos].indent > indent ? parseBlock(lines[pos].indent) : null;
        } else {
          obj[k] = parseScalar(v);
        }
        while (pos < lines.length && lines[pos].indent === keyIndent && !lines[pos].text.startsWith('- ')) {
          readMappingEntry(obj, keyIndent);
        }
        if (pos < lines.length && lines[pos].indent > indent && lines[pos].indent !== keyIndent) {
          throw new Error(`Unexpected indentation at line ${lines[pos].line}`);
        }
        out.push(obj);
      } else {
        out.push(parseScalar(rest));
      }
    }
    if (pos < lines.length && lines[pos].indent > indent) {
      throw new Error(`Unexpected indentation at line ${lines[pos].line}`);
    }
    return out;
  }

  function readMappingEntry(obj, indent) {
    const entry = lines[pos];
    const pair = splitColon(entry.text);
    if (!pair) throw new Error(`Expected mapping entry at line ${entry.line}: ${entry.text}`);
    const [key, val] = pair;
    if (!key) throw new Error(`Empty mapping key at line ${entry.line}`);
    if (Object.hasOwn(obj, key)) throw new Error(`Duplicate YAML key '${key}' at line ${entry.line}`);
    pos++;
    if (val === '') {
      if (pos < lines.length && lines[pos].indent > indent) obj[key] = parseBlock(lines[pos].indent);
      else obj[key] = null;
    } else {
      obj[key] = parseScalar(val);
    }
  }

  function parseMapping(indent) {
    const obj = Object.create(null);
    while (pos < lines.length && lines[pos].indent === indent) {
      if (lines[pos].text.startsWith('- ')) throw new Error(`Unexpected sequence item at line ${lines[pos].line}`);
      readMappingEntry(obj, indent);
    }
    if (pos < lines.length && lines[pos].indent > indent) {
      throw new Error(`Unexpected indentation at line ${lines[pos].line}`);
    }
    return obj;
  }

  const root = parseBlock(lines[0].indent);
  if (pos !== lines.length) throw new Error(`Unexpected trailing YAML at line ${lines[pos].line}`);
  return root;
}

// ---- Helpers ----

function templateFiles() {
  return fs.readdirSync(templatesDir).filter((f) => f.endsWith('.yml')).sort();
}

function readTemplate(name) {
  const raw = fs.readFileSync(path.join(templatesDir, name), 'utf8');
  return { name, raw, doc: parseYaml(raw) };
}

function fingerprintOf(text) {
  const lf = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const nl = lf.indexOf('\n');
  assert.ok(nl > 0, 'missing fingerprint line');
  const m = /^# fleet-workflow-sha256: ([0-9a-f]{64})$/.exec(lf.slice(0, nl));
  assert.ok(m, `bad fingerprint line: ${lf.slice(0, nl)}`);
  const rest = lf.slice(nl + 1);
  return { recorded: m[1], actual: crypto.createHash('sha256').update(rest, 'utf8').digest('hex'), rest };
}

function substituteInputs(str, inputs) {
  return String(str).replace(/\$\{\{\s*inputs\.([A-Za-z0-9_-]+)\s*\}\}/g, (_, k) => String(inputs[k] ?? ''));
}

function makeTempRepo({ delivery = null, visibility = 'PRIVATE', ghFails = false, extraFiles = {} } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fwf-'));
  const root = path.join(tmp, 'project');
  const outside = path.join(tmp, 'outside');
  fs.mkdirSync(root);
  fs.mkdirSync(outside);
  git(root, 'init', '-q', '-b', 'dev');
  if (delivery !== null) fs.writeFileSync(path.join(root, 'delivery.yml'), delivery);
  for (const [rel, body] of Object.entries(extraFiles)) {
    const dest = path.join(root, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, body);
  }
  const ghRules = ghFails
    ? [{ match: /^repo view --json visibility/, code: 1, out: '' }]
    : [{ match: /^repo view --json visibility/, out: JSON.stringify({ visibility }) }];
  const bin = fakeGh(outside, ghRules);
  return {
    tmp,
    root,
    outside,
    bin,
    cleanup: () => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 }),
  };
}

function runInstaller(kind, args, { bin, env = {}, timeout = 30000 } = {}) {
  const e = { ...process.env, PATH: bin + path.delimiter + process.env.PATH, ...env };
  for (const [k, v] of Object.entries(e)) if (v === undefined) delete e[k];
  const cmd = kind === 'sh' ? findBash() : 'pwsh';
  const a = kind === 'sh'
    ? [posix(installSh), ...args.map((x) => (fs.existsSync(x) ? posix(x) : x))]
    : ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', installPs1, ...args];
  const r = spawnSync(cmd, a, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: e, timeout });
  if (r.error) throw new Error(`${cmd}: ${r.error.message}`);
  return { code: r.status, stdout: r.stdout, stderr: r.stderr, all: r.stdout + r.stderr };
}

function runInstallerAsync(kind, args, { bin, env = {}, timeout = 30000 } = {}) {
  const e = { ...process.env, PATH: bin + path.delimiter + process.env.PATH, ...env };
  for (const [k, v] of Object.entries(e)) if (v === undefined) delete e[k];
  const cmd = kind === 'sh' ? findBash() : 'pwsh';
  const a = kind === 'sh'
    ? [posix(installSh), ...args.map((x) => (fs.existsSync(x) ? posix(x) : x))]
    : ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', installPs1, ...args];
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, a, { stdio: ['ignore', 'pipe', 'pipe'], env: e });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => { child.kill(); }, timeout);
    child.stdout.setEncoding('utf8').on('data', (d) => { stdout += d; });
    child.stderr.setEncoding('utf8').on('data', (d) => { stderr += d; });
    child.once('error', (err) => { clearTimeout(timer); reject(new Error(`${cmd}: ${err.message}`)); });
    child.once('close', (code) => { clearTimeout(timer); resolve({ code, stdout, stderr, all: stdout + stderr }); });
  });
}

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

function runWorkflowsCli(args, { bin, env = {} } = {}) {
  const e = { ...process.env, PATH: bin + path.delimiter + process.env.PATH, ...env };
  const r = spawnSync(process.execPath, [workflowsScript, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: e,
    timeout: 30000,
  });
  if (r.error) throw r.error;
  return { code: r.status, stdout: r.stdout, stderr: r.stderr, all: r.stdout + r.stderr };
}

function installedWorkflows(root) {
  const dir = path.join(root, '.github/workflows');
  if (!fs.existsSync(dir)) return {};
  const out = {};
  for (const f of fs.readdirSync(dir).sort()) {
    out[f] = fs.readFileSync(path.join(dir, f));
  }
  return out;
}

const fleetDelivery = (extra = []) => [
  'project: Demo',
  ...(extra.some((l) => l.startsWith('working_branch:')) ? [] : ['working_branch: dev']),
  'fleet: on',
  ...extra,
  '',
].join('\n');

// ---- 1. Strict YAML parsing ----

describe('templates_parse', () => {
  test('all five expected templates exist', () => {
    assert.deepEqual(templateFiles(), EXPECTED_TEMPLATES);
  });

  test('every template parses cleanly with the strict YAML subset reader', () => {
    for (const name of templateFiles()) {
      const { doc } = readTemplate(name);
      assert.ok(doc && typeof doc === 'object', name);
      assert.ok(doc.on && typeof doc.on === 'object', `${name}: missing on`);
      assert.ok(doc.jobs && typeof doc.jobs === 'object', `${name}: missing jobs`);
    }
  });

  test('strict YAML reader refuses unknown or unsafe syntax', () => {
    assert.throws(() => parseYaml('\ta: 1\n'), /Tab indentation/);
    assert.throws(() => parseYaml('a: 1\na: 2\n'), /Duplicate YAML key/);
    assert.throws(() => parseYaml('a: |\n  hello\n'), /block scalar/);
    assert.throws(() => parseYaml('a: &ref foo\n'), /anchor/);
    assert.throws(() => parseYaml('---\na: 1\n'), /document marker/);
    assert.throws(() => parseYaml('a: [1, [2]]\n'), /Nested flow/);
  });
});

// ---- 2. Drift tests against real scripts ----

describe('drift against act.cjs, board.cjs, rules.cjs, fleet-server.cjs', () => {
  async function captureDispatches() {
    const dispatches = [];
    const gh = {
      addLabels: () => {},
      removeLabel: () => {},
      assign: () => {},
      unassign: () => {},
      issue: () => ({ assignees: [{ login: 'fleet-bot' }] }),
      comments: () => [],
      comment: () => 555,
      editComment: () => {},
      startWorkflow: (file, inputs) => dispatches.push({ file, inputs }),
    };
    const s = h.snapshot({
      issues: [h.ready(12, { title: 'Add item' })],
      prs: [h.pr(34, { story: null, reviews: [] })],
    });
    const p = h.pass(s, {
      start: [h.start(12)],
      reviews: [{ pr: 34, tool: 'codex', model: 'model-b', effort: 'medium' }],
    });
    const act = h.load('act');
    await act.perform(s, p, {
      gh,
      root: os.tmpdir(),
      scripts: scriptsDir,
      dryRun: false,
      say: () => {},
      refused: [],
      paragraph: '',
      down: false,
    });
    return { dispatches, plan: p };
  }

  test('build and review template inputs match what act.cjs sends', async () => {
    const { dispatches } = await captureDispatches();
    const build = dispatches.find((d) => d.file === 'fleet-build.yml');
    const review = dispatches.find((d) => d.file === 'fleet-review.yml');
    assert.ok(build, 'act.cjs must dispatch fleet-build.yml');
    assert.ok(review, 'act.cjs must dispatch fleet-review.yml');

    const buildDoc = readTemplate('fleet-build.yml').doc;
    const reviewDoc = readTemplate('fleet-review.yml').doc;
    const buildInputs = buildDoc.on.workflow_dispatch.inputs;
    const reviewInputs = reviewDoc.on.workflow_dispatch.inputs;

    assert.deepEqual(Object.keys(buildInputs).sort(), Object.keys(build.inputs).sort());
    assert.deepEqual(Object.keys(reviewInputs).sort(), Object.keys(review.inputs).sort());

    for (const [k, def] of Object.entries(buildInputs)) {
      assert.equal(def.type, 'string', `fleet-build input ${k} must be string`);
      assert.equal(def.required, true, `fleet-build input ${k} must be required`);
    }
    for (const [k, def] of Object.entries(reviewInputs)) {
      assert.equal(def.type, 'string', `fleet-review input ${k} must be string`);
      assert.equal(def.required, k !== 'issue', `fleet-review input ${k} required flag`);
    }

    const preflightInputs = readTemplate('fleet-preflight.yml').doc.on.workflow_dispatch.inputs;
    assert.deepEqual(Object.keys(preflightInputs).sort(), ['accounts', 'agent', 'jobs', 'server']);
    assert.equal(preflightInputs.server.type, 'string');
    assert.equal(preflightInputs.server.required, true);
    assert.equal(preflightInputs.agent.type, 'string');
    assert.equal(preflightInputs.agent.required, true);
    assert.equal(preflightInputs.jobs.type, 'string');
    assert.equal(preflightInputs.jobs.required, true);
    assert.equal(preflightInputs.accounts.type, 'string');
    assert.equal(preflightInputs.accounts.required, false);
  });

  test('run-name made from act.cjs inputs is read by the real board.cjs', async () => {
    const { dispatches } = await captureDispatches();
    const build = dispatches.find((d) => d.file === 'fleet-build.yml');
    const review = dispatches.find((d) => d.file === 'fleet-review.yml');

    const buildTitle = substituteInputs(readTemplate('fleet-build.yml').doc['run-name'], build.inputs);
    const reviewTitle = substituteInputs(readTemplate('fleet-review.yml').doc['run-name'], review.inputs);

    const board = h.load('board');
    const snap = board.snapshot({
      me: 'fleet-bot',
      issues: [],
      comments: {},
      prs: [],
      merged: [],
      head: h.SHA,
      headRuns: [],
      remoteBranches: [],
      lock: null,
      counts: board.counter('fleet-bot'),
      jobRuns: [
        { id: 101, path: '.github/workflows/fleet-build.yml', display_title: buildTitle, status: 'in_progress', conclusion: null, created_at: h.iso() },
        { id: 102, path: '.github/workflows/fleet-review.yml', display_title: reviewTitle, status: 'in_progress', conclusion: null, created_at: h.iso() },
      ],
    }, h.settings(), h.NOW);

    assert.equal(snap.runs.length, 2, `expected both runs parsed; titles were "${buildTitle}" and "${reviewTitle}"`);
    const parsedBuild = snap.runs.find((r) => r.workflow === 'fleet-build');
    const parsedReview = snap.runs.find((r) => r.workflow === 'fleet-review');
    assert.equal(parsedBuild.issue, Number(build.inputs.issue));
    assert.equal(parsedBuild.brief, Number(build.inputs.brief));
    assert.equal(parsedReview.pr, Number(review.inputs.pr));
    assert.equal(parsedReview.head, review.inputs.head);
    assert.equal(parsedReview.round, Number(review.inputs.round));
  });

  test('runner labels from rules.cjs, supervise and preflight are carried by fleet-server.cjs', () => {
    const { fleetServer } = require(path.join(scriptsDir, 'fleet-server.cjs'));
    const labelsFromServer = (argv) => {
      let out = '';
      const code = fleetServer(argv, {
        stdout: { write: (s) => { out += s; } },
        stderr: { write: (s) => { throw new Error(s); } },
      });
      assert.equal(code, 0);
      const m = /--labels\s+(\S+)/.exec(out);
      assert.ok(m, `no --labels in fleet-server output:\n${out}`);
      return m[1].split(',');
    };

    const buildRunner = labelsFromServer(['runner', '--repo', 'owner/repo', '--server', 'one', '--kind', 'build', '--tools', 'claude,codex']);
    const checkRunner = labelsFromServer(['runner', '--repo', 'owner/repo', '--server', 'one', '--kind', 'check']);
    const supervisorRunner = labelsFromServer(['runner', '--repo', 'owner/repo', '--server', 'one', '--kind', 'supervisor']);

    const s = h.snapshot({
      issues: [h.ready(12)],
      prs: [h.pr(34)],
    });
    const p = h.pass(s, {
      start: [h.start(12)],
      reviews: [{ pr: 34, tool: 'codex', model: 'model-b', effort: 'medium' }],
    });
    const jobRunner = p.of('job')[0].brief.runner;
    const reviewRunner = p.of('review')[0].runner;
    for (const label of jobRunner) assert.ok(buildRunner.includes(label), `build runner missing ${label}`);
    for (const label of reviewRunner) assert.ok(buildRunner.includes(label), `review runner missing ${label}`);

    const buildJob = Object.values(readTemplate('fleet-build.yml').doc.jobs)[0];
    const reviewJob = Object.values(readTemplate('fleet-review.yml').doc.jobs)[0];
    const superviseJob = Object.values(readTemplate('fleet-supervise.yml').doc.jobs)[0];
    const preflightJob = Object.values(readTemplate('fleet-preflight.yml').doc.jobs)[0];
    const checkJob = Object.values(readTemplate('fleet-check.yml').doc.jobs)[0];

    assert.equal(buildJob['runs-on'], '${{ fromJSON(inputs.runner) }}');
    assert.equal(reviewJob['runs-on'], '${{ fromJSON(inputs.runner) }}');
    for (const label of superviseJob['runs-on']) {
      assert.ok(supervisorRunner.includes(label), `supervisor runner missing ${label}`);
    }
    const preflightLabels = preflightJob['runs-on'].map((l) => substituteInputs(l, { server: 'one', agent: 'claude' }));
    for (const label of preflightLabels) {
      assert.ok(buildRunner.includes(label), `build runner missing preflight label ${label}`);
    }
    assert.ok(
      preflightLabels.some((label) => !checkRunner.includes(label)),
      `check runner must not carry all preflight labels (${preflightLabels.join(', ')})`,
    );
    assert.equal(checkRunner.includes('agent-claude'), false, 'check runner must not carry agent-claude');
    for (const label of checkJob['runs-on']) {
      assert.ok(checkRunner.includes(label), `check runner missing ${label}`);
      assert.equal(DEFAULT_RUNNER_LABELS.includes(label.toLowerCase()), false, `fleet-check must not use default label ${label}`);
    }
  });

  test('each template workflow name equals its file name without .yml', () => {
    for (const name of templateFiles()) {
      const { doc } = readTemplate(name);
      const expected = name.replace(/\.yml$/, '');
      assert.equal(doc.name, expected, `${name}: workflow name must equal ${expected}`);
    }
  });

  test('fleet-check is read as a working-branch check; the other four are ignored by board.cjs', () => {
    const board = h.load('board');
    for (const name of BOARD_IGNORED_TEMPLATES) {
      const base = name.replace(/\.ya?ml$/, '');
      const snap = board.snapshot({
        me: 'fleet-bot',
        issues: [],
        comments: {},
        prs: [],
        merged: [],
        head: h.SHA,
        headRuns: [{ id: 1, name: base, path: `.github/workflows/${name}`, status: 'completed', conclusion: 'failure', head_branch: 'dev', event: 'workflow_dispatch' }],
        remoteBranches: [],
        lock: null,
        counts: board.counter('fleet-bot'),
        jobRuns: [],
      }, h.settings(), h.NOW);
      assert.equal(snap.working.check, 'missing', `${name} is not in board.cjs FLEET_WORKFLOWS`);
    }

    const checkSnap = board.snapshot({
      me: 'fleet-bot',
      issues: [],
      comments: {},
      prs: [],
      merged: [],
      head: h.SHA,
      headRuns: [{ id: 2, name: 'fleet-check', path: '.github/workflows/fleet-check.yml', status: 'completed', conclusion: 'failure', head_branch: 'dev', event: 'push' }],
      remoteBranches: [],
      lock: null,
      counts: board.counter('fleet-bot'),
      jobRuns: [],
    }, h.settings(), h.NOW);
    assert.notEqual(checkSnap.working.check, 'missing', 'fleet-check.yml must NOT be in board.cjs FLEET_WORKFLOWS');
  });

  test('env names a template sets equal its inputs (except agent on preflight, FLEET_HUB_TOKEN on supervise, none on check)', () => {
    for (const name of templateFiles()) {
      const { doc } = readTemplate(name);
      const job = Object.values(doc.jobs)[0];
      const runStep = job.steps.find((st) => typeof st.run === 'string');
      assert.ok(runStep, `${name}: missing run step`);
      const inputs = doc.on.workflow_dispatch?.inputs || {};
      const inputNames = Object.keys(inputs);
      if (name === 'fleet-supervise.yml') {
        assert.deepEqual(inputNames, []);
        assert.deepEqual(Object.assign({}, runStep.env), { FLEET_HUB_TOKEN: '${{ secrets.FLEET_HUB_TOKEN }}' });
      } else if (name === 'fleet-check.yml') {
        assert.deepEqual(inputNames, []);
        assert.equal(runStep.env, undefined, 'fleet-check.yml must not set env');
      } else if (name === 'fleet-preflight.yml') {
        // agent is only used in runs-on to steer preflight to a build runner, never passed to the job.
        const expectedEnv = {};
        for (const k of inputNames) {
          if (k === 'agent') continue;
          expectedEnv[`FLEET_INPUT_${k.toUpperCase()}`] = `\${{ inputs.${k} }}`;
        }
        assert.deepEqual(Object.assign({}, runStep.env), expectedEnv, `${name}: env mismatch`);
        assert.equal(Object.hasOwn(runStep.env, 'FLEET_INPUT_AGENT'), false, 'agent must not be passed to env');
      } else {
        const expectedEnv = {};
        for (const k of inputNames) expectedEnv[`FLEET_INPUT_${k.toUpperCase()}`] = `\${{ inputs.${k} }}`;
        assert.deepEqual(Object.assign({}, runStep.env), expectedEnv, `${name}: env mismatch`);
      }
      for (const st of job.steps) {
        if (st !== runStep) assert.equal(st.env, undefined, `${name}: unexpected env on non-run step`);
      }
    }
  });
});

// ---- 3. Safety tests over every template ----

describe('safety', () => {
  test('every template meets trigger, permission, concurrency, checkout, token, secret and script rules', () => {
    const skipFlags = ['--dangerously-skip-permissions', '--yolo', '--dangerously-bypass-approvals-and-sandbox', '--no-sandbox'];
    for (const name of templateFiles()) {
      const { raw, doc } = readTemplate(name);
      const events = Object.keys(doc.on).sort();
      if (name === 'fleet-supervise.yml') assert.deepEqual(events, ['schedule', 'workflow_dispatch'], name);
      else if (name === 'fleet-check.yml') assert.deepEqual(events, ['push', 'workflow_dispatch'], name);
      else assert.deepEqual(events, ['workflow_dispatch'], name);
      for (const bad of FORBIDDEN_EVENTS) {
        assert.equal(events.includes(bad), false, `${name}: must not trigger on ${bad}`);
      }
      if (name === 'fleet-check.yml') {
        assert.ok(doc.on.push && typeof doc.on.push === 'object', 'fleet-check push must filter branches to exclude tags');
        assert.deepEqual(doc.on.push.branches, ['**']);
        assert.equal(doc.on.push.tags, undefined);
      }

      assert.deepEqual(Object.assign({}, doc.permissions), { contents: 'read' }, `${name}: permissions`);
      assert.doesNotMatch(raw, /\b(GH_TOKEN|GITHUB_TOKEN)\b/i, `${name}: must not mention GH_TOKEN or GITHUB_TOKEN`);
      for (const flag of skipFlags) assert.equal(raw.includes(flag), false, `${name}: must not include ${flag}`);

      const secrets = [...raw.matchAll(/secrets\.([A-Za-z0-9_]+)/g)].map((m) => m[1]);
      if (name === 'fleet-supervise.yml') assert.deepEqual(secrets, ['FLEET_HUB_TOKEN'], name);
      else assert.deepEqual(secrets, [], `${name}: must not read any secret`);

      // Top comment explains private-repo requirement and delivery.yml source of truth.
      const comment = raw.split('\n').filter((l) => l.startsWith('#')).join('\n').toLowerCase();
      assert.match(comment, /self-hosted/, `${name}: top comment should mention self-hosted runners`);
      assert.match(comment, /private/, `${name}: top comment should mention private repository`);
      assert.match(comment, /delivery\.yml/, `${name}: top comment should mention delivery.yml`);

      const jobList = Object.values(doc.jobs);
      assert.equal(jobList.length, 1, `${name}: expected one job`);
      const job = jobList[0];
      assert.ok(job['timeout-minutes'] !== undefined, `${name}: missing timeout-minutes`);
      assert.ok(doc.concurrency || job.concurrency, `${name}: missing concurrency`);
      const conc = doc.concurrency || job.concurrency;
      assert.equal(conc['cancel-in-progress'], name === 'fleet-check.yml', `${name}: cancel-in-progress`);
      assert.equal(typeof conc.group, 'string', `${name}: concurrency.group must be a string`);

      if (name === 'fleet-supervise.yml') {
        assert.equal(job['timeout-minutes'], 60);
        assert.equal(conc.group, 'fleet-supervise');
      } else if (name === 'fleet-build.yml') {
        assert.equal(job['timeout-minutes'], '__FLEET_JOB_TIMEOUT_MINUTES__');
        assert.match(conc.group, /inputs\.issue/);
      } else if (name === 'fleet-review.yml') {
        assert.equal(job['timeout-minutes'], '__FLEET_JOB_TIMEOUT_MINUTES__');
        assert.match(conc.group, /inputs\.pr/);
      } else if (name === 'fleet-preflight.yml') {
        assert.ok(Number.isInteger(job['timeout-minutes']) && job['timeout-minutes'] > 0);
        assert.match(conc.group, /inputs\.server/);
      } else if (name === 'fleet-check.yml') {
        assert.equal(job['timeout-minutes'], '__FLEET_JOB_TIMEOUT_MINUTES__');
        assert.match(conc.group, /github\.ref/);
      }

      const [checkout, runStep, ...extra] = job.steps;
      assert.equal(extra.length, 0, `${name}: expected exactly two steps`);
      assert.match(checkout.uses, /^actions\/checkout@/);
      if (name === 'fleet-check.yml') {
        assert.equal(checkout.with.ref, undefined, 'fleet-check must check out the pushed commit');
      } else {
        assert.match(raw, /^\s+ref:\s*'__FLEET_WORKING_BRANCH__'\s*$/m, `${name}: ref must be quoted`);
        assert.equal(checkout.with.ref, '__FLEET_WORKING_BRANCH__');
      }
      assert.equal(checkout.with['fetch-depth'], 0);
      assert.equal(checkout.with['persist-credentials'], false);

      assert.equal(runStep.shell, 'bash');
      assert.equal(typeof runStep.run, 'string');
      assert.equal(runStep.run.includes('\n'), false, `${name}: run must be one line`);
      assert.equal(runStep.run.includes('${{'), false, `${name}: run line must not contain expression`);
      const expectedCmd = {
        'fleet-build.yml': 'node .agents/skills/parallel-delivery/scripts/fleet-job.cjs build',
        'fleet-check.yml': 'node .agents/skills/parallel-delivery/scripts/fleet-job.cjs check',
        'fleet-review.yml': 'node .agents/skills/parallel-delivery/scripts/fleet-job.cjs review',
        'fleet-preflight.yml': 'node .agents/skills/parallel-delivery/scripts/fleet-job.cjs preflight',
        'fleet-supervise.yml': 'node .agents/skills/parallel-delivery/scripts/fleet-pass.cjs',
      }[name];
      assert.equal(runStep.run, expectedCmd);
    }
  });

  test('this repository own .github/workflows holds no fleet file', () => {
    const dir = path.join(repoRoot, '.github/workflows');
    const files = fs.readdirSync(dir);
    assert.deepEqual(files.filter((f) => f.startsWith('fleet-')), []);
  });
});

// ---- 4. Direct fleet-workflows.cjs checks ----

describe('fleet-workflows.cjs', () => {
  test('fleet off with existing fleet workflow warns they are still active and exits 0', () => {
    const p = makeTempRepo({
      delivery: 'working_branch: dev\nfleet: off\n',
      extraFiles: { '.github/workflows/fleet-supervise.yml': '# old\n' },
    });
    try {
      const r = runWorkflowsCli([p.root], { bin: p.bin });
      assert.equal(r.code, 0, r.all);
      assert.match(r.all, /fleet-supervise\.yml/);
      assert.match(r.all, /active/i);
      assert.match(r.all, /delete|disable/i);
    } finally {
      p.cleanup();
    }
  });

  test('refuses to write through a symbolic link or junction', () => {
    const p = makeTempRepo({ delivery: fleetDelivery() });
    const outsideDir = path.join(p.outside, 'target-workflows');
    fs.mkdirSync(outsideDir);
    fs.mkdirSync(path.join(p.root, '.github'), { recursive: true });
    fs.symlinkSync(outsideDir, path.join(p.root, '.github/workflows'), process.platform === 'win32' ? 'junction' : 'dir');
    try {
      const r = runWorkflowsCli([p.root], { bin: p.bin });
      assert.equal(r.code, 1, r.all);
      assert.match(r.all, /symbolic link/i);
      assert.deepEqual(fs.readdirSync(outsideDir), []);
    } finally {
      p.cleanup();
    }
  });

  test('PRIVATE installs filled templates; rerun keeps; timer change updates only supervise', () => {
    const p = makeTempRepo({
      delivery: fleetDelivery(['working_branch: develop', 'fleet_supervise_every_minutes: 20', 'fleet_job_timeout_minutes: 90']),
      visibility: 'PRIVATE',
    });
    try {
      const r1 = runWorkflowsCli([p.root], { bin: p.bin });
      assert.equal(r1.code, 0, r1.all);
      assert.match(r1.stdout, /default branch/i);
      const files = installedWorkflows(p.root);
      assert.deepEqual(Object.keys(files).sort(), EXPECTED_TEMPLATES);
      for (const name of EXPECTED_TEMPLATES) {
        const text = files[name].toString('utf8');
        const fp = fingerprintOf(text);
        assert.equal(fp.recorded, fp.actual, name);
        assert.equal(text.includes('__FLEET_'), false, name);
        const doc = parseYaml(text);
        const job = Object.values(doc.jobs)[0];
        if (name === 'fleet-check.yml') assert.equal(job.steps[0].with.ref, undefined);
        else assert.equal(job.steps[0].with.ref, 'develop');
        if (name === 'fleet-supervise.yml') assert.equal(doc.on.schedule[0].cron, '*/20 * * * *');
        if (name === 'fleet-build.yml' || name === 'fleet-review.yml' || name === 'fleet-check.yml') assert.equal(job['timeout-minutes'], 90);
      }

      const r2 = runWorkflowsCli([p.root], { bin: p.bin });
      assert.equal(r2.code, 0, r2.all);
      for (const name of EXPECTED_TEMPLATES) assert.match(r2.stdout, new RegExp(`Kept ${name}`));

      fs.writeFileSync(path.join(p.root, 'delivery.yml'), fleetDelivery(['working_branch: develop', 'fleet_supervise_every_minutes: 60', 'fleet_job_timeout_minutes: 90']));
      const r3 = runWorkflowsCli([p.root], { bin: p.bin });
      assert.equal(r3.code, 0, r3.all);
      assert.match(r3.stdout, /Updated fleet-supervise\.yml/);
      const sup = parseYaml(fs.readFileSync(path.join(p.root, '.github/workflows/fleet-supervise.yml'), 'utf8'));
      assert.equal(sup.on.schedule[0].cron, '0 * * * *');
    } finally {
      p.cleanup();
    }
  });

  test('changed file, missing fingerprint, and CRLF behave as required', () => {
    const p = makeTempRepo({ delivery: fleetDelivery().replace(/\n/g, '\r\n'), visibility: 'PRIVATE' });
    try {
      assert.equal(runWorkflowsCli([p.root], { bin: p.bin }).code, 0);
      const supPath = path.join(p.root, '.github/workflows/fleet-supervise.yml');
      fs.writeFileSync(supPath, fs.readFileSync(supPath, 'utf8').replace(/\n/g, '\r\n'));
      const buildPath = path.join(p.root, '.github/workflows/fleet-build.yml');
      const changed = fs.readFileSync(buildPath, 'utf8') + '# local edit\n';
      fs.writeFileSync(buildPath, changed);
      const reviewPath = path.join(p.root, '.github/workflows/fleet-review.yml');
      fs.writeFileSync(reviewPath, 'name: manual\n');

      const r = runWorkflowsCli([p.root], { bin: p.bin });
      assert.equal(r.code, 0, r.all);
      assert.match(r.stdout, /Kept fleet-supervise\.yml/);
      assert.match(r.stdout, /Kept fleet-preflight\.yml/);
      assert.equal(fs.readFileSync(buildPath, 'utf8'), changed);
      assert.equal(fs.readFileSync(reviewPath, 'utf8'), 'name: manual\n');
      assert.match(r.stderr, /fleet-build\.yml/);
      assert.match(r.stderr, /fleet-review\.yml/);
      assert.match(r.stderr, /delete/i);
    } finally {
      p.cleanup();
    }
  });

  test('--help explains fleet_check_workflow in plain words', () => {
    const p = makeTempRepo({ delivery: null });
    try {
      const r = runWorkflowsCli(['--help'], { bin: p.bin });
      assert.equal(r.code, 0, r.all);
      assert.match(r.stdout, /fleet_check_workflow/);
      assert.match(r.stdout, /own/);
      assert.match(r.stdout, /fleet/);
      assert.match(r.stdout, /check_command/);
    } finally {
      p.cleanup();
    }
  });

  test('working_branch 1.10 stays quoted as a string in rendered templates', () => {
    const p = makeTempRepo({
      delivery: fleetDelivery(['working_branch: 1.10']),
      visibility: 'PRIVATE',
    });
    try {
      const r = runWorkflowsCli([p.root], { bin: p.bin });
      assert.equal(r.code, 0, r.all);
      for (const name of BOARD_IGNORED_TEMPLATES) {
        const text = fs.readFileSync(path.join(p.root, '.github/workflows', name), 'utf8');
        assert.match(text, /^\s+ref:\s*'1\.10'\s*$/m, `${name}: branch 1.10 must be quoted`);
        const job = Object.values(parseYaml(text).jobs)[0];
        assert.equal(job.steps[0].with.ref, '1.10');
      }
    } finally {
      p.cleanup();
    }
  });

  test('fleet_check_workflow auto-detection, explicit values, bad value, and existing fleet-check.yml', () => {
    const checkCmd = 'npm run check';
    const baseDelivery = (extra = []) => fleetDelivery([`check_command: ${checkCmd}`, ...extra]);

    // Existing workflow triggers on unlimited push/pull_request in each form (and with quoted "on" / 'on') holding whole check_command -> skip.
    const matchingWorkflows = [
      ['ci-scalar.yml', 'on: push\njobs:\n  t:\n    steps:\n      - run: npm run check\n'],
      ['ci-list.yml', 'on: [push, workflow_dispatch]\njobs:\n  t:\n    steps:\n      - run: npm ci && npm run check\n'],
      ['ci-block-list.yml', 'on:\n  - pull_request\n  - workflow_dispatch\njobs:\n  t:\n    steps:\n      - run: npm run check; echo done\n'],
      ['ci-map.yaml', 'on:\n  pull_request:\njobs:\n  t:\n    steps:\n      - run: npm run check\n'],
      ['ci-quoted-double.yml', '"on":\n  push:\n    branches: [\'**\']\njobs:\n  t:\n    steps:\n      - run: npm run check\n'],
      ['ci-quoted-single.yml', "'on': [pull_request]\njobs:\n  t:\n    steps:\n      - run: npm run check\n"],
      ['ci-block-star.yml', "on:\n  push:\n    branches:\n      - '**'\njobs:\n  t:\n    steps:\n      - run: npm run check\n"],
      ['ci-flow-star.yml', "on: { push: { branches: ['**'] }, workflow_dispatch: {} }\njobs:\n  t:\n    steps:\n      - run: npm run check\n"],
      ['ci-mixed-one-unlimited.yml', 'on:\n  push:\n    branches: [dev]\n  pull_request:\njobs:\n  t:\n    steps:\n      - run: npm run check\n'],
      ['ci-after-longer.yml', 'on: push\njobs:\n  t:\n    steps:\n      - run: npm run check-links && npm run check\n'],
      ['fleet-ci.yml', 'on: push\njobs:\n  t:\n    steps:\n      - run: npm run check\n'],
    ];
    for (const [file, body] of matchingWorkflows) {
      const p = makeTempRepo({
        delivery: baseDelivery(),
        extraFiles: { [`.github/workflows/${file}`]: body },
      });
      try {
        const r = runWorkflowsCli([p.root], { bin: p.bin });
        assert.equal(r.code, 0, `${file}: ${r.all}`);
        assert.match(r.all, new RegExp(file.replace('.', '\\.')));
        assert.deepEqual(Object.keys(installedWorkflows(p.root)).sort(), [...BOARD_IGNORED_TEMPLATES, file].sort());
      } finally {
        p.cleanup();
      }
    }

    // A project's own fleet-ci.yml without check_command still causes "cannot tell".
    const ownFleetCi = makeTempRepo({
      delivery: baseDelivery(),
      extraFiles: { '.github/workflows/fleet-ci.yml': 'on: push\njobs:\n  t:\n    steps:\n      - run: echo hi\n' },
    });
    try {
      const r = runWorkflowsCli([ownFleetCi.root], { bin: ownFleetCi.bin });
      assert.equal(r.code, 1, r.all);
      assert.equal(
        r.stderr.trim(),
        'Workflow(s) that start on push or pull_request, but do not clearly run check_command from delivery.yml on every one: fleet-ci.yml. ' +
        'Cannot tell whether to install fleet-check.yml; set fleet_check_workflow: own or fleet in delivery.yml.',
      );
      assert.equal(Object.hasOwn(installedWorkflows(ownFleetCi.root), 'fleet-build.yml'), false, 'must stop before writing');
    } finally {
      ownFleetCi.cleanup();
    }

    // Limited or unclear push/pull_request triggers, or partial command matches, are "cannot tell" when no other clear check exists.
    const cannotTellWorkflows = [
      ['limited-branches.yml', 'on:\n  push:\n    branches: [dev]\njobs:\n  t:\n    steps:\n      - run: npm run check\n'],
      ['limited-branches-ignore.yml', 'on:\n  push:\n    branches-ignore: [wip]\njobs:\n  t:\n    steps:\n      - run: npm run check\n'],
      ['limited-tags.yml', "on:\n  push:\n    tags: ['v*']\njobs:\n  t:\n    steps:\n      - run: npm run check\n"],
      ['limited-tags-ignore.yml', "on:\n  push:\n    tags-ignore: ['v*']\njobs:\n  t:\n    steps:\n      - run: npm run check\n"],
      ['limited-paths.yml', "on:\n  push:\n    paths: ['src/**']\njobs:\n  t:\n    steps:\n      - run: npm run check\n"],
      ['limited-paths-ignore.yml', "on:\n  push:\n    paths-ignore: ['docs/**']\njobs:\n  t:\n    steps:\n      - run: npm run check\n"],
      ['limited-pr-types.yml', 'on:\n  pull_request:\n    types: [opened]\njobs:\n  t:\n    steps:\n      - run: npm run check\n'],
      ['limited-star-plus-paths.yml', "on:\n  push:\n    branches: ['**']\n    paths: ['src/**']\njobs:\n  t:\n    steps:\n      - run: npm run check\n"],
      ['limited-star-plus-neg.yml', "on:\n  push:\n    branches: ['**', '!docs']\njobs:\n  t:\n    steps:\n      - run: npm run check\n"],
      ['limited-flow.yml', 'on: { push: { branches: [dev] } }\njobs:\n  t:\n    steps:\n      - run: npm run check\n'],
      ['unclear-unknown-key.yml', 'on:\n  push:\n    other: value\njobs:\n  t:\n    steps:\n      - run: npm run check\n'],
      ['unclear-alias.yml', 'on:\n  push: *common\njobs:\n  t:\n    steps:\n      - run: npm run check\n'],
      ['partial-dash.yml', 'on: push\njobs:\n  t:\n    steps:\n      - run: npm run check-links\n'],
      ['partial-colon.yml', 'on: push\njobs:\n  t:\n    steps:\n      - run: npm run check:all\n'],
      ['name-workflow.yml', 'on: push\nname: npm run check\njobs:\n  t:\n    steps:\n      - run: echo hi\n'],
      ['name-step.yml', 'on: push\njobs:\n  t:\n    steps:\n      - name: npm run check\n        run: echo hi\n'],
      ['name-quoted.yml', 'on: push\njobs:\n  t:\n    steps:\n      - "name": npm run check\n        run: echo hi\n'],
    ];
    for (const [file, body] of cannotTellWorkflows) {
      const p = makeTempRepo({
        delivery: baseDelivery(),
        extraFiles: { [`.github/workflows/${file}`]: body },
      });
      try {
        const r = runWorkflowsCli([p.root], { bin: p.bin });
        assert.equal(r.code, 1, `${file}: ${r.all}`);
        assert.match(r.stderr, new RegExp(file.replace('.', '\\.')), file);
        assert.match(r.stderr, /fleet_check_workflow:\s*own/, file);
        assert.match(r.stderr, /fleet/, file);
        assert.equal(Object.hasOwn(installedWorkflows(p.root), 'fleet-build.yml'), false, `${file}: must stop before writing`);
      } finally {
        p.cleanup();
      }
    }

    // When another workflow IS a clear check, a limited or unclear workflow does not block skipping fleet-check.yml.
    const withClearCheck = makeTempRepo({
      delivery: baseDelivery(),
      extraFiles: {
        '.github/workflows/ci.yml': 'on: push\njobs:\n  t:\n    steps:\n      - run: npm run check\n',
        '.github/workflows/docs.yml': "on:\n  push:\n    paths: ['docs/**']\njobs:\n  t:\n    steps:\n      - run: npm run check\n",
        '.github/workflows/alias.yml': 'on:\n  push: *common\njobs:\n  t:\n    steps:\n      - run: echo hi\n',
      },
    });
    try {
      const r = runWorkflowsCli([withClearCheck.root], { bin: withClearCheck.bin });
      assert.equal(r.code, 0, r.all);
      assert.match(r.all, /ci\.yml/);
      assert.equal(Object.hasOwn(installedWorkflows(withClearCheck.root), 'fleet-check.yml'), false);
    } finally {
      withClearCheck.cleanup();
    }

    // Commented-out event or check_command does not count.
    const commentedEvent = makeTempRepo({
      delivery: baseDelivery(),
      extraFiles: { '.github/workflows/deploy.yml': 'on:\n  # push:\n  workflow_dispatch:\njobs:\n  t:\n    steps:\n      - run: echo deploy\n' },
    });
    try {
      const r = runWorkflowsCli([commentedEvent.root], { bin: commentedEvent.bin });
      assert.equal(r.code, 0, r.all);
      assert.ok(Object.hasOwn(installedWorkflows(commentedEvent.root), 'fleet-check.yml'));
    } finally {
      commentedEvent.cleanup();
    }

    for (const [file, body] of [
      ['commented-line.yml', 'on: push\njobs:\n  t:\n    steps:\n      # - run: npm run check\n      - run: echo hi\n'],
      ['inline-comment.yml', 'on: [pull_request]\njobs:\n  t:\n    steps:\n      - run: echo hi # npm run check\n'],
    ]) {
      const p = makeTempRepo({
        delivery: baseDelivery(),
        extraFiles: { [`.github/workflows/${file}`]: body },
      });
      try {
        const r = runWorkflowsCli([p.root], { bin: p.bin });
        assert.equal(r.code, 1, `${file}: ${r.all}`);
        assert.match(r.stderr, new RegExp(file.replace('.', '\\.')));
        assert.match(r.stderr, /fleet_check_workflow:\s*own/);
        assert.match(r.stderr, /fleet/);
        assert.equal(Object.hasOwn(installedWorkflows(p.root), 'fleet-build.yml'), false, 'must stop before writing');
      } finally {
        p.cleanup();
      }
    }

    // Unreadable workflow events -> exit 1 before writing anything.
    const unreadable = makeTempRepo({
      delivery: baseDelivery(),
      extraFiles: { '.github/workflows/weird.yml': 'name: no trigger here\njobs: {}\n' },
    });
    try {
      const r = runWorkflowsCli([unreadable.root], { bin: unreadable.bin });
      assert.equal(r.code, 1, r.all);
      assert.match(r.stderr, /weird\.yml/);
      assert.match(r.stderr, /fleet_check_workflow:\s*own/);
      assert.match(r.stderr, /fleet/);
      assert.equal(Object.hasOwn(installedWorkflows(unreadable.root), 'fleet-build.yml'), false);
    } finally {
      unreadable.cleanup();
    }

    // fleet_check_workflow: own skips even when no other workflow exists; warns loudly if fleet-check.yml is already there.
    const ownExisting = makeTempRepo({
      delivery: baseDelivery(['fleet_check_workflow: own']),
      extraFiles: { '.github/workflows/fleet-check.yml': '# previous\n' },
    });
    try {
      const r = runWorkflowsCli([ownExisting.root], { bin: ownExisting.bin });
      assert.equal(r.code, 0, r.all);
      assert.equal(fs.readFileSync(path.join(ownExisting.root, '.github/workflows/fleet-check.yml'), 'utf8'), '# previous\n');
      assert.match(r.stderr, /fleet-check\.yml/);
      assert.match(r.stderr, /both/i);
      assert.match(r.stderr, /delete|remove/i);
    } finally {
      ownExisting.cleanup();
    }

    // Auto-skipped with existing fleet-check.yml leaves it and warns loudly that both would run.
    const skipExisting = makeTempRepo({
      delivery: baseDelivery(),
      extraFiles: {
        '.github/workflows/ci.yml': 'on: push\njobs:\n  t:\n    steps:\n      - run: npm run check\n',
        '.github/workflows/fleet-check.yml': '# previous\n',
      },
    });
    try {
      const r = runWorkflowsCli([skipExisting.root], { bin: skipExisting.bin });
      assert.equal(r.code, 0, r.all);
      assert.equal(fs.readFileSync(path.join(skipExisting.root, '.github/workflows/fleet-check.yml'), 'utf8'), '# previous\n');
      assert.match(r.stderr, /fleet-check\.yml/);
      assert.match(r.stderr, /both/i);
      assert.match(r.stderr, /delete|remove/i);
    } finally {
      skipExisting.cleanup();
    }

    // fleet_check_workflow: fleet writes fleet-check.yml even when project has its own check workflow.
    const forceFleet = makeTempRepo({
      delivery: baseDelivery(['fleet_check_workflow: fleet']),
      extraFiles: { '.github/workflows/ci.yml': 'on: push\njobs:\n  t:\n    steps:\n      - run: npm run check\n' },
    });
    try {
      const r = runWorkflowsCli([forceFleet.root], { bin: forceFleet.bin });
      assert.equal(r.code, 0, r.all);
      assert.ok(Object.hasOwn(installedWorkflows(forceFleet.root), 'fleet-check.yml'));
    } finally {
      forceFleet.cleanup();
    }

    // Bad value refused by name before writing anything.
    const bad = makeTempRepo({
      delivery: baseDelivery(['fleet_check_workflow: maybe']),
    });
    try {
      const r = runWorkflowsCli([bad.root], { bin: bad.bin });
      assert.equal(r.code, 1, r.all);
      assert.match(r.stderr, /fleet_check_workflow/);
      assert.match(r.stderr, /maybe/);
      assert.equal(fs.existsSync(path.join(bad.root, '.github')), false);
    } finally {
      bad.cleanup();
    }
  });

  test('visibility checks and validation refuse before writing', () => {
    for (const opts of [{ visibility: 'PUBLIC' }, { ghFails: true }]) {
      const p = makeTempRepo({ delivery: fleetDelivery(), ...opts });
      try {
        const refused = runWorkflowsCli([p.root], { bin: p.bin });
        assert.equal(refused.code, 1, refused.all);
        assert.match(refused.stderr, /anyone could run code/i);
        assert.equal(fs.existsSync(path.join(p.root, '.github')), false);

        const allowed = runWorkflowsCli([p.root, '--public-repository-is-safe'], { bin: p.bin });
        assert.equal(allowed.code, 0, allowed.all);
        assert.match(allowed.stderr, /anyone could run code/i);
        assert.deepEqual(Object.keys(installedWorkflows(p.root)).sort(), EXPECTED_TEMPLATES);
      } finally {
        p.cleanup();
      }
    }

    const internal = makeTempRepo({ delivery: fleetDelivery(), visibility: 'INTERNAL' });
    try {
      const r = runWorkflowsCli([internal.root], { bin: internal.bin });
      assert.equal(r.code, 0, r.all);
      assert.equal(r.stderr, '');
    } finally {
      internal.cleanup();
    }

    for (const [extra, re] of [
      [['fleet_supervise_every_minutes: 7'], /fleet_supervise_every_minutes/],
      [['fleet_job_timeout_minutes: 9'], /fleet_job_timeout_minutes/],
      [['fleet_job_timeout_minutes: 1441'], /fleet_job_timeout_minutes/],
      [['fleet_job_timeout_minutes: abc'], /fleet_job_timeout_minutes/],
      [['working_branch: bad:name'], /working_branch/],
      [['working_branch: '], /working_branch/],
    ]) {
      const p = makeTempRepo({ delivery: fleetDelivery(extra), visibility: 'PRIVATE' });
      try {
        const r = runWorkflowsCli([p.root], { bin: p.bin });
        assert.equal(r.code, 1, `${extra}: ${r.all}`);
        assert.match(r.stderr, re);
        assert.equal(fs.existsSync(path.join(p.root, '.github')), false);
      } finally {
        p.cleanup();
      }
    }
  });
});

// ---- 5. Installers: install.sh and install.ps1 ----

const firstInstalled = {};

for (const kind of ['sh', 'ps1']) {
  describe(`installer (${kind})`, () => {
    const safeOpt = kind === 'sh' ? '--public-repository-is-safe' : '-PublicRepositoryIsSafe';
    const invoke = (p, extra = [], env = {}) => runInstaller(kind, [p.root, ...extra], { bin: p.bin, env });
    const invokeAsync = (p, extra = [], env = {}) => runInstallerAsync(kind, [p.root, ...extra], { bin: p.bin, env });

    test('no delivery.yml and fleet off write no fleet workflows, name old ones, and omit .github/workflows in last line', () => {
      const p = makeTempRepo({ delivery: null });
      try {
        const r = invoke(p);
        assert.equal(r.code, 0, r.all);
        assert.deepEqual(installedWorkflows(p.root), {});
        const last = r.stdout.trim().split(/\r?\n/).pop();
        assert.equal(last.includes('.github/workflows'), false, last);

        fs.writeFileSync(path.join(p.root, 'delivery.yml'), 'working_branch: dev\nfleet: off\n');
        fs.mkdirSync(path.join(p.root, '.github/workflows'), { recursive: true });
        fs.writeFileSync(path.join(p.root, '.github/workflows/fleet-build.yml'), '# legacy\n');
        const r2 = invoke(p);
        assert.equal(r2.code, 0, r2.all);
        assert.deepEqual(Object.keys(installedWorkflows(p.root)), ['fleet-build.yml']);
        assert.match(r2.all, /fleet-build\.yml/);
        assert.match(r2.all, /active/i);
        const last2 = r2.stdout.trim().split(/\r?\n/).pop();
        assert.equal(last2.includes('.github/workflows'), false, last2);
      } finally {
        p.cleanup();
      }
    });

    test('fleet on and PRIVATE: installs all five (CRLF), keeps on rerun (CRLF), updates timer, leaves changed/unfingerprinted alone', () => {
      const p = makeTempRepo({
        delivery: fleetDelivery(['working_branch: develop', 'fleet_supervise_every_minutes: 20', 'fleet_job_timeout_minutes: 90']).replace(/\n/g, '\r\n'),
        visibility: 'PRIVATE',
      });
      try {
        const r = invoke(p);
        assert.equal(r.code, 0, r.all);
        assert.match(r.stdout, /default branch/i);
        const last = r.stdout.trim().split(/\r?\n/).pop();
        assert.match(last, /\.github\/workflows/);

        const files = installedWorkflows(p.root);
        firstInstalled[kind] = files;
        assert.deepEqual(Object.keys(files).sort(), EXPECTED_TEMPLATES);
        for (const name of EXPECTED_TEMPLATES) {
          const text = files[name].toString('utf8');
          const fp = fingerprintOf(text);
          assert.equal(fp.recorded, fp.actual, `${name}: fingerprint mismatch`);
          assert.equal(text.includes('__FLEET_'), false, `${name}: unfilled placeholder`);
          const doc = parseYaml(text);
          const job = Object.values(doc.jobs)[0];
          if (name === 'fleet-check.yml') assert.equal(job.steps[0].with.ref, undefined);
          else assert.equal(job.steps[0].with.ref, 'develop');
          if (name === 'fleet-supervise.yml') {
            assert.equal(doc.on.schedule[0].cron, '*/20 * * * *');
            assert.equal(job['timeout-minutes'], 60);
          } else if (name === 'fleet-build.yml' || name === 'fleet-review.yml' || name === 'fleet-check.yml') {
            assert.equal(job['timeout-minutes'], 90);
          }
        }

        // Convert supervise to CRLF and rerun unchanged: all five kept.
        const supPath = path.join(p.root, '.github/workflows/fleet-supervise.yml');
        fs.writeFileSync(supPath, fs.readFileSync(supPath, 'utf8').replace(/\n/g, '\r\n'));
        const second = invoke(p);
        assert.equal(second.code, 0, second.all);
        for (const name of EXPECTED_TEMPLATES) assert.match(second.stdout, new RegExp(`Kept ${name}`));

        // Update timer to 60, locally edit build, strip fingerprint on review: only supervise updates, modified files left alone.
        fs.writeFileSync(
          path.join(p.root, 'delivery.yml'),
          fleetDelivery(['working_branch: develop', 'fleet_supervise_every_minutes: 60', 'fleet_job_timeout_minutes: 90']),
        );
        const buildPath = path.join(p.root, '.github/workflows/fleet-build.yml');
        const changed = fs.readFileSync(buildPath, 'utf8') + '# project tweak\n';
        fs.writeFileSync(buildPath, changed);
        const reviewPath = path.join(p.root, '.github/workflows/fleet-review.yml');
        fs.writeFileSync(reviewPath, 'name: custom\n');

        const third = invoke(p);
        assert.equal(third.code, 0, third.all);
        assert.match(third.stdout, /Updated fleet-supervise\.yml/);
        assert.match(third.stdout, /Kept fleet-preflight\.yml/);
        assert.match(third.stdout, /Kept fleet-check\.yml/);
        const sup = parseYaml(fs.readFileSync(supPath, 'utf8'));
        assert.equal(sup.on.schedule[0].cron, '0 * * * *');
        assert.equal(fs.readFileSync(buildPath, 'utf8'), changed);
        assert.equal(fs.readFileSync(reviewPath, 'utf8'), 'name: custom\n');
        assert.match(third.all, /fleet-build\.yml/);
        assert.match(third.all, /fleet-review\.yml/);
        assert.match(third.all, /delete/i);
      } finally {
        p.cleanup();
      }
    });

    test('PUBLIC and no-answer refuse leaving project untouched; safe option overrides with warning; INTERNAL allowed', async () => {
      const scenarios = [{ visibility: 'PUBLIC', expectRefusal: true }, { ghFails: true, expectRefusal: true }, { visibility: 'INTERNAL', expectRefusal: false }];
      await mapLimit(scenarios, 3, async ({ expectRefusal, ...opts }) => {
        const p = makeTempRepo({ delivery: fleetDelivery(), ...opts });
        try {
          if (!expectRefusal) {
            const r = await invokeAsync(p);
            assert.equal(r.code, 0, r.all);
            assert.deepEqual(Object.keys(installedWorkflows(p.root)).sort(), EXPECTED_TEMPLATES);
            return;
          }
          const r = await invokeAsync(p);
          assert.equal(r.code, 1, r.all);
          assert.match(r.all, /anyone could run code/i);
          assert.equal(fs.existsSync(path.join(p.root, '.agents')), false);
          assert.equal(fs.existsSync(path.join(p.root, '.claude')), false);
          assert.equal(fs.existsSync(path.join(p.root, 'AGENTS.md')), false);
          assert.equal(fs.existsSync(path.join(p.root, '.gitattributes')), false);
          assert.equal(fs.existsSync(path.join(p.root, '.github')), false);

          const allowed = await invokeAsync(p, [safeOpt]);
          assert.equal(allowed.code, 0, allowed.all);
          assert.match(allowed.all, /anyone could run code/i);
          assert.deepEqual(Object.keys(installedWorkflows(p.root)).sort(), EXPECTED_TEMPLATES);
        } finally {
          p.cleanup();
        }
      });
    });

    test('bad timer, bad timeout, bad working_branch, or bad fleet_check_workflow refused by name, leaving project untouched', async () => {
      const cases = [
        { extra: ['fleet_supervise_every_minutes: 7'], expect: /fleet_supervise_every_minutes/ },
        { extra: ['fleet_job_timeout_minutes: 5'], expect: /fleet_job_timeout_minutes/ },
        { extra: ['fleet_job_timeout_minutes: 2000'], expect: /fleet_job_timeout_minutes/ },
        { extra: ['fleet_job_timeout_minutes: abc'], expect: /fleet_job_timeout_minutes/ },
        { extra: ['working_branch: bad:name'], expect: /working_branch/ },
        { extra: ['working_branch: '], expect: /working_branch/ },
        { extra: ['fleet_check_workflow: maybe'], expect: /fleet_check_workflow/ },
      ];
      await mapLimit(cases, 4, async (c) => {
        const p = makeTempRepo({ delivery: fleetDelivery(c.extra) });
        try {
          const r = await invokeAsync(p);
          assert.equal(r.code, 1, `${c.extra}: ${r.all}`);
          assert.match(r.all, c.expect);
          assert.equal(fs.existsSync(path.join(p.root, '.agents')), false);
          assert.equal(fs.existsSync(path.join(p.root, '.github')), false);
        } finally {
          p.cleanup();
        }
      });
    });

    test('refuses unknown option and second folder', async () => {
      const p = makeTempRepo({ delivery: null });
      try {
        const [r, r2] = await Promise.all([
          invokeAsync(p, [kind === 'sh' ? '--no-such-option' : '-NoSuchOption']),
          invokeAsync(p, [p.outside]),
        ]);
        assert.equal(r.code, 1, r.all);
        assert.equal(r2.code, 1, r2.all);
      } finally {
        p.cleanup();
      }
    });

    test('fleet on refuses Node older than 22 before writing anything', () => {
      const p = makeTempRepo({ delivery: fleetDelivery() });
      try {
        // Print directly without calling node, so putting p.bin first on PATH does not recurse.
        fs.writeFileSync(path.join(p.bin, 'node'), '#!/bin/sh\nif [ "$1" = "-v" ]; then echo v20.11.0; else echo 20.11.0; fi\n', { mode: 0o755 });
        fs.writeFileSync(path.join(p.bin, 'node.cmd'), '@echo off\r\nif "%~1"=="-v" (echo v20.11.0) else (echo 20.11.0)\r\n');
        const r = invoke(p);
        assert.equal(r.code, 1, r.all);
        assert.match(r.all, /Node 22/i);
        assert.equal(fs.existsSync(path.join(p.root, '.agents')), false);
        assert.equal(fs.existsSync(path.join(p.root, '.github')), false);
      } finally {
        p.cleanup();
      }
    });

    test('misspelt fleet: is refused before Node runs, leaving project untouched', () => {
      const refusal = (line, wrote) =>
        `delivery.yml line ${line}: '${wrote}:' is not read. Write 'fleet:', in this letter case and with no space before the colon.`;
      const cases = [
        ['fleet : on\n', [refusal(1, 'fleet ')]],
        ['fleet\t: on\n', [refusal(1, 'fleet\t')]],
        ['Fleet: on\n', [refusal(1, 'Fleet')]],
        ['FLEET: on\n', [refusal(1, 'FLEET')]],
        ['\uFEFFFleet : on\n', [refusal(1, 'Fleet ')]],
        ['fleet: on\nfleet : off\n', [refusal(2, 'fleet ')]],
      ];
      for (const [delivery, expected] of cases) {
        const p = makeTempRepo({ delivery });
        try {
          fs.writeFileSync(path.join(p.bin, 'node'), '#!/bin/sh\necho NODE-CALLED >&2\nexit 99\n', { mode: 0o755 });
          fs.writeFileSync(path.join(p.bin, 'node.cmd'), '@echo off\r\necho NODE-CALLED 1>&2\r\nexit /b 99\r\n');
          const r = invoke(p);
          assert.equal(r.code, 1, `${JSON.stringify(delivery)}: ${r.all}`);
          assert.equal(r.stdout, '', `${JSON.stringify(delivery)}: expected empty stdout`);
          assert.deepEqual(r.stderr.split(/\r?\n/).filter(Boolean), expected, JSON.stringify(delivery));
          assert.equal(fs.existsSync(path.join(p.root, '.agents')), false);
          assert.equal(fs.existsSync(path.join(p.root, '.claude')), false);
          assert.equal(fs.existsSync(path.join(p.root, '.github')), false);
          assert.equal(fs.existsSync(path.join(p.root, 'AGENTS.md')), false);
          assert.equal(fs.existsSync(path.join(p.root, '.gitattributes')), false);
        } finally {
          p.cleanup();
        }
      }
      // Commented, indented, or NBSP lines are not refused as misspelt fleet:.
      const pOk = makeTempRepo({ delivery: '# fleet : on\n  fleet : on\nfleet\u00a0: on\nfleet: off\n' });
      try {
        const r = invoke(pOk);
        assert.equal(r.code, 0, r.all);
        assert.doesNotMatch(r.all, /is not read/);
      } finally {
        pOk.cleanup();
      }
    });
  });
}

test('install.sh and install.ps1 write byte-identical workflow files', () => {
  assert.ok(firstInstalled.sh && firstInstalled.ps1, 'both installer install tests must run first');
  assert.deepEqual(firstInstalled.sh, firstInstalled.ps1);
});
