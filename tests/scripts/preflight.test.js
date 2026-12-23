'use strict';
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { makeProject, fakeGh, fakeAgent, preflightRules, runScript, startHealthServer, minimalPath, opt } = require('./harness');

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
  const usageFile = path.join(p.tmp, 'claude-usage.json');
  const env = {
    AGENT_MONITOR_HOME: monitor,
    PARALLEL_DELIVERY_CODEX_HOME: path.join(p.tmp, 'codex'),
    PARALLEL_DELIVERY_CLAUDE_PROJECTS: path.join(p.tmp, 'claude-projects'),
    PARALLEL_DELIVERY_CLAUDE_USAGE_FILE: usageFile,
    PARALLEL_DELIVERY_USAGE_NOW: String(Date.parse('2030-06-15T12:00:00Z') / 1000),
    ...(opts.minimal ? { PATH: minimalPath(bin) } : {}),
    ...opts.env,
  };
  const branches = () => p.git('branch', '--list', '--format=%(refname:short)');
  const before = branches();
  return {
    ...p,
    bin,
    usageFile,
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

    scenario('usage_warnings_are_advisory', { deliveryExtra: 'agents: claude', agents: { claude: 'ok' } }, (p) => {
      const missing = p.run(quick(kind));
      assert.equal(missing.code, 0, missing.all);
      assert.match(missing.stdout, /^WARN usage: Claude usage file is missing/m);
      assert.match(missing.stdout, /^WARN usage: claude unknown /m);

      fs.writeFileSync(p.usageFile, JSON.stringify({
        updated_at: '2030-06-15T06:00:00Z',
        seven_day: { used_percentage: 95, resets_at: '2030-06-17T12:00:00Z' },
      }));
      const stale = p.run(quick(kind));
      assert.equal(stale.code, 0, stale.all);
      assert.match(stale.stdout, /^WARN usage: Claude usage file is stale or unreadable/m);
      assert.match(stale.stdout, /^WARN usage: claude over .*week 95%/m);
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

    // ---- agents and the probe ----
    // A 60 s limit: a busy machine can take more than 5 s for a fake probe. Only the hang test uses 5 s.
    const agentsOpts = (agents, behaviours, extra = '', limit = 60) => ({
      deliveryExtra: `agents: ${agents}\npreflight_timeout_seconds: ${limit}${extra ? `\n${extra}` : ''}`,
      agents: behaviours,
    });

    scenario('agent_ok', agentsOpts('codex:gpt-test', { codex: 'ok' }), (p) => {
      const r = p.run();
      assert.equal(r.code, 0, r.all);
      assert.match(r.stdout, line('OK', 'agent codex:gpt-test'));
      const c = calls(p, 'codex');
      assert.equal(c.length, 1, r.all);
      assert.match(c[0].join(' '), /^exec --sandbox workspace-write -m gpt-test In this folder/);
      const prompt = c[0][c[0].length - 1];
      assert.match(prompt, /^In this folder: run `git status --short`/);
      assert.match(prompt, /git push --dry-run origin HEAD:refs\/heads\/preflight\/codex-gpt-test`/);
      assert.match(r.stdout, /^Ready\. Agents that passed: codex:gpt-test\.$/m);
      p.untouched();
    });

    const causes = {
      sandbox: [/the tool's sandbox blocks running commands/, /never a bypass option/],
      network: [/the tool's sandbox blocks the network/, /allow network/],
      credits: [/out of allowance/, /wait for the reset/],
      model: [/model refused/, /choose another model/],
      lazy: [/the probe did not finish its steps/, null],
      hang: [/no answer within 5 s/, /rerun with -{1,2}[Aa]gent codex/],
      // Texts the real tools printed (Claude in acceptEdits mode; Codex in its workspace-write sandbox).
      approval: [/the tool's permission mode stops it running commands/, /never a bypass option/],
      gitdir: [/the tool's sandbox cannot write the repository's \.git folder/, /--add-dir/],
      proxy: [/the tool's sandbox blocks the network/, /network_access=true/],
    };
    for (const [beh, [message, fix]] of Object.entries(causes)) {
      scenario(`probe_${beh}`, agentsOpts('codex', { codex: beh }, '', beh === 'hang' ? 5 : 60), async (p) => {
        const r = p.run();
        assert.equal(r.code, 1, r.all);
        assert.match(r.stdout, new RegExp(`^FAIL agent codex: ${message.source}`, 'm'));
        if (fix) assert.match(r.stdout, new RegExp(`^\\s+fix: .*${fix.source}`, 'm'));
        assert.match(r.stdout, /^Not ready: 1 problem\. Agents that passed: none\.$/m);
        if (beh === 'hang') {
          for (const f of ['codex-pid', 'codex-childpid']) assert.equal(await alive(Number(p.read(f))), false, `${f} still running`);
        }
        p.untouched();
      });
    }

    // A tool that waits at --version (a custom tool that starts interactively) is stopped, not waited for forever.
    scenario('version_hang_is_stopped', agentsOpts('codex', { codex: 'versionhang' }, '', 3), (p) => {
      const r = p.run();
      assert.equal(r.code, 1, r.all);
      assert.match(r.stdout, /^FAIL agent codex: codex --version gave no answer within 3 s/m);
    });

    // gh's own "Failed to log in" inside a probe is not the agent tool's sign-in; gemini has no sign-in check of its own.
    scenario('gh_signin_not_tool', agentsOpts('gemini', { gemini: 'ghsignin' }), (p) => {
      const r = p.run();
      assert.equal(r.code, 1, r.all);
      assert.doesNotMatch(r.stdout, /not signed in/);
      assert.match(r.stdout, /^FAIL agent gemini: the probe did not finish its steps/m);
      assert.match(r.stdout, /^ {7}\| .*Failed to log in to github\.com/m);
    });

    scenario('signed_out', agentsOpts('codex', { codex: 'signedout' }), (p) => {
      const r = p.run();
      assert.equal(r.code, 1, r.all);
      assert.match(r.stdout, /^FAIL agent codex: not signed in/m);
      assert.match(r.stdout, /^\s+fix: codex login/m);
      assert.equal(calls(p, 'codex').length, 0);
    });

    scenario('not_installed', { ...agentsOpts('gemini', {}), minimal: true }, (p) => {
      const r = p.run();
      assert.equal(r.code, 1, r.all);
      assert.match(r.stdout, /^FAIL agent gemini: not installed/m);
    });

    scenario('unknown_tool', agentsOpts('mytool', {}), (p) => {
      const r = p.run();
      assert.equal(r.code, 1, r.all);
      assert.match(r.stdout, /^FAIL agent mytool: unknown tool/m);
      assert.match(r.stdout, /^\s+fix: add agent_command_mytool: /m);
    });

    scenario('custom_command', agentsOpts('mytool:m1', { mytool: 'ok' }, 'agent_command_mytool: mytool go --model {model} --effort {effort}'), (p) => {
      const r = p.run();
      assert.equal(r.code, 0, r.all);
      const c = calls(p, 'mytool');
      assert.equal(c.length, 1, r.all);
      assert.deepEqual(c[0].slice(0, -1), ['go', '--model', 'm1']);
      p.untouched();
    });

    scenario('two_models', agentsOpts('codex:a, codex:b', { codex: 'ok' }), (p) => {
      const r = p.run();
      assert.equal(r.code, 0, r.all);
      assert.match(r.stdout, line('OK', 'agent codex:a'));
      assert.match(r.stdout, line('OK', 'agent codex:b'));
      assert.equal(calls(p, 'codex').length, 2);
      p.untouched();
    });

    scenario('mixed', agentsOpts('claude, codex', { claude: 'ok', codex: 'credits' }), (p) => {
      const r = p.run();
      assert.equal(r.code, 1, r.all);
      assert.match(r.stdout, line('OK', 'agent claude'));
      assert.match(r.stdout, /^OK   agent claude: .*desktop sessions share its sign-in/m);
      assert.match(r.stdout, /^FAIL agent codex: out of allowance/m);
      assert.match(r.stdout, /Not ready: 1 problem\. Agents that passed: claude\.\s*$/);
      p.untouched();
    });

    scenario('agent_option', agentsOpts('claude, codex', { claude: 'ok', codex: 'ok' }), (p) => {
      const r = p.run(kind === 'sh' ? '--agent' : '-Agent', 'codex');
      assert.equal(r.code, 0, r.all);
      assert.match(r.stdout, line('OK', 'agent codex'));
      assert.doesNotMatch(r.stdout, /agent claude/);
      assert.equal(calls(p, 'claude').length, 0);
    });

    scenario('quick_no_probe', agentsOpts('claude, codex', { claude: 'ok', codex: 'ok' }), (p) => {
      const r = p.run(quick(kind));
      assert.equal(r.code, 0, r.all);
      assert.match(r.stdout, /^OK   agent codex: installed \(codex 9\.9\.9\), signed in; probe skipped/m);
      assert.equal(calls(p, 'claude').length + calls(p, 'codex').length, 0);
    });

    scenario('token_redacted', agentsOpts('codex', { codex: 'token' }), (p) => {
      const r = p.run();
      assert.equal(r.code, 1, r.all);
      assert.match(r.stdout, /^FAIL agent codex: the probe failed/m);
      assert.match(r.stdout, /^ {7}\| .*\[redacted-token\]/m);
      assert.doesNotMatch(r.all, /ghp_/);
    });

    scenario('ansi_colours_stripped', agentsOpts('gemini', { gemini: 'ansi' }), (p) => {
      const r = p.run();
      assert.equal(r.code, 1, r.all);
      assert.match(r.stdout, /^ {7}\| Gemini CLI is not running in a trusted directory\.$/m);
      assert.doesNotMatch(r.stdout, /\x1b/);
    });

    scenario('ordinary_output_names_no_cause', agentsOpts('codex', { codex: 'noisy' }), (p) => {
      const r = p.run();
      assert.equal(r.code, 1, r.all);
      assert.match(r.stdout, /^FAIL agent codex: the probe did not finish its steps/m);
    });

    // Something already at the probe path that is not a pre-flight worktree is never removed.
    const inTheWay = {
      plain_folder: (p, dir) => { fs.mkdirSync(dir); fs.writeFileSync(path.join(dir, 'notes.txt'), 'mine'); },
      other_repo: (p, dir) => {
        fs.mkdirSync(dir); fs.writeFileSync(path.join(dir, 'notes.txt'), 'mine');
        require('node:child_process').execFileSync('git', ['init', '-q', dir]);
      },
      own_worktree: (p, dir) => {
        p.git('worktree', 'add', '-q', '-b', 'feature/mine', dir, 'origin/dev');
        fs.writeFileSync(path.join(dir, 'notes.txt'), 'mine');
      },
    };
    for (const [name, make] of Object.entries(inTheWay)) {
      scenario(`leftover_not_probe_${name}`, agentsOpts('codex', { codex: 'ok' }), (p) => {
        const dir = path.join(path.dirname(p.root), `${path.basename(p.root)}-preflight-codex`);
        make(p, dir);
        const r = p.run();
        assert.equal(r.code, 1, r.all);
        assert.match(r.stdout, /^FAIL agent codex: a folder that is not a probe worktree is in the way/m);
        assert.equal(fs.readFileSync(path.join(dir, 'notes.txt'), 'utf8'), 'mine', 'the folder or its work was removed');
        assert.equal(calls(p, 'codex').length, 0);
      });
    }

    scenario('leftover_worktree', agentsOpts('codex', { codex: 'ok' }), (p) => {
      const left = path.join(path.dirname(p.root), `${path.basename(p.root)}-preflight-codex`);
      p.git('worktree', 'add', '-q', '-b', 'preflight/codex', left, 'origin/dev');
      const r = p.run();
      assert.equal(r.code, 0, r.all);
      assert.match(r.stdout, line('OK', 'agent codex'));
      assert.equal(calls(p, 'codex').length, 1);
      p.untouched();
    });

    scenario('model_with_slash', agentsOpts('opencode:openrouter/x/y', { opencode: 'ok' }), (p) => {
      const r = p.run();
      assert.equal(r.code, 0, r.all);
      const c = calls(p, 'opencode');
      assert.deepEqual(c[0].slice(0, -1), ['run', '-m', 'openrouter/x/y']);
      assert.match(c[0][c[0].length - 1], /HEAD:refs\/heads\/preflight\/opencode-openrouter-x-y`/);
      p.untouched();
    });

    // ---- agy ----
    scenario('agy_not_installed', { ...agentsOpts('agy', {}), minimal: true }, (p) => {
      const r = p.run();
      assert.equal(r.code, 1, r.all);
      assert.match(r.stdout, /^FAIL agent agy: not installed/m);
    });

    scenario('agy_not_signed_in', agentsOpts('agy', { agy: 'signedout' }), (p) => {
      const r = p.run();
      assert.equal(r.code, 1, r.all);
      assert.match(r.stdout, /^FAIL agent agy: not signed in/m);
      assert.match(r.stdout, /^\s+fix: agy login/m);
      assert.equal(calls(p, 'agy').length, 0);
    });

    scenario('agy_model_not_listed_is_refused_without_a_probe', agentsOpts('agy:no-such-model', { agy: 'ok' }), (p) => {
      const r = p.run();
      assert.equal(r.code, 1, r.all);
      assert.match(r.stdout, /^FAIL agent agy:no-such-model: model refused/m);
      assert.match(r.stdout, /^\s+fix: .*agy models/m);
      assert.equal(calls(p, 'agy').length, 0);
      const rq = p.run(quick(kind));
      assert.equal(rq.code, 1, rq.all);
      assert.match(rq.stdout, /^FAIL agent agy:no-such-model: model refused/m);
      assert.match(rq.stdout, /^\s+fix: .*agy models/m);
      assert.equal(calls(p, 'agy').length, 0);
    });

    scenario('agy_model_list_unreadable_still_probes', agentsOpts('agy:unlisted-model', { agy: 'modelsfail' }), (p) => {
      const r = p.run();
      assert.equal(r.code, 0, r.all);
      assert.match(r.stdout, line('OK', 'agent agy:unlisted-model'));
      const c = calls(p, 'agy');
      assert.equal(c.length, 1, r.all);
      assert.deepEqual(c[0].slice(0, -1), ['--mode', 'auto', '--model', 'unlisted-model', '-p']);
      p.untouched();
    });

    scenario('agy_model_list_empty_still_probes', agentsOpts('agy:unlisted-model', { agy: 'modelsempty' }), (p) => {
      const r = p.run();
      assert.equal(r.code, 0, r.all);
      assert.match(r.stdout, line('OK', 'agent agy:unlisted-model'));
      const c = calls(p, 'agy');
      assert.equal(c.length, 1, r.all);
      assert.deepEqual(c[0].slice(0, -1), ['--mode', 'auto', '--model', 'unlisted-model', '-p']);
      p.untouched();
    });

    scenario('agy_model_list_warning_still_probes', agentsOpts('agy:unlisted-model', { agy: 'modelswarn' }), (p) => {
      const r = p.run();
      assert.equal(r.code, 0, r.all);
      assert.match(r.stdout, line('OK', 'agent agy:unlisted-model'));
      const c = calls(p, 'agy');
      assert.equal(c.length, 1, r.all);
      assert.deepEqual(c[0].slice(0, -1), ['--mode', 'auto', '--model', 'unlisted-model', '-p']);
      p.untouched();
    });

    scenario('agy_model_listed_with_warning', agentsOpts('agy:agy-test', { agy: 'modelsokwarn' }), (p) => {
      const r = p.run();
      assert.equal(r.code, 0, r.all);
      assert.match(r.stdout, line('OK', 'agent agy:agy-test'));
      const c = calls(p, 'agy');
      assert.equal(c.length, 1, r.all);
      assert.deepEqual(c[0].slice(0, -1), ['--mode', 'auto', '--model', 'agy-test', '-p']);
      p.untouched();
    });

    scenario('agy_passes', agentsOpts('agy:agy-test', { agy: 'ok' }), (p) => {
      const r = p.run();
      assert.equal(r.code, 0, r.all);
      assert.match(r.stdout, line('OK', 'agent agy:agy-test'));
      const c = calls(p, 'agy');
      assert.equal(c.length, 1, r.all);
      assert.deepEqual(c[0].slice(0, -1), ['--mode', 'auto', '--model', 'agy-test', '-p']);
      assert.match(c[0][c[0].length - 1], /^In this folder: run `git status --short`/);
      assert.match(r.stdout, /^Ready\. Agents that passed: agy:agy-test\.$/m);
      assert.doesNotMatch(r.all, /--dangerously-skip-permissions/);
      p.untouched();
    });

    scenario('agy_without_model', agentsOpts('agy', { agy: 'ok' }), (p) => {
      const r = p.run();
      assert.equal(r.code, 0, r.all);
      assert.match(r.stdout, line('OK', 'agent agy'));
      const c = calls(p, 'agy');
      assert.equal(c.length, 1, r.all);
      assert.deepEqual(c[0].slice(0, -1), ['--mode', 'auto', '-p']);
      p.untouched();
    });

    // ---- --run-check ----
    const runCheck = () => [quick(kind), opt(kind, 'run-check')];

    scenario('run_check_passes', (p) => {
      const r = p.run(...runCheck());
      assert.equal(r.code, 0, r.all);
      assert.match(r.stdout, /^OK   check: check_command passed in a fresh worktree/m);
      assert.equal(p.read('check-log'), 'ran\n');
      p.untouched();
    });

    scenario('run_check_fails', (p) => {
      p.write('check-exit', '1');
      const r = p.run(...runCheck());
      assert.equal(r.code, 1, r.all);
      assert.match(r.stdout, /^FAIL check: check_command failed in a fresh worktree/m);
      assert.match(r.stdout, /^\s+fix: .*setup_command/m);
      p.untouched();
    });

    // A setting left empty with a comment after it is empty, not the comment.
    scenario('comment_only_values', { more: 'health_url:   # later\nsetup_command:   # optional: npm ci' }, (p) => {
      p.write('check-exit', '1');
      const r = p.run(...runCheck());
      assert.doesNotMatch(r.stdout, /server: health_url/);
      assert.match(r.stdout, /^FAIL check: check_command failed in a fresh worktree/m);
      assert.match(r.stdout, /^\s+fix: .*set setup_command/m);
    });

    scenario('setup_runs_first',{ more: 'setup_command: node setup.js' }, (p) => {
      // setup.js leaves merged.txt in the worktree, so check.js logs "ran on merged" only when setup ran first, there.
      const out = JSON.stringify(p.outside.replace(/\\/g, '/'));
      fs.writeFileSync(path.join(p.root, 'setup.js'),
        `const fs = require('fs'); fs.writeFileSync('merged.txt', 'x'); fs.appendFileSync(${out} + '/setup-log', 'setup\\n');\n`);
      p.git('add', 'setup.js'); p.git('commit', '-q', '-m', 'setup'); p.git('push', '-q', 'origin', 'dev');
      const r = p.run(...runCheck());
      assert.equal(r.code, 0, r.all);
      assert.equal(p.read('setup-log'), 'setup\n');
      assert.equal(p.read('check-log'), 'ran on merged\n');
      p.untouched();
    });

    scenario('probe_path_with_space',{ ...agentsOpts('codex', { codex: 'ok' }), project: { dirName: 'my project' } }, (p) => {
      const r = p.run();
      assert.equal(r.code, 0, r.all);
      assert.match(r.stdout, line('OK', 'agent codex'));
      p.untouched();
    });
  });
}

// The probe calls a fake agent made: one array of arguments each.
function calls(p, tool) {
  return p.read(`${tool}-log`).split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

// Whether a process is still running, allowing a moment for a kill to land.
async function alive(pid) {
  assert.ok(pid > 0, 'no pid recorded');
  for (let i = 0; i < 20; i++) {
    try { process.kill(pid, 0); } catch { return false; }
    await new Promise((r) => setTimeout(r, 100));
  }
  return true;
}

module.exports = { setup, line, quick };
