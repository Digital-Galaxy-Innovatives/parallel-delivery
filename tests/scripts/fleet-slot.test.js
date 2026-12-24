'use strict';
const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const scriptPath = path.resolve(__dirname, '../../skill/parallel-delivery/scripts/fleet-slot.cjs');

function runCli(args, env) {
  return spawnSync(process.execPath, [scriptPath, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 15000,
    ...(env ? { env } : {}),
  });
}

describe('fleet-slot', () => {
  test('slotFor computes slot, portBase, dbSuffix, and string env values', () => {
    const { slotFor } = require(scriptPath);
    const result = slotFor(26);
    assert.deepEqual(result, {
      slot: 26,
      portBase: 20520,
      dbSuffix: '_s26',
      env: {
        FLEET_SLOT: '26',
        FLEET_PORT_BASE: '20520',
        FLEET_DB_SUFFIX: '_s26',
      },
    });
  });

  test('slotFor wraps modulo 600 and accepts numeric strings', () => {
    const { slotFor } = require(scriptPath);
    assert.deepEqual(slotFor(600), {
      slot: 0,
      portBase: 20000,
      dbSuffix: '_s0',
      env: {
        FLEET_SLOT: '0',
        FLEET_PORT_BASE: '20000',
        FLEET_DB_SUFFIX: '_s0',
      },
    });
    assert.deepEqual(slotFor('626'), slotFor(26));
  });

  test('slots are 20 ports apart and highest port is below 32000', () => {
    const { slotFor } = require(scriptPath);
    for (let issue = 1; issue <= 600; issue += 1) {
      const a = slotFor(issue);
      const b = slotFor(issue + 1);
      assert.ok(a.slot >= 0 && a.slot < 600);
      assert.ok(a.portBase >= 20000);
      assert.ok(a.portBase + 19 < 32000, `issue ${issue} port ${a.portBase + 19} must be < 32000`);
      if (a.slot < 599) {
        assert.equal(b.portBase - a.portBase, 20);
      }
    }
    const max = slotFor(599);
    assert.equal(max.slot, 599);
    assert.equal(max.portBase, 31980);
    assert.equal(max.portBase + 19, 31999);
  });

  test('slotFor refuses non-positive or non-whole inputs', () => {
    const { slotFor } = require(scriptPath);
    const bad = [0, -1, -600, 1.5, NaN, Infinity, -Infinity, '', ' ', '0', '-5', '1.5', '1e3', '#26', '26a', '+26', null, undefined, true, {}, []];
    for (const value of bad) {
      assert.throws(() => slotFor(value), `should refuse ${String(value)}`);
    }
  });

  test('CLI prints three KEY=value lines for a valid issue', () => {
    const r = runCli(['42']);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(r.stdout.trim().split(/\r?\n/), [
      'FLEET_SLOT=42',
      'FLEET_PORT_BASE=20840',
      'FLEET_DB_SUFFIX=_s42',
    ]);
  });

  test('CLI refuses missing, extra, or invalid arguments', () => {
    for (const args of [[], ['0'], ['-3'], ['abc'], ['1.2'], ['1', '2']]) {
      const r = runCli(args);
      assert.notEqual(r.status, 0, `expected failure for args ${JSON.stringify(args)}`);
      assert.equal(r.stdout, '');
      assert.ok(r.stderr.trim().length > 0);
    }
  });

  test('port_start_from_env_and_file_and_refusals', (t) => {
    const { slotFor } = require(scriptPath);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-slot-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, 'port-start');
    const missing = path.join(dir, 'missing');
    const saved = process.env.FLEET_PORT_START;
    t.after(() => {
      if (saved === undefined) delete process.env.FLEET_PORT_START;
      else process.env.FLEET_PORT_START = saved;
    });

    // Missing file and unset env fall back to 20000.
    delete process.env.FLEET_PORT_START;
    assert.equal(slotFor(5, missing).portBase, 20100);

    // File sets port start (first line only, ignores later lines).
    fs.writeFileSync(file, '30000\n# comment\n40000\n');
    assert.equal(slotFor(5, file).portBase, 30100);
    assert.equal(slotFor(5, file).env.FLEET_PORT_BASE, '30100');

    // Exact bounds accepted: 1024 and 53536 (53536 + 599*20 + 19 = 65535).
    fs.writeFileSync(file, '1024\n');
    assert.equal(slotFor(600, file).portBase, 1024);
    fs.writeFileSync(file, '53536\n');
    assert.equal(slotFor(599, file).portBase + 19, 65535);

    // Env overrides file (even when file has an invalid value).
    fs.writeFileSync(file, 'bad\n');
    process.env.FLEET_PORT_START = '40000';
    assert.equal(slotFor(5, file).portBase, 40100);

    // CLI honours FLEET_PORT_START.
    const cliOk = runCli(['5'], { ...process.env, FLEET_PORT_START: '40000' });
    assert.equal(cliOk.status, 0, cliOk.stderr);
    assert.match(cliOk.stdout, /^FLEET_PORT_BASE=40100$/m);

    // Refusals name where it was set.
    for (const bad of ['1023', '53537', '0', '-1024', '20000.5', 'abc', '20k', '']) {
      fs.writeFileSync(file, `${bad}\n`);
      delete process.env.FLEET_PORT_START;
      assert.throws(() => slotFor(1, file), (err) => err.message.includes(file), `file should refuse ${JSON.stringify(bad)}`);
    }
    for (const bad of ['1023', '53537', '0', '-1024', '20000.5', 'abc', '20k']) {
      process.env.FLEET_PORT_START = bad;
      assert.throws(() => slotFor(1, missing), /FLEET_PORT_START/, `env should refuse ${JSON.stringify(bad)}`);
      const cliBad = runCli(['1'], { ...process.env, FLEET_PORT_START: bad });
      assert.notEqual(cliBad.status, 0);
      assert.match(cliBad.stderr, /FLEET_PORT_START/);
    }

    // --help mentions FLEET_PORT_START, the file path, default and range.
    const help = runCli(['--help']);
    assert.equal(help.status, 0);
    assert.match(help.stdout, /FLEET_PORT_START/);
    assert.match(help.stdout, /\/etc\/parallel-delivery\/port-start/);
    assert.match(help.stdout, /20000/);
    assert.match(help.stdout, /1024/);
  });

  test('slotFor_check_option_uses_check_slot_ports_and_db_suffix', () => {
    const { slotFor } = require(scriptPath);
    assert.deepEqual(slotFor(26, undefined, { check: true }), {
      slot: 626,
      portBase: 20530,
      dbSuffix: '_c26',
      env: {
        FLEET_SLOT: '626',
        FLEET_PORT_BASE: '20530',
        FLEET_DB_SUFFIX: '_c26',
      },
    });
    assert.deepEqual(slotFor(600, undefined, { check: true }), {
      slot: 600,
      portBase: 20010,
      dbSuffix: '_c0',
      env: {
        FLEET_SLOT: '600',
        FLEET_PORT_BASE: '20010',
        FLEET_DB_SUFFIX: '_c0',
      },
    });
    // Without the option, nothing changes.
    assert.deepEqual(slotFor(26, undefined, { check: false }), slotFor(26));
    assert.deepEqual(slotFor(26), {
      slot: 26,
      portBase: 20520,
      dbSuffix: '_s26',
      env: {
        FLEET_SLOT: '26',
        FLEET_PORT_BASE: '20520',
        FLEET_DB_SUFFIX: '_s26',
      },
    });
    // Build and check ports split each 20-port slot cleanly: first 10 vs last 10.
    const build = slotFor(599);
    const check = slotFor(599, undefined, { check: true });
    assert.equal(check.portBase - build.portBase, 10);
    assert.ok(check.portBase + 9 < 32000);
  });
});
