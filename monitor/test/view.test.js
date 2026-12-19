'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  stateOf, stateLabel, bubbleFor, mdSegments, mdToText, shortModel, ago,
  foldFamilies, helperNote, counts, groupRooms, roomLine, bgLine, bgLineSig, bgSpeech, spokenDur, dur, quietFlipped,
} = require('../public/shared/view.js');
const { limitsRows, countdownText, resetLabel, blockerReset } = require('../public/shared/view.js');

test('rate-limited bubbles reuse a formatter and format the chosen reset once per bubble', () => {
  const { readFileSync } = require('node:fs');
  const { runInNewContext } = require('node:vm');
  const module = { exports: {} };
  let created = 0;
  let formatted = 0;
  class DateTimeFormat {
    constructor() { created++; }
    format() { formatted++; return '7:30'; }
  }
  runInNewContext(readFileSync(require.resolve('../public/shared/view'), 'utf8'), { module, Intl: { DateTimeFormat } });
  const now = +new Date(2026, 0, 2, 18);
  for (const resetsAt of [now + 3600000, now + 86400000]) {
    const session = { status: 'failed', blockers: [{ kind: 'rate-limit', open: true, text: 'Limit hit', resetsAt }] };
    for (let i = 0; i < 2; i++) assert.match(module.exports.bubbleFor(session, now).text, /resets 7:30/);
  }
  assert.equal(created, 2);
  assert.equal(formatted, 4);
});

test('limits rows provide window labels, threshold text and a Claude setup fallback', () => {
  const now = new Date(2026, 0, 2, 10).getTime();
  const resetsAt = now + 3600000;
  const data = { threshold: 92, claudeEnabled: true, codex: { readingAt: now, short: { used: 75, resetsAt }, long: { used: 92 } } };
  const [codex, claude] = limitsRows(data, now);
  assert.equal(codex.label, 'Codex');
  assert.equal(codex.windows[0].status, 'near limit');
  assert.equal(codex.windows[0].ratio, 0.75);
  assert.equal(codex.windows[0].speech, `5-hour window, 75% used, ${resetLabel(resetsAt, now)}, near limit`);
  assert.equal(codex.windows[1].status, 'over limit');
  assert.equal(claude.message, 'No limit hit');
  assert.equal(claude.setup, true);
  assert.deepEqual(limitsRows({ claudeEnabled: true }, now), []);
  const [hit] = limitsRows({ ...data, codex: null, claude: { hit: { at: now, until: resetsAt, resetsAt } } }, now);
  assert.equal(hit.message, `5-hour limit hit · ${resetLabel(resetsAt, now)}`);
  assert.equal(hit.countdownAt, resetsAt);
  const [fallback] = limitsRows({ ...data, codex: null, claude: { hit: { at: now, until: resetsAt, resetsAt: null } } }, now);
  assert.equal(fallback.countdownAt, resetsAt);
  assert.equal(fallback.countdownPrefix, 'clears ');
  const [unknown] = limitsRows({ ...data, codex: { readingAt: now, short: null, long: { used: 74 } } }, now);
  assert.equal(unknown.windows[0].speech, '5-hour window, usage unknown');
  assert.equal(unknown.windows[1].status, '');
  const [early] = limitsRows({ ...data, threshold: 50 }, now);
  assert.equal(early.windows[0].status, 'over limit');
});

test('countdown and blocker reset labels use the supplied clock', () => {
  const now = new Date(2026, 0, 2, 10).getTime();
  const reset = now + 8000000;
  assert.equal(countdownText(reset, now), 'in 2h 13m');
  assert.equal(countdownText(reset, reset - 500), 'in 1 s');
  assert.equal(countdownText(reset, reset), '');
  const blocker = { kind: 'rate-limit', open: true, severity: 'blocking', text: 'Rate limit hit', resetsAt: reset };
  const time = new Date(reset).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  assert.equal(blockerReset(blocker, now), `resets ${time}`);
  assert.equal(blockerReset(blocker, reset), '');
  assert.equal(blockerReset({ ...blocker, open: false }, now), '');
  assert.match(bubbleFor({ status: 'failed', blockers: [blocker] }, now).text, /Rate limit hit · resets /);
  assert.equal(bubbleFor({ status: 'running', blockers: [blocker] }, reset).text, 'Rate limit hit');
});

