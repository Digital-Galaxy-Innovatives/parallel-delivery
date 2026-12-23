'use strict';

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { makeProject, opt, runScript } = require('./harness');

const now = Date.parse('2030-06-15T12:00:00Z') / 1000;
const hour = 3600;
const day = 24 * hour;
const localOffset = -new Date().getTimezoneOffset() * 60;
// Convert synthetic local wall times with the same current offset as the readers.
const midnightReset = Date.parse('2030-06-16T00:30:00Z') / 1000 - localOffset - now;
const januaryReset = Date.parse('2031-01-01T00:30:00Z') / 1000 - localOffset - now;
const iso = (offset) => new Date((now + offset) * 1000).toISOString();
const resetIso = (offset) => iso(offset).replace('.000', '');
function localClock(offset) {
  const time = new Date((now + offset + localOffset) * 1000);
  const hours = time.getUTCHours();
  const minutes = String(time.getUTCMinutes()).padStart(2, '0');
  return `${hours % 12 || 12}:${minutes}${hours < 12 ? 'am' : 'pm'}`;
}
const codexWindow = (window_minutes, used_percent, reset) => ({
  window_minutes, used_percent, resets_at: now + reset,
});
const reading = (rate_limits, offset = -60) => ({
  timestamp: iso(offset), type: 'event_msg', payload: { type: 'token_count', rate_limits },
});
const message = (text, offset, model = '<synthetic>') => ({
  timestamp: iso(offset), type: 'assistant', message: { model, content: [{ type: 'text', text }] },
});

function fixture(project, kind, reportOffset = 0) {
  const codex = path.join(project.tmp, 'codex home');
  const claude = path.join(project.tmp, 'claude projects');
  const snapshot = path.join(project.tmp, 'claude usage.json');
  const env = {
    PARALLEL_DELIVERY_CODEX_HOME: codex,
    PARALLEL_DELIVERY_CLAUDE_PROJECTS: claude,
    PARALLEL_DELIVERY_CLAUDE_USAGE_FILE: snapshot,
    PARALLEL_DELIVERY_USAGE_NOW: String(now + reportOffset),
  };
  function transcript(folder, name, records, modified) {
    const file = path.join(folder, name + '.jsonl');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, records.map((record) => JSON.stringify(record)).join('\n') + '\n');
    fs.utimesSync(file, now + reportOffset + modified, now + reportOffset + modified);
  }
  return {
    codex: (name, records, modified = -30) => transcript(path.join(codex, 'sessions', '2030', '06'), name, records, modified),
    claude: (name, records, modified = -30) => transcript(path.join(claude, 'project'), name, records, modified),
    snapshot: (value) => fs.writeFileSync(snapshot, JSON.stringify(value, null, 2)),
    run: (...args) => runScript(kind, args, { root: project.root, bin: project.outside, script: 'usage', env }),
  };
}

