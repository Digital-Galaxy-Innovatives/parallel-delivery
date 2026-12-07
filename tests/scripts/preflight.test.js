'use strict';
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { makeProject, fakeGh, fakeAgent, preflightRules, runScript, startHealthServer, minimalPath } = require('./harness');

// A throwaway project with a fake gh and fake agents, and a monitor install the script can find.
// opts: deliveryExtra (replaces the default agents lines), rules (preflightRules options), agents ({tool: behaviour}),
// project (makeProject options), env, noMonitor, minimal (PATH without real agent tools).
function setup(kind, opts = {}) {
  const extra = opts.deliveryExtra ?? 'agents: fakeok\nagent_command_fakeok: fakeok';
  const p = makeProject({ ...opts.project, deliveryExtra: extra });
  if (opts.more) {
    // Override settings the test project already has (project, health_url, deploy_command), add the others; committed,
    // so the project starts clean.
    const f = path.join(p.root, 'delivery.yml');
    let text = fs.readFileSync(f, 'utf8');
    for (const l of opts.more.split('\n')) {
      const key = l.split(':')[0];
      const re = new RegExp(`^${key}:.*$`, 'm');
      text = re.test(text) ? text.replace(re, l) : `${text}${l}\n`;
    }
    fs.writeFileSync(f, text);
    p.git('commit', '-q', '-am', 'settings');
  }
  const bin = fakeGh(p.outside, preflightRules(kind, opts.rules));
  for (const [tool, beh] of Object.entries(opts.agents ?? { fakeok: 'ok' })) fakeAgent(bin, p.outside, tool, beh);
  const monitor = path.join(p.tmp, 'monitor-home');
  if (!opts.noMonitor) {
    fs.mkdirSync(path.join(monitor, 'src'), { recursive: true });
    fs.writeFileSync(path.join(monitor, 'src', 'index.js'), '');
  }
  const env = { AGENT_MONITOR_HOME: monitor, ...(opts.minimal ? { PATH: minimalPath(bin) } : {}), ...opts.env };
  const branches = () => p.git('branch', '--list', '--format=%(refname:short)');
  const before = branches();
  return {
    ...p,
    bin,
    run: (...args) => runScript(kind, args, { root: p.root, bin, script: 'preflight', env }),
    // The project's working tree, branches and remote are as they were, and no probe folder is left beside it.
    untouched: () => {
      assert.equal(p.git('status', '--porcelain'), '', 'working tree changed');
      assert.equal(branches(), before, 'branches changed');
      const left = fs.readdirSync(path.dirname(p.root)).filter((n) => n.includes('-preflight-'));
      assert.deepEqual(left, [], 'probe folder left behind');
    },
  };
}

const line = (status, area) => new RegExp(`^${status.padEnd(4)} ${area}: `, 'm');
const quick = (kind) => (kind === 'sh' ? '--quick' : '-Quick');