test('configured tools show without local readings and explain the routing rule', () => {
  const [other] = limitsRows({ claudeEnabled: true, otherTools: ['Example Tool'] }, 0);
  assert.equal(other.label, 'Example Tool');
  assert.equal(other.message, 'not tracked');
  assert.match(other.explanation, /keeps no local usage record; it is switched away from only when it reports a limit error/);
});

let seq = 0;
const sess = (over) => ({
  key: 's' + ++seq,
  id: 'id' + seq + '-0000000000',
  status: 'running',
  blockers: [],
  plan: { total: 0, done: 0, active: null, items: [] },
  activity: { text: '' },
  background: { running: 0, items: [] },
  lastTest: null,
  counts: {},
  ...over,
});

test('state_mapping', () => {
  assert.equal(stateOf(sess({ status: 'failed', blockers: [{ open: true, severity: 'blocking', kind: 'question' }] })), 'fail');
  assert.equal(stateOf(sess({ status: 'waiting' })), 'need');
  assert.equal(stateOf(sess({ status: 'running', blockers: [{ open: true, severity: 'blocking', kind: 'rate-limit' }] })), 'need');
  assert.equal(stateOf(sess({ status: 'running', blockers: [{ open: true, severity: 'warning', kind: 'error' }] })), 'run');
  assert.equal(stateOf(sess({ status: 'stalled' })), 'stuck');
  assert.equal(stateOf(sess({ status: 'ended' })), 'done');
  assert.equal(stateLabel(sess({ status: 'interrupted' })), 'Stopped');
});
test('bubble_need_kinds', () => {
  assert.deepEqual(bubbleFor(sess({ status: 'running', blockers: [{ open: true, severity: 'blocking', kind: 'question', text: 'Waiting for your answer: Asking: Who can sign in?' }] })), { heading: 'Asking you', text: 'Who can sign in?', tone: 'ask' });
  assert.equal(bubbleFor(sess({ status: 'waiting', statusReason: 'Edit has been pending 40s — probably waiting for approval' })).heading, 'Waiting for approval');
  assert.equal(bubbleFor(sess({ status: 'running', blockers: [{ open: true, severity: 'blocking', kind: 'permission', text: 'Bash: Access is denied' }] })).heading, 'Blocked');
});
test('bubble_failure_prefers_specific', () => {
  const base = { status: 'failed', statusReason: 'Last turn ended with an error' };
  assert.equal(bubbleFor(sess({ ...base, lastTest: { status: 'failed', kind: 'test', summary: '2 of 6 failed' } })).text, 'test: 2 of 6 failed');
  assert.equal(bubbleFor(sess({ ...base, background: { running: 0, items: [{ status: 'failed', description: 'npm run check', exitCode: 1 }] } })).text, 'npm run check failed (exit 1)');
  assert.equal(bubbleFor(sess(base)).text, 'Last turn ended with an error');
  assert.equal(bubbleFor(sess(base)).heading, 'What went wrong');
});
test('bubble_failed_uses_latest_open_blocker', () => {
  const b = bubbleFor(sess({ status: 'failed', statusReason: 'r', lastTest: { status: 'failed', kind: 'test', summary: 'x' }, blockers: [{ open: true, severity: 'warning', kind: 'error', text: 'old' }, { open: true, severity: 'warning', kind: 'error', text: 'Waiting for your answer: newest' }, { open: false, severity: 'warning', kind: 'error', text: 'closed' }] }));
  assert.equal(b.text, 'newest');
  assert.equal(b.heading, 'What went wrong');
});
test('bubble_need_uses_latest_blocker', () => {
  const b = bubbleFor(sess({ blockers: [{ open: true, severity: 'blocking', kind: 'permission', text: 'Bash: denied' }, { open: true, severity: 'blocking', kind: 'question', text: 'Asking: Which db?' }] }));
  assert.deepEqual(b, { heading: 'Asking you', text: 'Which db?', tone: 'ask' });
});
test('bubble_doing_now_order', () => {
  assert.equal(bubbleFor(sess({ plan: { total: 3, done: 1, active: 'Write tests', items: [] }, activity: { text: 'Bash: npm test' } })).text, 'Write tests');
  assert.equal(bubbleFor(sess({ background: { running: 1, items: [{ status: 'running', description: 'Full check' }] }, activity: { text: 'Bash: npm test' } })).text, 'Full check');
  assert.equal(bubbleFor(sess({ activity: { text: 'Bash: npm test' }, task: 'Build it' })).text, 'Bash: npm test');
  assert.equal(bubbleFor(sess({ task: 'Build it\nmore' })).text, 'Build it');
});
test('bubble_never_empty', () => {
  for (const status of ['running', 'waiting', 'stalled', 'idle', 'failed', 'interrupted', 'completed', 'ended']) {
    const b = bubbleFor(sess({ status, task: null, name: null, model: null, project: null, activity: {}, plan: { total: 0, done: 0, items: [] } }));
    assert.ok(b.heading && b.text && !/undefined|null/.test(b.text), status);
  }
});
test('bubble_idle_and_long_text', () => {
  assert.deepEqual(bubbleFor(sess({ status: 'completed', finalMessage: 'All **done**. Next steps follow.' })), { heading: 'Last message', text: 'All done.', tone: 'quiet' });
  const t = bubbleFor(sess({ activity: { text: 'x'.repeat(300) } })).text;
  assert.equal(t.length, 160);
  assert.ok(t.endsWith('…'));
});
test('md_only_https_links', () => {
  assert.deepEqual(mdSegments('see [repo#5](https://github.com/o/r/pull/5) now'), [{ text: 'see ' }, { text: 'repo#5', href: 'https://github.com/o/r/pull/5' }, { text: ' now' }]);
  assert.deepEqual(mdSegments('[x](javascript:alert(1))'), [{ text: 'x' }]);
  assert.deepEqual(mdSegments('[x](http://a.b)'), [{ text: 'x' }]);
  assert.equal(mdToText('**bold** `code` <img onerror=x>'), 'bold code <img onerror=x>');
});
test('md_link_markdown_with_parens_and_text_after', () => {
  assert.deepEqual(mdSegments('[a](https://x.y/p_(1)) b'), [{ text: 'a', href: 'https://x.y/p_(1)' }, { text: ' b' }]);
  assert.deepEqual(mdSegments('no links'), [{ text: 'no links' }]);
});
test('short_model_and_ago', () => {
  assert.equal(shortModel('claude-opus-5-5', 'claude'), 'Opus');
  assert.equal(shortModel('claude-sonnet-5-5', 'claude'), 'Sonnet');
  assert.equal(shortModel('gpt-5-codex', 'codex'), 'Codex');
  assert.equal(shortModel(null, 'claude'), null);
  assert.equal(ago(1000, 3000), 'just now');
  assert.equal(ago(0 + 1, 3 * 60000 + 1), '3 min ago');
  assert.equal(ago(1, 2 * 3600000 + 1), '2 h ago');
  assert.equal(ago(1, 30000 + 1), '30 s ago');
  assert.equal(ago(1, 72 * 3600000 + 1), '3 d ago');
});
test('orphan_helper_stands_alone', () => {
  const p = sess({ key: 'p', status: 'idle' });
  const k1 = sess({ key: 'k1', parentKey: 'p', subagent: {}, status: 'failed' });
  const k2 = sess({ key: 'k2', parentKey: 'gone', subagent: {}, status: 'running' });
  const fam = foldFamilies([p, k1, k2]);
  assert.equal(fam.length, 2);
  assert.equal(fam.find((e) => e.s.key === 'p').helpers.length, 1);
  assert.equal(fam.find((e) => e.s.key === 'p').state, 'idle'); // a helper does not raise its parent
  assert.equal(fam.find((e) => e.s.key === 'k2').orphan, true);
  assert.equal(helperNote(fam.find((e) => e.s.key === 'p').helpers), '1 helper failed');
});
test('counts_match_entries', () => {
  const fam = foldFamilies([sess({ key: 'a', status: 'stalled' }), sess({ key: 'b', status: 'failed' }), sess({ key: 'c', parentKey: 'b', subagent: {}, status: 'running' })]);
  assert.deepEqual(counts(fam), { need: 0, run: 0, fail: 2, idle: 0, done: 0 });
});
test('room_puts_idle_and_done_on_shelf', () => {
  const list = [sess({ key: 'r', project: 'A' }), ...Array.from({ length: 120 }, (_, i) => sess({ key: 'd' + i, project: 'A', status: 'completed' })), sess({ key: 'w', project: 'B', status: 'waiting' })];
  const rooms = groupRooms(foldFamilies(list));
  assert.deepEqual(rooms.map((r) => r.project), ['B', 'A']);
  assert.equal(rooms[1].active.length, 1);
  assert.equal(rooms[1].shelf.length, 120);
  assert.equal(roomLine(rooms[1].counts), '1 working · 120 finished');
});
test('family_cycle_and_missing_project', () => {
  const a = sess({ key: 'a', parentKey: 'b', subagent: {} });
  const b = sess({ key: 'b', parentKey: 'a', subagent: {} });
  const fam = foldFamilies([a, b]);
  assert.equal(fam.length + fam.reduce((n, e) => n + e.helpers.length, 0), 2);
  assert.equal(groupRooms(foldFamilies([sess({ project: null })]))[0].project, '(no git repository)');
});
test('robot_builds_svg', () => {
  const { make } = require('../public/shared/robot.js');
  const doc = {
    createElementNS: (ns, tag) => ({ tag, ns, attrs: {}, kids: [], setAttribute(k, v) { this.attrs[k] = v; }, append(...k) { this.kids.push(...k); } }),
  };
  const root = make(doc, { agent: 'codex', state: 'fail', size: 'md' });
  assert.equal(root.tag, 'svg');
  assert.equal(root.attrs.class, 'bot bot-md a-codex st-fail');
  assert.equal(root.attrs['aria-hidden'], 'true');
  assert.equal(root.attrs.focusable, 'false');
  assert.equal(root.attrs.viewBox, '0 0 40 44');
  const all = (n) => [n, ...n.kids.flatMap(all)];
  assert.ok(all(root).some((n) => n.attrs.class === 'arm-r'));
});