const scenarios = [
  {
    name: 'reads a reset time that has more text after it',
    agents: 'claude',
    arrange(f) {
      const clock = localClock(hour / 2);
      f.claude('suffix', [message(`You've hit your 5-hour limit · resets ${clock} (Example/Zone) · out of usage credits`, -hour)]);
    },
    check(r) {
      assert.equal(r.stdout.trim(), 'claude over  5h unknown  week unknown  limit hit until 2030-06-15T12:30:00Z  as of 1h ago');
    },
  },
  {
    name: 'maps reversed windows and walks back to the last reading with a null window',
    agents: 'codex:test, claude, gemini',
    arrange(f) {
      f.codex('older', [
        reading({ primary: codexWindow(300, 20, hour), secondary: codexWindow(10080, 95, day) }),
        reading({ primary: codexWindow(10080, 90, 2 * day), secondary: null }),
      ], -120);
      f.codex('newer', [{ timestamp: iso(-20), type: 'event_msg', payload: {} }]);
    },
    check(r) {
      assert.deepEqual(r.stdout.trim().split(/\r?\n/), [
        'codex:test over  5h unknown  week 90% (resets 2030-06-17T12:00:00Z)  as of 1m ago',
        'claude unknown  5h unknown  week unknown',
        'gemini unknown',
      ]);
    },
  },
  {
    name: 'counts passed resets as zero and treats live 100% usage as over at a limit of 100',
    agents: 'claude, codex',
    settings: 'usage_limit: 100 # actual exhaustion still applies',
    arrange(f) {
      f.snapshot({
        updated_at: iso(-6 * hour),
        five_hour: { used_percentage: 100, resets_at: iso(-2 * hour) },
        seven_day: { used_percentage: 99, resets_at: iso(day) },
      });
      f.codex('only', [reading({ secondary: codexWindow(300, 100, hour), primary: null })]);
    },
    check(r) {
      assert.match(r.stdout, /^claude ok  5h 0%  week 99% .*as of 6h ago$/m);
      assert.match(r.stdout, /^codex over  5h 100% .*week unknown/m);
    },
  },
  {
    name: 'uses only recent transcripts and ignores weekly and other unsupported limit messages',
    agents: 'claude, claude:test-alt, codex',
    arrange(f) {
      f.claude('weekly', [
        message('example reply', -hour, 'test-model'),
        message('intermediate synthetic message', -3200),
        message("You've hit your weekly limit · resets soon", -3100),
        message('example reply after the hit', -3000, 'test-alt'),
        message("You've hit your burst limit · resets soon", -2900),
      ]);
      f.claude('expired', [message("You've hit your session limit · resets unreadable", -6 * hour)]);
      f.claude('old-file', [message("You've hit your session limit · resets unreadable", -hour)], -8 * day);
      f.codex('error', [{
        timestamp: iso(-120), type: 'event_msg',
        payload: { type: 'error', code: 'usage_limit_reached', resets_at: now + hour },
      }]);
    },
    check(r) {
      assert.match(r.stdout, /^claude unknown /m);
      assert.match(r.stdout, /^claude:test-alt unknown /m);
      assert.doesNotMatch(r.stdout, /^claude\S* over /m);
      assert.match(r.stdout, /^codex over .*limit hit until 2030-06-15T13:00:00Z/m);
    },
  },
  {
    name: 'uses the exact UTC reset when the local clock rolls over at midnight',
    agents: 'claude:test-model',
    reportOffset: midnightReset - 30 * 60,
    arrange(f) {
      f.claude('local', [
        message("You've hit your session limit · resets 12:30am (Example/Zone)", midnightReset - hour),
      ]);
    },
    check(r) {
      assert.equal(r.stdout.trim(), `claude:test-model over  5h unknown  week unknown  limit hit until ${resetIso(midnightReset)}  as of 30m ago`);
    },
  },
  {
    name: 'lets an active session hit override a healthy snapshot for every Claude label',
    agents: 'claude, claude:test-model',
    arrange(f) {
      f.snapshot({
        updated_at: iso(-60),
        five_hour: { used_percentage: 20 },
        seven_day: { used_percentage: 40 },
      });
      f.claude('session', [
        message('example reply', -180, 'test-model'),
        message(`You've hit your session limit · resets ${localClock(hour)}`, -120),
      ]);
    },
    check(r) {
      assert.deepEqual(r.stdout.trim().split(/\r?\n/), ['claude', 'claude:test-model'].map(
        (label) => `${label} over  5h 20%  week 40%  limit hit until ${resetIso(hour)}  as of 1m ago`,
      ));
    },
  },
  {
    name: 'uses five hours from the hit when the reset text is unreadable',
    agents: 'claude',
    arrange(f) {
      f.claude('unreadable', [message("You've hit your 5-hour limit · resets unreadable", -hour)]);
    },
    check(r) {
      assert.equal(r.stdout.trim(), 'claude over  5h unknown  week unknown  limit hit until 2030-06-15T16:00:00Z  as of 1h ago');
    },
  },
  {
    name: 'leaves hits with elapsed dated resets inactive',
    agents: 'claude, codex',
    arrange(f) {
      f.claude('elapsed', [message("You've hit your session limit · resets Jun 13, 8:30am (Example/Zone)", -hour)]);
      f.codex('elapsed', [{
        timestamp: iso(-hour), type: 'error',
        payload: { code: 'usage_limit_reached', resets_at: now - 2 * hour },
      }]);
    },
    check(r) {
      assert.deepEqual(r.stdout.trim().split(/\r?\n/), [
        'claude unknown  5h unknown  week unknown',
        'codex unknown  5h unknown  week unknown',
      ]);
    },
  },
  {
    name: 'uses the next year for a January reset on a December hit',
    agents: 'claude',
    reportOffset: januaryReset - 30 * 60,
    arrange(f) {
      f.claude('year-rollover', [message("You've hit your session limit · resets Jan 1, 12:30am (Example/Zone)", januaryReset - hour)]);
    },
    check(r) {
      assert.equal(r.stdout.trim(), `claude over  5h unknown  week unknown  limit hit until ${resetIso(januaryReset)}  as of 30m ago`);
    },
  },
  {
    name: 'preserves the weekly window when the short reset is malformed',
    agents: 'codex, claude',
    arrange(f) {
      f.codex('malformed-reset', [reading({
        primary: { ...codexWindow(300, 20, hour), resets_at: 'not available' },
        secondary: codexWindow(10080, 40, day),
      })]);
      f.snapshot({
        updated_at: iso(-60),
        five_hour: { used_percentage: 20, resets_at: 'not available' },
        seven_day: { used_percentage: 40, resets_at: iso(day) },
      });
    },
    check(r) {
      assert.deepEqual(r.stdout.trim().split(/\r?\n/), ['codex', 'claude'].map(
        (label) => `${label} ok  5h 20%  week 40% (resets 2030-06-16T12:00:00Z)  as of 1m ago`,
      ));
    },
  },
  {
    name: 'expires readings with no valid reset after the full window length',
    agents: 'codex, claude',
    arrange(f) {
      f.codex('stale-short', [reading({
        primary: { ...codexWindow(300, 95, hour), resets_at: 'not available' },
        secondary: { window_minutes: 10080, used_percent: 40 },
      }, -5 * hour)]);
      f.snapshot({
        updated_at: iso(-7 * day),
        five_hour: { used_percentage: 95 },
        seven_day: { used_percentage: 95, resets_at: 'not available' },
      });
    },
    check(r) {
      assert.deepEqual(r.stdout.trim().split(/\r?\n/), [
        'codex unknown  5h unknown  week 40%  as of 5h ago',
        'claude unknown  5h unknown  week unknown  as of 7d ago',
      ]);
    },
  },
  {
    name: 'limits Codex fallback to twenty files and excludes pre-window readings',
    agents: 'codex, claude',
    arrange(f) {
      f.codex('outside-lookback', [reading({ primary: codexWindow(300, 98, hour) })], -120);
      for (let i = 0; i < 20; i++) f.codex(`empty-${i}`, [], -30 - i);
      f.snapshot({
        updated_at: iso(-2 * day),
        five_hour: { used_percentage: 95, resets_at: iso(hour) },
        seven_day: null,
      });
    },
    check(r) {
      assert.equal(r.stdout.trim().replace(/\r/g, ''), [
        'codex unknown  5h unknown  week unknown',
        'claude unknown  5h unknown  week unknown  as of 2d ago',
      ].join('\n'));
    },
  },
];

