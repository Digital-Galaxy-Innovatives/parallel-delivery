'use strict';
const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const scriptPath = path.resolve(__dirname, '../../skill/parallel-delivery/scripts/fleet-server.cjs');
const GB = 1024 ** 3;

function makeBuffer() {
  let text = '';
  return {
    write(chunk) { text += String(chunk); },
    toString() { return text; },
  };
}

function makeFakeDeps(overrides = {}) {
  const calls = [];
  const tools = overrides.tools ?? {
    git: { status: 0, stdout: 'git version 2.43.0\n', stderr: '' },
    gh: { status: 0, stdout: 'gh version 2.60.0\n', stderr: '' },
    tmux: { status: 0, stdout: 'tmux 3.4\n', stderr: '' },
    claude: { status: 0, stdout: '1.0.0\n', stderr: '' },
    codex: { status: 0, stdout: '1.0.0\n', stderr: '' },
    agy: { status: 0, stdout: '1.0.0\n', stderr: '' },
  };
  const ghAuth = overrides.ghAuth ?? { status: 0, stdout: 'Logged in\n', stderr: '' };
  const linger = overrides.linger ?? { status: 0, stdout: 'Linger=yes\n', stderr: '' };

  function run(cmd, args) {
    calls.push([cmd, ...args]);
    if (cmd === 'gh' && args[0] === 'auth' && args[1] === 'status') return ghAuth;
    if (cmd === 'loginctl' && args[0] === 'show-user') return linger;
    if (Object.prototype.hasOwnProperty.call(tools, cmd)) {
      const entry = tools[cmd];
      if (entry === null) {
        const err = new Error(`spawn ${cmd} ENOENT`);
        err.code = 'ENOENT';
        return { status: null, stdout: '', stderr: '', error: err };
      }
      return entry;
    }
    const err = new Error(`spawn ${cmd} ENOENT`);
    err.code = 'ENOENT';
    return { status: null, stdout: '', stderr: '', error: err };
  }

  return {
    calls,
    platform: overrides.platform ?? 'linux',
    nodeVersion: overrides.nodeVersion ?? '22.12.0',
    username: overrides.username ?? 'alice',
    totalMemBytes: overrides.totalMemBytes ?? 16 * GB,
    cpuCount: overrides.cpuCount ?? 8,
    freeDiskBytes: overrides.freeDiskBytes ?? 80 * GB,
    cwd: overrides.cwd ?? os.tmpdir(),
    env: overrides.env ?? {},
    run,
  };
}

function invoke(args, depsOverrides = {}) {
  const { fleetServer } = require(scriptPath);
  const stdout = makeBuffer();
  const stderr = makeBuffer();
  const fake = makeFakeDeps(depsOverrides);
  const code = fleetServer(args, {
    ...fake,
    stdout,
    stderr,
  });
  return {
    code,
    stdout: stdout.toString(),
    stderr: stderr.toString(),
    calls: fake.calls,
  };
}