// ---- bgLine ----
test('bgline_progress_and_elapsed', () => {
  const now = 1_800_000_000_000;
  const r = bgLine({ kind: 'command', description: 'npm test', startedAt: now - 192000, progress: { done: 45, total: 120 }, lastOutputAt: now - 1000 }, now, 600000);
  assert.deepEqual(r, { name: 'npm test', elapsed: '3m 12s', progress: { ratio: 0.375, text: '45/120' }, quiet: null, line: null });
  assert.equal(dur(45000), '45 s');
  assert.equal(dur(3900000), '1h 05m');
});

test('bgline_percent_and_line', () => {
  const now = 1_800_000_000_000;
  const p = bgLine({ kind: 'command', progress: { pct: 37 }, lastOutputAt: now }, now, 600000);
  assert.deepEqual(p.progress, { ratio: 0.37, text: '37%' });
  assert.equal(bgLine({ progress: { done: 9, total: 3 } }, now, 600000).progress.ratio, 1);
  const l = bgLine({ kind: 'command', progress: null, lastLine: 'built 12 files', lastOutputAt: now }, now, 600000);
  assert.equal(l.line, 'built 12 files');
  assert.equal(bgLine({ progress: { pct: 37 }, lastLine: 'x' }, now, 600000).line, null);
});