for (const kind of ['sh', 'ps1']) {
  describe(`usage.${kind}`, () => {
    for (const scenario of scenarios) {
      test(scenario.name, () => {
        const project = makeProject({
          deliveryExtra: `agents: ${scenario.agents}\n${scenario.settings ?? ''}`,
        });
        try {
          const f = fixture(project, kind, scenario.reportOffset);
          scenario.arrange(f);
          const r = f.run();
          assert.equal(r.code, 0, r.all);
          assert.equal(r.stderr, '');
          scenario.check(r);
        } finally {
          project.cleanup();
        }
      });
    }

    test('returns 1 when the agent option is missing its value', () => {
      const project = makeProject();
      try {
        const f = fixture(project, kind);
        for (const args of [[opt(kind, 'agent')], [opt(kind, 'agent'), opt(kind, 'preflight')]]) {
          const r = f.run(...args);
          assert.equal(r.code, 1, r.all);
          assert.equal(r.stdout, '');
        }
      } finally {
        project.cleanup();
      }
    });

    test('agy_usage_is_unknown', () => {
      const project = makeProject({ deliveryExtra: 'agents: agy, agy:agy-test' });
      try {
        const r = fixture(project, kind).run();
        assert.equal(r.code, 0, r.all);
        assert.equal(r.stderr, '');
        assert.deepEqual(r.stdout.trim().split(/\r?\n/), [
          'agy unknown',
          'agy:agy-test unknown',
        ]);
      } finally {
        project.cleanup();
      }
    });

    test('returns 1 when delivery.yml is missing', () => {
      const project = makeProject();
      try {
        fs.unlinkSync(path.join(project.root, 'delivery.yml'));
        const r = fixture(project, kind).run();
        assert.equal(r.code, 1, r.all);
        assert.equal(r.stdout, '');
        assert.match(r.stderr, /delivery\.yml/);
      } finally {
        project.cleanup();
      }
    });
  });
}