for (const kind of ['sh', 'ps1']) {
  describe(`preflight.${kind}`, () => {
    const scenario = (name, opts, body) => test(name, async () => {
      const p = setup(kind, typeof opts === 'function' ? {} : opts);
      try { await (typeof opts === 'function' ? opts : body)(p); } finally { p.cleanup(); }
    });

    // ---- project checks ----
    scenario('ready_project', (p) => {
      const r = p.run(quick(kind));
      assert.equal(r.code, 0, r.all);
      for (const area of ['settings', 'git', 'github', 'labels', 'check', 'monitor']) assert.match(r.stdout, line('OK', area), area);
      assert.match(r.stdout, /^Ready\. Agents that passed: fakeok\. Probes skipped \(--quick\)\.$/m);
      p.untouched();
    });

    scenario('no_delivery_yml', (p) => {
      fs.rmSync(path.join(p.root, 'delivery.yml'));
      const r = p.run(quick(kind));
      assert.equal(r.code, 1, r.all);
      assert.match(r.stdout, /^FAIL settings: no delivery\.yml/m);
    });

    scenario('placeholder_values', { more: 'project: My Project' }, (p) => {
      const r = p.run(quick(kind));
      assert.equal(r.code, 0, r.all);
      assert.match(r.stdout, /^WARN settings: .*My Project/m);
    });

    scenario('crlf_settings', (p) => {
      const f = path.join(p.root, 'delivery.yml');
      fs.writeFileSync(f, fs.readFileSync(f, 'utf8').replace(/\r?\n/g, '\r\n'));
      const r = p.run(quick(kind));
      assert.equal(r.code, 0, r.all);
      assert.match(r.stdout, line('OK', 'git'));
    });

    scenario('no_push_permission', { rules: { permission: 'READ' } }, (p) => {
      const r = p.run(quick(kind));
      assert.equal(r.code, 1, r.all);
      assert.match(r.stdout, /^FAIL github: .*READ/m);
    });

    scenario('gh_signed_out', { rules: { auth: false } }, (p) => {
      const r = p.run(quick(kind));
      assert.equal(r.code, 1, r.all);
      assert.match(r.stdout, line('FAIL', 'github'));
      assert.match(r.stdout, /^\s+fix: gh auth login/m);
    });

    scenario('missing_label', { rules: { labels: ['agent-ready', 'human-only'] } }, (p) => {
      const r = p.run(quick(kind));
      assert.equal(r.code, 0, r.all);
      assert.match(r.stdout, /^WARN labels: .*needs-decision/m);
      assert.match(r.stdout, /^\s+fix: gh label create needs-decision/m);
    });

    scenario('check_program_missing', { project: { checkCommand: 'nosuchprogram run' } }, (p) => {
      const r = p.run(quick(kind));
      assert.equal(r.code, 1, r.all);
      assert.match(r.stdout, /^FAIL check: .*nosuchprogram/m);
    });

    test('health_down', async () => {
      const server = await startHealthServer(500);
      const p = setup(kind, { more: `health_url: ${server.url}` });
      try {
        const r = p.run(quick(kind));
        assert.equal(r.code, 1, r.all);
        assert.match(r.stdout, line('FAIL', 'server'));
      } finally { server.stop(); p.cleanup(); }
    });

    test('health_up', async () => {
      const server = await startHealthServer(200);
      const p = setup(kind, { more: `health_url: ${server.url}` });
      try {
        const r = p.run(quick(kind));
        assert.equal(r.code, 0, r.all);
        assert.match(r.stdout, line('OK', 'server'));
      } finally { server.stop(); p.cleanup(); }
    });

    scenario('deploy_program_missing', { more: 'deploy_command: nosuchdeploy go' }, (p) => {
      const r = p.run(quick(kind));
      assert.equal(r.code, 1, r.all);
      assert.match(r.stdout, /^FAIL server: .*nosuchdeploy/m);
    });

    scenario('defect_form_missing', { more: 'defect_form: .github/ISSUE_TEMPLATE/defect.yml' }, (p) => {
      const r = p.run(quick(kind));
      assert.equal(r.code, 0, r.all);
      assert.match(r.stdout, line('WARN', 'defects'));
    });

    scenario('monitor_missing', { noMonitor: true }, (p) => {
      const r = p.run(quick(kind));
      assert.equal(r.code, 0, r.all);
      assert.match(r.stdout, line('WARN', 'monitor'));
      assert.match(r.stdout, /^\s+fix: .*install-monitor/m);
    });

    scenario('no_agents', { deliveryExtra: '' }, (p) => {
      const r = p.run(quick(kind));
      assert.equal(r.code, 1, r.all);
      assert.match(r.stdout, /^FAIL agents: no agents listed/m);
      assert.match(r.stdout, /^\s+fix: add a line agents: /m);
    });

    scenario('path_with_space', { project: { dirName: 'my project' } }, (p) => {
      const r = p.run(quick(kind));
      assert.equal(r.code, 0, r.all);
      assert.match(r.stdout, line('OK', 'git'));
      assert.match(r.stdout, /^Ready\./m);
    });

    scenario('help', (p) => {
      const r = p.run(kind === 'sh' ? '--help' : '-Help');
      assert.equal(r.code, 0, r.all);
      assert.match(r.stdout, /Usage: preflight/);
    });
  });
}

module.exports = { setup, line, quick };
