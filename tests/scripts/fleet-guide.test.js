'use strict';
// Checks that delivery.example.yml, references/fleet.md and the scripts agree.
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { makeProject, fakeGh, fakeAgent, minimalPath, preflightRules, rulesFor, runScript } = require('./harness');

const repoRoot = path.resolve(__dirname, '../..');
const skillDir = path.join(repoRoot, 'skill/parallel-delivery');
const scriptsDir = path.join(skillDir, 'scripts');
const workflowsDir = path.join(skillDir, 'templates/workflows');
const examplePath = path.join(skillDir, 'delivery.example.yml');
const guidePath = path.join(skillDir, 'references/fleet.md');
const settings = require(path.join(scriptsDir, 'fleet/settings.cjs'));

function read(file) {
  return fs.readFileSync(file, 'utf8');
}

function allScriptSource() {
  const files = [];
  for (const name of fs.readdirSync(scriptsDir)) {
    const full = path.join(scriptsDir, name);
    if (fs.statSync(full).isFile() && /\.(cjs|sh|ps1)$/.test(name)) files.push(full);
  }
  const fleetDir = path.join(scriptsDir, 'fleet');
  for (const name of fs.readdirSync(fleetDir)) {
    const full = path.join(fleetDir, name);
    if (fs.statSync(full).isFile() && name.endsWith('.cjs')) files.push(full);
  }
  return files.map((f) => ({ name: path.relative(scriptsDir, f).replace(/\\/g, '/'), text: read(f) }));
}

function exampleFleetKeys(text) {
  const keys = [];
  for (const raw of text.split(/\r?\n/)) {
    const m = /^(fleet|work_modes|coordinator_agent|overlap_ignore|fleet_[a-z_]+):/.exec(raw);
    if (m) keys.push(m[1]);
  }
  return keys;
}