test('bgline_quiet_only_for_commands', () => {
  const now = 1_800_000_000_000;
  const it = { kind: 'command', lastOutputAt: now - 12 * 60000, lastLine: 'old' };
  const q = bgLine(it, now, 600000);
  assert.equal(q.quiet, 'no output for 12 min');
  assert.equal(q.line, null);
  assert.equal(bgLine({ ...it, kind: 'monitor' }, now, 600000).quiet, null);
  assert.equal(bgLine({ ...it, lastOutputAt: now - 9 * 60000 }, now, 600000).quiet, null);
  assert.equal(bgLine({ ...it, lastOutputAt: now + 5000 }, now, 600000).quiet, null);
});

test('bgline_bad_times_and_missing_fields', () => {
  const now = 1_800_000_000_000;
  assert.equal(bgLine({ startedAt: now + 5000 }, now, 600000).elapsed, null);
  assert.deepEqual(bgLine({}, now, 600000), { name: 'Background command', elapsed: null, progress: null, quiet: null, line: null });
  assert.doesNotThrow(() => bgLine(null, now, undefined));
  assert.equal(bgLine({ progress: { done: 5, total: 0 } }, now, 600000).progress, null);
  assert.equal(bgLine({ description: 'x'.repeat(100) }, now, 600000).name.length, 60);
});