describe('fleet-server', () => {
  test('help mentions no monitor command yet and runner user per kind', () => {
    const r = spawnSync(process.execPath, [scriptPath, '--help'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 15000,
    });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /monitor/i);
    assert.match(r.stdout, /not.*yet|does not exist/i);
    assert.match(r.stdout, /fleet-check/);
    assert.match(r.stdout, /build.*supervisor.*fleet/i);
    assert.doesNotMatch(r.stdout, /common|--group|--dir/i);
  });

  test('check passes when Linux server has every requirement', () => {
    const r = invoke(['check']);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /^OK\s+platform:/m);
    assert.match(r.stdout, /^OK\s+git:/m);
    assert.match(r.stdout, /^OK\s+gh:/m);
    assert.match(r.stdout, /^OK\s+node:/m);
    assert.match(r.stdout, /^OK\s+tmux:/m);
    assert.match(r.stdout, /^OK\s+agent:claude/m);
    assert.match(r.stdout, /^OK\s+agent:codex/m);
    assert.match(r.stdout, /^OK\s+agent:agy/m);
    assert.match(r.stdout, /^OK\s+disk:/m);
    assert.match(r.stdout, /^OK\s+capacity:.*suggested build runners: 3/m);
    assert.match(r.stdout, /^OK\s+linger:/m);
    assert.doesNotMatch(r.stdout, /^(WARN|FAIL)\s/m);
  });

  test('check reports --json output with checks array', () => {
    const r = invoke(['check', '--json']);
    assert.equal(r.code, 0, r.stderr);
    const data = JSON.parse(r.stdout);
    assert.equal(data.ok, true);
    assert.equal(data.suggestedRunners, 3);
    assert.ok(Array.isArray(data.checks));
    assert.ok(data.checks.some((c) => c.name === 'git' && c.status === 'OK'));
    assert.ok(data.checks.some((c) => c.name === 'linger' && c.status === 'OK'));
  });

  test('check reports WARN on non-Linux and does not fail on platform or linger alone', () => {
    const r = invoke(['check'], { platform: 'darwin' });
    assert.equal(r.code, 0, r.stdout);
    assert.match(r.stdout, /^WARN\s+platform:.*Linux/m);
    assert.match(r.stdout, /^WARN\s+linger:/m);
    assert.ok(!r.calls.some((c) => c[0] === 'loginctl'));
  });

  test('check fails with fixes for missing git, signed-out gh, old node, missing tmux, low disk, and disabled linger', () => {
    const r = invoke(['check'], {
      nodeVersion: '20.11.0',
      freeDiskBytes: 2 * GB,
      tools: {
        git: null,
        gh: { status: 0, stdout: 'gh version 2.60.0\n', stderr: '' },
        tmux: null,
        claude: null,
        codex: null,
        agy: null,
      },
      ghAuth: { status: 1, stdout: '', stderr: 'not logged in' },
      linger: { status: 0, stdout: 'Linger=no\n', stderr: '' },
    });
    assert.equal(r.code, 1);
    assert.match(r.stdout, /^FAIL\s+git:/m);
    assert.match(r.stdout, /^FAIL\s+gh:/m);
    assert.match(r.stdout, /gh auth login/);
    assert.match(r.stdout, /^FAIL\s+node:/m);
    assert.match(r.stdout, /^FAIL\s+tmux:/m);
    assert.match(r.stdout, /^FAIL\s+disk:/m);
    assert.match(r.stdout, /^FAIL\s+linger:/m);
    assert.match(r.stdout, /sudo loginctl enable-linger alice/);
    assert.match(r.stdout, /^WARN\s+agent:claude/m);
    assert.match(r.stdout, /^WARN\s+agent:codex/m);
    assert.match(r.stdout, /^WARN\s+agent:agy/m);
  });

  test('check reads agent tools from delivery.yml when present', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fs-delivery-'));
    try {
      fs.writeFileSync(path.join(dir, 'delivery.yml'), 'agents: codex:test-model, custom-tool, codex\n');
      const r = invoke(['check'], {
        cwd: dir,
        tools: {
          git: { status: 0, stdout: 'git version 2.43.0\n', stderr: '' },
          gh: { status: 0, stdout: 'gh version 2.60.0\n', stderr: '' },
          tmux: { status: 0, stdout: 'tmux 3.4\n', stderr: '' },
          codex: { status: 0, stdout: '1.0\n', stderr: '' },
          'custom-tool': null,
        },
      });
      assert.equal(r.code, 0, r.stdout);
      assert.match(r.stdout, /^OK\s+agent:codex/m);
      assert.match(r.stdout, /^WARN\s+agent:custom-tool/m);
      assert.doesNotMatch(r.stdout, /agent:claude/);
      assert.doesNotMatch(r.stdout, /agent:agy/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('check runner suggestion obeys memory, processor, and minimum limits', () => {
    const { suggestBuildRunners } = require(scriptPath);
    assert.equal(suggestBuildRunners(2 * GB, 8), 1);
    assert.equal(suggestBuildRunners(4 * GB, 8), 1);
    assert.equal(suggestBuildRunners(6 * GB, 8), 1);
    assert.equal(suggestBuildRunners(10 * GB, 8), 2);
    assert.equal(suggestBuildRunners(10 * GB, 2), 1);
    assert.equal(suggestBuildRunners(32 * GB, 1), 1);
    assert.equal(suggestBuildRunners(32 * GB, 4), 2);
    assert.equal(suggestBuildRunners(32 * GB, 16), 7);
    assert.equal(suggestBuildRunners(64 * GB, 16), 8);
  });

  test('check only runs read-only commands and never mutates state', () => {
    const r = invoke(['check']);
    assert.equal(r.code, 0);
    for (const call of r.calls) {
      const joined = call.join(' ');
      assert.doesNotMatch(joined, /enable-linger|apt |useradd|groupadd|chmod|chgrp|config\.sh|svc\.sh|git clone|git init/);
    }
  });

  test('user prints restricted user setup commands without running anything', () => {
    const r = invoke(['user', 'bob']);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.calls.length, 0);
    assert.match(r.stdout, /useradd.*bob/);
    assert.match(r.stdout, /chmod 700 \/home\/bob/);
    assert.match(r.stdout, /authorized_keys/);
    assert.match(r.stdout, /<path-to-public-key-file>/);
    assert.match(r.stdout, /sudo loginctl enable-linger bob/);
    assert.doesNotMatch(r.stdout, /usermod.*(sudo|docker|podman)/);
  });

  test('runner prints privacy warning, placeholder token, and exact labels for each kind', () => {
    const build = invoke(['runner', '--repo', 'acme/app', '--server', 'work-1', '--kind', 'build', '--tools', 'claude,codex']);
    assert.equal(build.code, 0, build.stderr);
    assert.equal(build.calls.length, 0);
    const lines = build.stdout.split(/\r?\n/);
    assert.match(lines[0], /^#.*private/i);
    assert.match(build.stdout, /--labels fleet,server-work-1,agent-claude,agent-codex(?:\s|$)/);
    assert.match(build.stdout, /--no-default-labels/);
    assert.match(build.stdout, /<RUNNER_REGISTRATION_TOKEN>/);
    assert.match(build.stdout, /https:\/\/github\.com\/acme\/app\/settings\/actions\/runners\/new/);
    assert.match(build.stdout, /sudo -u fleet -H bash -c 'cd \/home\/fleet\/actions-runner-work-1-acme-app-build-1 && \.\/config\.sh/);
    assert.match(build.stdout, /sudo bash -c 'cd \/home\/fleet\/actions-runner-work-1-acme-app-build-1 && \.\/svc\.sh install fleet && \.\/svc\.sh start'/);

    const check = invoke(['runner', '--repo', 'acme/app', '--server', 'work-1', '--kind', 'check']);
    assert.equal(check.code, 0, check.stderr);
    assert.match(check.stdout, /--labels fleet,server-work-1,fleet-check(?:\s|$)/);
    assert.match(check.stdout, /--no-default-labels/);
    assert.match(check.stdout, /<RUNNER_REGISTRATION_TOKEN>/);
    assert.match(check.stdout, /^#.*after creating the fleet-check user\./im);
    assert.match(check.stdout, /^#.*fleet-check.*not fleet.*agent sign-ins.*fleet-server\.cjs user fleet-check/im);
    assert.match(check.stdout, /sudo -u fleet-check -H bash -c 'mkdir -p \/home\/fleet-check\/actions-runner-work-1-acme-app-check-1 && cd \/home\/fleet-check\/actions-runner-work-1-acme-app-check-1/);
    assert.match(check.stdout, /sudo -u fleet-check -H bash -c 'cd \/home\/fleet-check\/actions-runner-work-1-acme-app-check-1 && \.\/config\.sh/);
    assert.match(check.stdout, /sudo bash -c 'cd \/home\/fleet-check\/actions-runner-work-1-acme-app-check-1 && \.\/svc\.sh install fleet-check && \.\/svc\.sh start'/);
    assert.doesNotMatch(check.stdout, /\/home\/fleet\//);
    assert.doesNotMatch(check.stdout, /sudo -u fleet -H/);
    assert.doesNotMatch(check.stdout, /svc\.sh install fleet(?:\s|')/);

    const sup = invoke(['runner', '--repo', 'acme/app', '--server', 'work-1', '--kind', 'supervisor']);
    assert.equal(sup.code, 0, sup.stderr);
    assert.match(sup.stdout, /--labels supervisor(?:\s|$)/);
    assert.match(sup.stdout, /--no-default-labels/);
    assert.doesNotMatch(sup.stdout, /--labels .*fleet/);
    assert.match(sup.stdout, /^#.*after creating the fleet user\./im);
    assert.match(sup.stdout, /sudo -u fleet -H bash -c 'cd \/home\/fleet\/actions-runner-work-1-acme-app-supervisor-1 && \.\/config\.sh/);
    assert.match(sup.stdout, /sudo bash -c 'cd \/home\/fleet\/actions-runner-work-1-acme-app-supervisor-1 && \.\/svc\.sh install fleet && \.\/svc\.sh start'/);
  });

  test('runner never prints or reads a token from environment', () => {
    const secret = 'ghp_' + 'x'.repeat(36);
    const r = invoke(
      ['runner', '--repo', 'acme/app', '--server', 'work-1', '--kind', 'build', '--tools', 'claude'],
      { env: { GITHUB_TOKEN: secret, GH_TOKEN: secret, RUNNER_TOKEN: secret } },
    );
    assert.equal(r.code, 0, r.stderr);
    assert.ok(!r.stdout.includes(secret));
    assert.ok(!r.stderr.includes(secret));
    assert.match(r.stdout, /<RUNNER_REGISTRATION_TOKEN>/);
  });

  test('user_idempotent_block_preserves_authorized_keys', () => {
    const r = invoke(['user', 'bob']);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /\(\s*\n\s*set -e/);
    assert.match(r.stdout, /if id -u bob/);
    assert.match(r.stdout, /test -e \/home\/bob\/\.ssh\/authorized_keys \|\| sudo install -m 600 -o bob -g bob "\$KEY_FILE" \/home\/bob\/\.ssh\/authorized_keys/);
    assert.match(r.stdout, /#.*second key/i);
  });

  test('user_checks_key_file_before_useradd', () => {
    const r = invoke(['user', 'bob']);
    assert.equal(r.code, 0, r.stderr);
    const setE = r.stdout.indexOf('set -e');
    const keyAssign = r.stdout.indexOf("KEY_FILE='<path-to-public-key-file>'");
    const keyFileCheck = r.stdout.indexOf('test -f "$KEY_FILE"');
    const keyReadCheck = r.stdout.indexOf('test -r "$KEY_FILE"');
    const useradd = r.stdout.indexOf('sudo useradd');
    assert.ok(setE > 0 && keyAssign > setE, 'KEY_FILE must be defined at top of the ( set -e ... ) block');
    assert.ok(keyFileCheck > keyAssign, 'test -f "$KEY_FILE" must follow KEY_FILE');
    assert.ok(keyReadCheck > keyAssign, 'test -r "$KEY_FILE" must follow KEY_FILE');
    assert.ok(useradd > keyFileCheck && useradd > keyReadCheck, 'key file checks must run before useradd');
    assert.match(r.stdout, /! test -f "\$KEY_FILE" \|\| ! test -r "\$KEY_FILE"/);
    assert.match(r.stdout, /test -r "\$KEY_FILE"[\s\S]*echo "[^"]*nothing done/i);
    assert.match(r.stdout, /exit 1/);
  });

  test('runner_notes_sudo_may_log_short_lived_token', () => {
    const r = invoke(['runner', '--repo', 'acme/app', '--server', 'work-1', '--kind', 'build', '--tools', 'claude']);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /^#.*sudo.*registration token.*log.*short-lived/im);
  });

  test('user_ssh_dir_mode_is_700', () => {
    const r = invoke(['user', 'bob']);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /install -d -m 700 -o bob -g bob \/home\/bob\/\.ssh(?:\s|$)/);
  });

  test('runner_number_repo_name_pasteable_checksum_labels_tools', () => {
    const r = invoke(['runner', '--repo', 'Acme/MyApp', '--server', 'srv-1', '--kind', 'build', '--number', '2']);
    assert.equal(r.code, 0, r.stderr);
    const lines = r.stdout.split(/\r?\n/);
    assert.match(lines[0], /^#.*private/i);
    assert.match(r.stdout, /#.*no agent label/i);
    assert.match(r.stdout, /--name srv-1-acme-myapp-build-2(?:\s|$)/);
    assert.match(r.stdout, /\/home\/fleet\/actions-runner-srv-1-acme-myapp-build-2/);
    assert.match(r.stdout, /<RUNNER_ARCHIVE_URL>/);
    assert.match(r.stdout, /<RUNNER_ARCHIVE_SHA256>/);
    const shaIdx = r.stdout.indexOf('sha256sum -c');
    const tarIdx = r.stdout.indexOf('tar xzf');
    assert.ok(shaIdx > 0 && tarIdx > shaIdx, 'checksum must be verified before unpacking');
    assert.match(r.stdout, /sudo -u fleet -H bash -c 'mkdir -p \/home\/fleet\/actions-runner-srv-1-acme-myapp-build-2 && cd \/home\/fleet\/actions-runner-srv-1-acme-myapp-build-2/);
    assert.match(r.stdout, /--no-default-labels/);
    assert.match(r.stdout, /sudo bash -c 'cd \/home\/fleet\/actions-runner-srv-1-acme-myapp-build-2 && \.\/svc\.sh install fleet && \.\/svc\.sh start'/);

    const tooLong = invoke(['runner', '--repo', 'averylongownername/averylongrepositorynameforrunnerlimit', '--server', 'work-server-1', '--kind', 'supervisor', '--number', '10']);
    assert.equal(tooLong.code, 1);
    assert.equal(tooLong.stdout, '');
    assert.match(tooLong.stderr, /64/);

    const toolsOnCheck = invoke(['runner', '--repo', 'acme/app', '--server', 's1', '--kind', 'check', '--tools', 'claude']);
    assert.equal(toolsOnCheck.code, 1);
    assert.equal(toolsOnCheck.stdout, '');

    const toolsOnSup = invoke(['runner', '--repo', 'acme/app', '--server', 's1', '--kind', 'supervisor', '--tools', 'claude']);
    assert.equal(toolsOnSup.code, 1);
    assert.equal(toolsOnSup.stdout, '');
  });

  test('check_old_tmux_is_warn_with_reason', () => {
    const r = invoke(['check'], {
      tools: {
        git: { status: 0, stdout: 'git version 2.43.0\n', stderr: '' },
        gh: { status: 0, stdout: 'gh version 2.60.0\n', stderr: '' },
        tmux: { status: 0, stdout: 'tmux 3.1c\n', stderr: '' },
        claude: { status: 0, stdout: '1.0.0\n', stderr: '' },
        codex: { status: 0, stdout: '1.0.0\n', stderr: '' },
        agy: { status: 0, stdout: '1.0.0\n', stderr: '' },
      },
    });
    assert.equal(r.code, 0, r.stdout);
    assert.match(r.stdout, /^WARN\s+tmux:.*3\.2.*new-session -e/m);
  });

  test('check_missing_gh_is_fail', () => {
    const r = invoke(['check'], {
      tools: {
        git: { status: 0, stdout: 'git version 2.43.0\n', stderr: '' },
        gh: null,
        tmux: { status: 0, stdout: 'tmux 3.4\n', stderr: '' },
        claude: { status: 0, stdout: '1.0.0\n', stderr: '' },
        codex: { status: 0, stdout: '1.0.0\n', stderr: '' },
        agy: { status: 0, stdout: '1.0.0\n', stderr: '' },
      },
    });
    assert.equal(r.code, 1);
    assert.match(r.stdout, /^FAIL\s+gh:/m);
  });

  test('check_gh_version_boundaries_and_formats', () => {
    const installUrl = 'https://github.com/cli/cli/blob/trunk/docs/install_linux.md';
    const makeTools = (ghStdout) => ({
      git: { status: 0, stdout: 'git version 2.43.0\n', stderr: '' },
      gh: { status: 0, stdout: ghStdout, stderr: '' },
      tmux: { status: 0, stdout: 'tmux 3.4\n', stderr: '' },
      claude: { status: 0, stdout: '1.0.0\n', stderr: '' },
      codex: { status: 0, stdout: '1.0.0\n', stderr: '' },
      agy: { status: 0, stdout: '1.0.0\n', stderr: '' },
    });

    const oldCases = [
      { out: 'gh version 2.46.0 (2024-03-20)\n', ver: '2.46.0' },
      { out: '2.46\n', ver: '2.46' },
      { out: 'gh version 2.47.2 (2024-04-04)\n', ver: '2.47.2' },
    ];
    for (const c of oldCases) {
      const r = invoke(['check'], { tools: makeTools(c.out) });
      assert.equal(r.code, 1, `expected FAIL for ${JSON.stringify(c.out)}, got:\n${r.stdout}`);
      assert.match(r.stdout, new RegExp(`^FAIL\\s+gh:.*${c.ver.replace(/\./g, '\\.')}.*fleet-pass.*2\\.48.*work-on`, 'm'));
      assert.ok(r.stdout.includes(installUrl), `expected install URL for ${JSON.stringify(c.out)}, got:\n${r.stdout}`);
      assert.ok(r.calls.some((call) => call[0] === 'gh' && call[1] === 'auth' && call[2] === 'status'), 'gh auth status must still run');

      const signedOut = invoke(['check'], {
        tools: makeTools(c.out),
        ghAuth: { status: 1, stdout: '', stderr: 'not logged in' },
      });
      assert.equal(signedOut.code, 1);
      assert.match(signedOut.stdout, /^FAIL\s+gh:.*not signed in/m);
      assert.match(signedOut.stdout, /gh auth login/);
      assert.ok(signedOut.stdout.includes(installUrl));
    }

    const okCases = [
      'gh version 2.48.0 (2024-04-16)\n',
      '2.48.0\n',
      'gh version 2.60.0 (2024-10-16)\n',
      'gh version 2.100.0 (2026-01-01)\n',
      'gh version 3.0.0 (2026-06-01)\n',
      '9.9\n',
      '9.9.0\n',
    ];
    for (const out of okCases) {
      const r = invoke(['check'], { tools: makeTools(out) });
      assert.equal(r.code, 0, `expected OK for ${JSON.stringify(out)}, got:\n${r.stdout}`);
      assert.match(r.stdout, /^OK\s+gh:.*signed in/m);

      const signedOut = invoke(['check'], {
        tools: makeTools(out),
        ghAuth: { status: 1, stdout: '', stderr: 'not logged in' },
      });
      assert.equal(signedOut.code, 1, `expected FAIL when signed out for ${JSON.stringify(out)}`);
      assert.match(signedOut.stdout, /^FAIL\s+gh:.*not signed in/m);
    }
  });

  test('check_unreadable_gh_version_is_warn_and_still_checks_auth', () => {
    const makeTools = (ghStdout) => ({
      git: { status: 0, stdout: 'git version 2.43.0\n', stderr: '' },
      gh: { status: 0, stdout: ghStdout, stderr: '' },
      tmux: { status: 0, stdout: 'tmux 3.4\n', stderr: '' },
      claude: { status: 0, stdout: '1.0.0\n', stderr: '' },
      codex: { status: 0, stdout: '1.0.0\n', stderr: '' },
      agy: { status: 0, stdout: '1.0.0\n', stderr: '' },
    });

    for (const out of ['gh version dev\n', '']) {
      const r = invoke(['check'], { tools: makeTools(out) });
      assert.equal(r.code, 0, `expected WARN (exit 0) for ${JSON.stringify(out)}, got:\n${r.stdout}`);
      assert.match(r.stdout, /^WARN\s+gh:.*could not read/im);
      assert.ok(r.calls.some((call) => call[0] === 'gh' && call[1] === 'auth' && call[2] === 'status'), 'gh auth status must still run');

      const signedOut = invoke(['check'], {
        tools: makeTools(out),
        ghAuth: { status: 1, stdout: '', stderr: 'not logged in' },
      });
      assert.equal(signedOut.code, 1, `expected FAIL when signed out for ${JSON.stringify(out)}`);
      assert.match(signedOut.stdout, /^FAIL\s+gh:.*not signed in/im);
      assert.match(signedOut.stdout, /could not read/im);
      assert.match(signedOut.stdout, /gh auth login/);
    }
  });

  test('check_capacity_caveat_and_json_suggested_runners_number', () => {
    const r = invoke(['check']);
    assert.equal(r.code, 0, r.stdout);
    assert.match(r.stdout, /^OK\s+capacity:.*suggested build runners: 3.*only memory and processors.*not what else the machine does.*other work.*one story at a time/im);

    const j = invoke(['check', '--json']);
    assert.equal(j.code, 0, j.stderr);
    const data = JSON.parse(j.stdout);
    assert.equal(typeof data.suggestedRunners, 'number');
    assert.equal(data.suggestedRunners, 3);
    const cap = data.checks.find((c) => c.name === 'capacity');
    assert.ok(cap);
    assert.match(cap.message, /only memory and processors.*not what else the machine does.*other work.*one story at a time/i);
  });

  test('check_linger_not_verified_is_warn', () => {
    const r = invoke(['check'], {
      linger: { status: 1, stdout: '', stderr: 'Failed to get user\n' },
    });
    assert.equal(r.code, 0, r.stdout);
    assert.match(r.stdout, /^WARN\s+linger:.*could not verify/im);
  });

  test('check_low_disk_is_warn', () => {
    const r = invoke(['check'], {
      freeDiskBytes: 10 * GB,
    });
    assert.equal(r.code, 0, r.stdout);
    assert.match(r.stdout, /^WARN\s+disk:.*10\.0 GB/m);
  });

  test('bad names and options are refused without printing commands', () => {
    const badCases = [
      ['user', 'bob; rm -rf /'],
      ['user', 'Bob'],
      ['user', '../root'],
      ['user', '-rf'],
      ['common'],
      ['common', 'acme/app'],
      ['runner', '--repo', 'not-a-repo', '--server', 's1', '--kind', 'build'],
      ['runner', '--repo', 'acme/app', '--server', 's1;id', '--kind', 'build'],
      ['runner', '--repo', 'acme/app', '--server', 's1', '--kind', 'invalid'],
      ['runner', '--repo', 'acme/app', '--server', 's1', '--kind', 'build', '--tools', 'claude;id'],
      ['monitor'],
    ];
    for (const args of badCases) {
      const r = invoke(args);
      assert.equal(r.code, 1, `expected failure for ${JSON.stringify(args)}, got stdout:\n${r.stdout}`);
      assert.equal(r.stdout, '', `must not print commands for ${JSON.stringify(args)}`);
      assert.ok(r.stderr.trim().length > 0);
      assert.equal(r.calls.length, 0);
    }
  });

  test('common is refused as an unknown command', () => {
    const r = invoke(['common', 'acme/app']);
    assert.equal(r.code, 1);
    assert.equal(r.stdout, '');
    assert.match(r.stderr, /unknown command.*common/i);
    assert.equal(r.calls.length, 0);
  });

  test('runner_refuses_hostile_repo_and_number_and_strips_dot_git', () => {
    const badRepos = [
      'acme/app;id',
      "acme/a'b",
      '../bad',
      'acme/$(id)',
      'acme/.git',
      'acme/',
      '/app',
      'acme/a b',
    ];
    for (const repo of badRepos) {
      const r = invoke(['runner', '--repo', repo, '--server', 's1', '--kind', 'build']);
      assert.equal(r.code, 1, `expected failure for --repo ${JSON.stringify(repo)}, got stdout:\n${r.stdout}`);
      assert.equal(r.stdout, '', `must not print commands for --repo ${JSON.stringify(repo)}`);
      assert.ok(r.stderr.trim().length > 0);
      assert.equal(r.calls.length, 0);
    }

    const plain = invoke(['runner', '--repo', 'acme/app', '--server', 's1', '--kind', 'build', '--tools', 'claude']);
    const withGit = invoke(['runner', '--repo', 'acme/app.git', '--server', 's1', '--kind', 'build', '--tools', 'claude']);
    assert.equal(plain.code, 0, plain.stderr);
    assert.equal(withGit.code, 0, withGit.stderr);
    assert.equal(withGit.stdout, plain.stdout);
    assert.equal(withGit.stderr, plain.stderr);

    const badNumbers = ['0', '-1', '1;id', '1.5', 'abc', ''];
    for (const num of badNumbers) {
      const r = invoke(['runner', '--repo', 'acme/app', '--server', 's1', '--kind', 'build', '--number', num]);
      assert.equal(r.code, 1, `expected failure for --number ${JSON.stringify(num)}, got stdout:\n${r.stdout}`);
      assert.equal(r.stdout, '', `must not print commands for --number ${JSON.stringify(num)}`);
      assert.ok(r.stderr.trim().length > 0);
      assert.equal(r.calls.length, 0);
    }
  });
});