function templateWorkflowMeta(text) {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  let runsOn = null;
  const inputs = [];
  let inDispatch = false;
  let inInputs = false;
  let currentInput = null;
  for (const line of lines) {
    const runsMatch = /^\s*runs-on:\s*(.+)$/.exec(line);
    if (runsMatch) {
      const raw = runsMatch[1].trim();
      if (raw.startsWith('[') && raw.endsWith(']')) {
        runsOn = raw.slice(1, -1).split(',').map((item) => {
          const clean = item.trim().replace(/^["']|["']$/g, '');
          if (clean === 'server-${{ inputs.server }}') return 'server-<name>';
          if (clean === 'agent-${{ inputs.agent }}') return 'agent-<tool>';
          return clean;
        });
      } else if (raw === '${{ fromJSON(inputs.runner) }}') {
        runsOn = ['fleet', 'server-<name>', 'agent-<tool>'];
      }
    }
    if (/^  workflow_dispatch:\s*$/.test(line)) {
      inDispatch = true;
      inInputs = false;
      currentInput = null;
      continue;
    }
    if (inDispatch) {
      if (/^[^\s]/.test(line) || /^  [a-z_]+:/.test(line)) {
        inDispatch = false;
        inInputs = false;
        currentInput = null;
      } else if (/^    inputs:\s*$/.test(line)) {
        inInputs = true;
      } else if (inInputs) {
        const inputMatch = /^      ([a-z_]+):\s*$/.exec(line);
        if (inputMatch) {
          currentInput = { name: inputMatch[1], required: false };
          inputs.push(currentInput);
        } else if (currentInput) {
          const reqMatch = /^        required:\s*(true|false)\s*$/.exec(line);
          if (reqMatch) currentInput.required = reqMatch[1] === 'true';
        }
      }
    }
  }
  return { runsOn, inputs };
}

function guideRunnerLabels(guide) {
  const map = new Map();
  for (const line of guide.split(/\r?\n/)) {
    const m = /^\|\s*`(fleet-[a-z-]+\.yml)`\s*\|[^|]*\|([^|]*)\|/.exec(line);
    if (!m) continue;
    const labels = [...m[2].matchAll(/`([^`]+)`/g)].map((x) => x[1]);
    map.set(m[1], labels);
  }
  return map;
}

function guideInputsAfter(guide, headingMarker) {
  const lines = guide.split(/\r?\n/);
  const start = lines.findIndex((l) => l.includes(headingMarker));
  if (start < 0) return null;
  const header = lines.findIndex((l, i) => i > start && /^\|\s*Input\s*\|\s*Required\s*\|/i.test(l));
  if (header < 0) return null;
  const inputs = [];
  for (let i = header + 2; i < lines.length; i += 1) {
    const m = /^\|\s*`([a-z_]+)`\s*\|\s*(yes|no)\s*\|/i.exec(lines[i]);
    if (!m) break;
    inputs.push({ name: m[1], required: m[2].toLowerCase() === 'yes' });
  }
  return inputs;
}

describe('delivery.example.yml fleet settings', () => {
  test('every fleet setting in delivery.example.yml is read by a script', () => {
    const keys = exampleFleetKeys(read(examplePath));
    assert.ok(keys.includes('fleet'), 'delivery.example.yml must include fleet:');
    const sources = allScriptSource();
    const unread = keys.filter((key) => {
      if (key === 'fleet') return !sources.some((s) => /get\('fleet'\)|\.fleet\b/.test(s.text));
      return !sources.some((s) => s.text.includes(`'${key}'`) || s.text.includes(`"${key}"`) || s.text.includes(`key === '${key}'`));
    });
    assert.deepEqual(unread, [], `fleet settings in delivery.example.yml not read by any script: ${unread.join(', ')}`);
  });

  test('every fleet_* key read by settings.cjs, fleet-job.cjs and fleet-workflows.cjs is in delivery.example.yml', () => {
    const exampleKeys = new Set(exampleFleetKeys(read(examplePath)));
    const readKeys = new Set();
    for (const rel of ['fleet/settings.cjs', 'fleet-job.cjs', 'fleet-workflows.cjs']) {
      const text = read(path.join(scriptsDir, rel));
      for (const m of text.matchAll(/(?:get|number|rawSetting|rawKey)\([^)]*'(fleet_[a-z_]+)'/g)) {
        readKeys.add(m[1]);
      }
    }
    assert.ok(readKeys.size > 0, 'expected to find fleet_* keys read by scripts');
    const missing = [...readKeys].filter((k) => !exampleKeys.has(k));
    assert.deepEqual(missing, [], `fleet_* keys read by scripts missing from delivery.example.yml: ${missing.join(', ')}`);
  });

  test('delivery.example.yml does not add unimplemented fleet_build_hours or fleet_check_image', () => {
    const text = read(examplePath);
    assert.doesNotMatch(text, /^fleet_build_hours:/m);
    assert.doesNotMatch(text, /^fleet_check_image:/m);
  });

  test('settings.cjs reads fleet off and the defaults from delivery.example.yml', () => {
    const cfg = settings.parse(read(examplePath));
    assert.equal(cfg.fleet, 'off');
    assert.equal(cfg.coordinator, null);
    assert.equal(cfg.maxAttempts, 2);
    assert.equal(cfg.maxRounds, 2);
    assert.equal(cfg.cardDays, 14);
    assert.equal(cfg.jobTimeout, 120);
    assert.deepEqual(cfg.overlapIgnore, ['CHANGELOG.md']);
  });
});

describe('references/fleet.md matches the repository', () => {
  test('every script, workflow file, label and CLI option named in the guide exists', () => {
    assert.ok(fs.existsSync(guidePath), 'skill/parallel-delivery/references/fleet.md must exist');
    const guide = read(guidePath);
    const sources = allScriptSource();
    const byName = new Map(sources.map((s) => [path.basename(s.name), s.text]));
    const combined = sources.map((s) => s.text).join('\n');

    // Script names
    const scriptMatches = [...guide.matchAll(/\b((?:fleet-(?:pass|job|server|slot|workflows)|work-on)\.cjs|(?:preflight|status|release-check|wait-and-merge|usage)\.(?:sh|ps1))\b/g)];
    const scriptNames = [...new Set(scriptMatches.map((m) => m[1]))];
    assert.ok(scriptNames.length >= 6, `expected fleet scripts to be named in guide, found: ${scriptNames.join(', ')}`);
    for (const name of scriptNames) {
      assert.ok(fs.existsSync(path.join(scriptsDir, name)), `guide names missing script: ${name}`);
    }

    // Workflow files (excluding fleet-ci.yml, which the guide names as an example of a project's own workflow)
    const wfNames = [...new Set([...guide.matchAll(/\b(fleet-[a-z-]+\.yml)\b/g)].map((m) => m[1]))]
      .filter((wf) => wf !== 'fleet-ci.yml');
    assert.ok(wfNames.length >= 4, `expected workflow files named in guide, found: ${wfNames.join(', ')}`);
    for (const wf of wfNames) {
      assert.ok(fs.existsSync(path.join(workflowsDir, wf)), `guide names missing workflow template: ${wf}`);
    }

    // Labels named in the guide
    const expectedLabels = ['fleet', 'in-progress', 'overlap', 'needs-attention', 'working-branch-red', 'agent-ready', 'human-only', 'needs-decision', 'supervisor', 'fleet-check'];
    for (const label of expectedLabels) {
      assert.ok(guide.includes(`\`${label}\``), `guide should mention label \`${label}\``);
      const present = combined.includes(label) || read(examplePath).includes(label);
      assert.ok(present, `label ${label} named in guide is missing from scripts and delivery.example.yml`);
    }

    // CLI options named with a .cjs script in the guide
    const lines = guide.split(/\r?\n/);
    for (const line of lines) {
      const m = /\b((?:fleet-(?:pass|job|server|slot|workflows)|work-on)\.cjs)\b(.*)$/.exec(line);
      if (!m) continue;
      const [, scriptName, rest] = m;
      const src = byName.get(scriptName) || '';
      for (const optMatch of rest.matchAll(/(?:^|\s)(--[a-z][a-z0-9-]*)\b/g)) {
        const opt = optMatch[1];
        if (opt === '--help') continue;
        // Skip gh/git/runner flags appearing after a shell pipe or separate command.
        if (rest.slice(0, optMatch.index).includes('|') || rest.slice(0, optMatch.index).includes('`')) continue;
        assert.ok(src.includes(opt), `guide passes ${opt} to ${scriptName}, but ${scriptName} does not mention it`);
      }
    }
  });

  test('workflow runner labels and inputs in the guide equal their templates', () => {
    const guide = read(guidePath);
    const guideLabels = guideRunnerLabels(guide);
    const rulesSrc = read(path.join(scriptsDir, 'fleet/rules.cjs'));
    const templateFiles = fs.readdirSync(workflowsDir).filter((f) => f.endsWith('.yml')).sort();

    assert.ok(templateFiles.length >= 5, `expected workflow templates, found: ${templateFiles.join(', ')}`);
    assert.ok(
      rulesSrc.includes("const runnerOf = (server, tool) => ['fleet', `server-${server}`, `agent-${tool}`];"),
      'rules.cjs runnerOf must match the normalized dynamic runner labels checked here',
    );

    for (const file of templateFiles) {
      const meta = templateWorkflowMeta(read(path.join(workflowsDir, file)));
      assert.ok(meta.runsOn && meta.runsOn.length > 0, `could not parse runs-on from ${file}`);
      assert.ok(guideLabels.has(file), `guide runner table is missing ${file}`);
      assert.deepEqual(
        [...guideLabels.get(file)].sort(),
        [...meta.runsOn].sort(),
        `runner labels for ${file} in references/fleet.md do not match its template`,
      );
      if (file === 'fleet-preflight.yml') {
        const tableInputs = guideInputsAfter(guide, 'Run **`fleet-preflight.yml`**');
        assert.ok(tableInputs !== null, 'guide is missing the fleet-preflight.yml inputs table');
        assert.deepEqual(
          tableInputs,
          meta.inputs,
          'inputs for fleet-preflight.yml in references/fleet.md do not match its template',
        );
      } else if (file === 'fleet-supervise.yml' || file === 'fleet-check.yml') {
        assert.deepEqual(meta.inputs, [], `${file} gained workflow_dispatch inputs; document them in references/fleet.md`);
      }
    }
  });

  test('guide documents trust limits, check rule, slots, tools, kept branches, setup order and runner commands', () => {
    const guide = read(guidePath);
    const section = (num) => {
      const m = new RegExp(`^## ${num}\\. [^\\n]*\\n([\\s\\S]*?)(?=^## \\d+\\. |(?![\\s\\S]))`, 'm').exec(guide);
      assert.ok(m, `missing section ${num}`);
      return m[1];
    };

    // Sections 3 and 13: push-access risk for self-hosted fleet runners.
    for (const n of [3, 13]) {
      const s = section(n);
      assert.match(s, /push a workflow file/i, `section ${n} should warn about pushing workflow files`);
      assert.match(s, /fleet-check/, `section ${n} should clarify what fleet-check does not stop`);
      assert.match(s, /trust\s+with\s+the\s+`fleet`\s+account/i, `section ${n} should limit push access to trusted people`);
    }

    // Section 4: git, Node 22+ and tmux installed before fleet-server.cjs check.
    const s4 = section(4);
    assert.ok(s4.indexOf('Node 22+') < s4.indexOf('fleet-server.cjs check'), 'section 4 must install Node 22+ before calling fleet-server.cjs check');
    assert.match(s4, /clone of the project/i);

    // Section 7: five template names, unlimited push/pull_request, whole command.
    const s7 = section(7);
    assert.match(s7, /fleet-ci\.yml/);
    assert.match(s7, /unlimited/i);
    assert.match(s7, /branches:\s*\['\*\*'\]/);
    assert.match(s7, /whole command/i);

    // Section 9: check workflow slot and suffix.
    const s9 = section(9);
    assert.match(s9, /600 \+ issue % 600/);
    assert.match(s9, /_c<slot>/);
    assert.match(s9, /run number/i);

    // Section 12 and 14: fleet-kept, sudo svc.sh, non-root config.sh remove.
    const s12 = section(12);
    assert.match(s12, /fleet-kept\/<issue>-<brief>/);
    assert.match(s12, /sudo \.\/svc\.sh status/);
    const s14 = section(14);
    assert.match(s14, /sudo bash -c 'cd \/home\/<user>\/actions-runner-<name> && \.\/svc\.sh stop'/);
    assert.match(s14, /sudo -u <user> -H bash -c 'cd \/home\/<user>\/actions-runner-<name> && \.\/config\.sh remove --token <REMOVE_TOKEN>'/);

    // Section 13: tools, agent_command caveat, Claude user settings.
    const s13 = section(13);
    assert.match(s13, /only `claude`, `codex` and `agy`/i);
    assert.match(s13, /no list knows every flag/i);
    assert.match(s13, /\.claude\/settings\.json/);
    assert.match(s13, /AGENTS\.md/);
  });

  test('guide documents who may push and what push access gives away', () => {
    const guide = read(guidePath);
    const m = /^#{2,3} (?:\d+\. )?Who may push: what push access gives away\r?\n([\s\S]*?)(?=^#{2,3} |(?![\s\S]))/m.exec(guide);
    assert.ok(m, 'missing "Who may push: what push access gives away" section');
    const s = m[1];
    assert.match(s, /push access/i);
    assert.match(s, /setup_command/);
    assert.match(s, /check_command/);
    assert.match(s, /\bRead\b[\s\S]*organisation/i);
    assert.match(s, /counts only when its author can push to the repository, or is the account the script runs as/);
    assert.doesNotMatch(s, /A limit today|can still pass a review/i);
    assert.match(s, /Run workflows from fork pull requests[^\n.]*\bOFF\b/i);
    assert.match(s, /\bend\b[^\n.]*sign-ins/i);
  });
});