test('quiet_flip_detection', () => {
  const now = 1_800_000_000_000;
  assert.equal(quietFlipped(now - 9 * 60000, false, now, 600000), false);
  assert.equal(quietFlipped(now - 11 * 60000, false, now, 600000), true);
  assert.equal(quietFlipped(now - 11 * 60000, true, now, 600000), false);
  assert.equal(quietFlipped(now - 1000, true, now, 600000), true);
});

test('bgline_sig_tracks_last_output_not_the_clock', () => {
  const now = 1_800_000_000_000;
  const it = { id: 'a', kind: 'command', description: 'npm test', startedAt: now - 60000, progress: { done: 45, total: 120 }, lastOutputAt: now - 5000 };
  const sig = bgLineSig(it, now, 600000);
  assert.equal(bgLineSig(it, now + 30000, 600000), sig, 'elapsed time never changes the signature');
  assert.notEqual(bgLineSig({ ...it, lastOutputAt: now - 1000 }, now, 600000), sig, 'new output rebuilds the line');
  const w = { ...it, kind: 'monitor' };
  assert.equal(bgLineSig({ ...w, lastOutputAt: now }, now, 600000), bgLineSig({ ...w, lastOutputAt: now - 9999 }, now, 600000), 'watches have no data-lo');
  assert.doesNotThrow(() => bgLineSig(null, now, undefined));
});

test('stale_data_lo_cannot_loop_the_ticker', () => {
  // Model of the page: a line is rebuilt only when its signature changes, and carries data-lo / data-quiet.
  // Output keeps arriving (lastOutputAt advances every 30 s) while text and progress never change.
  const t0 = 1_800_000_000_000;
  const stall = 600000;
  const item = (now) => ({ id: 'a', kind: 'command', description: 'watch', progress: { done: 3, total: 9 }, lastOutputAt: now - 2000 });
  let dom = null; // { sig, lo, quiet }
  let schedules = 0;
  const render = (now) => {
    const it = item(now);
    const sig = bgLineSig(it, now, stall);
    if (!dom || dom.sig !== sig) dom = { sig, lo: it.lastOutputAt, quiet: !!bgLine(it, now, stall).quiet };
  };
  render(t0);
  for (let now = t0; now < t0 + 25 * 60000; now += 1000) {
    if (now % 30000 === 0) render(now); // a server push
    if (quietFlipped(dom.lo, dom.quiet, now, stall)) { schedules++; render(now); }
  }
  assert.equal(schedules, 0);
});

test('bg_speech_reads_progress_elapsed_and_quiet', () => {
  const now = 1_800_000_000_000;
  assert.equal(bgSpeech({ kind: 'command', description: 'npm test', startedAt: now - 192000, progress: { done: 45, total: 120 }, lastOutputAt: now - 1000 }, now, 600000), 'npm test, 45 of 120, running 3 minutes');
  assert.equal(bgSpeech({ kind: 'command', description: 'npm run dev', startedAt: now - 3600000, lastOutputAt: now - 12 * 60000 }, now, 600000), 'npm run dev, no output for 12 minutes');
  assert.equal(bgSpeech({ kind: 'command', command: 'build', progress: { pct: 37 }, startedAt: now - 1000 }, now, 600000), 'build, 37 percent, running 1 second');
  assert.equal(bgSpeech({ kind: 'monitor', description: 'tail', lastOutputAt: now - 99 * 60000, lastLine: 'ok' }, now, 600000), 'tail, latest output ok');
  assert.equal(spokenDur(3900000), '1 hour 5 minutes');
  assert.equal(spokenDur(-1), null);
  assert.doesNotThrow(() => bgSpeech(null, now, undefined));
});