describe('the five shell/PowerShell scripts accept delivery.example.yml', () => {
  const exampleText = read(examplePath);
  const scripts = [
    ['usage', []],
    ['status', []],
    ['release-check', []],
    ['wait-and-merge', ['7']],
    ['preflight', null],
  ];

  for (const kind of ['sh', 'ps1']) {
    test(`all five .${kind} scripts report no misspelt key for delivery.example.yml`, () => {
      const p = makeProject();
      try {
        fs.writeFileSync(path.join(p.root, 'delivery.yml'), exampleText);
        p.git('commit', '-q', '-am', 'use delivery.example.yml');
        p.git('push', '-q', 'origin', 'dev', 'dev:refs/heads/main');
        const bin = fakeGh(p.outside, [
          { match: /^pr list --state open --json number,title/, out: 'open pull requests' },
          { match: /^issue list/, out: 'open issues' },
          ...preflightRules(kind),
          ...rulesFor(kind, { comments: [] }),
        ]);
        fakeAgent(bin, p.outside, 'claude', 'ok');
        fakeAgent(bin, p.outside, 'codex', 'ok');
        const env = {
          PATH: minimalPath(bin),
          AGENT_MONITOR_HOME: p.outside,
          PARALLEL_DELIVERY_CODEX_HOME: path.join(p.tmp, 'codex'),
          PARALLEL_DELIVERY_CLAUDE_PROJECTS: path.join(p.tmp, 'claude-projects'),
          PARALLEL_DELIVERY_CLAUDE_USAGE_FILE: path.join(p.tmp, 'claude-usage.json'),
        };
        for (const [script, baseArgs] of scripts) {
          const args = script === 'preflight' ? [kind === 'sh' ? '--quick' : '-Quick'] : baseArgs;
          const r = runScript(kind, args, { root: p.root, bin, script, env });
          assert.doesNotMatch(r.all, /is not read/, `${script}.${kind} reported a misspelt key:\n${r.all}`);
        }
      } finally {
        p.cleanup();
      }
    });
  }
});
