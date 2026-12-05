'use strict';
const { stripAnsi, clip } = require('./util');

const READ_ONLY_VERBS = /^(?:git|grep|rg|egrep|fgrep|cat|type|echo|ls|dir|sed|awk|head|tail|find|get-content|select-string|findstr|gc|write-output|write-host|printf|which|where|man|less|more|code|open|start-process)\b/i;

const TEST_RULES = [
  ['test', /\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:test(?::\S+)?|t|ci|e2e|verify|check)\b/i],
  ['test', /\b(?:pytest|py\.test|vitest|jest|mocha|ava|tap|playwright\s+test|cypress\s+run|go\s+test|cargo\s+(?:test|nextest)|dotnet\s+test|phpunit|rspec|rake\s+test|deno\s+test|bun\s+test|ctest|swift\s+test|mvnw?\s+.*\btest\b|gradlew?\s+.*\btest\b)\b/i],
  ['test', /\bnode(?:\s+--?\S+)*\s+--test\b/i],
  ['lint', /\b(?:eslint|ruff|flake8|pylint|biome\s+(?:check|lint)|golangci-lint|clippy|(?:npm|pnpm|yarn)\s+(?:run\s+)?lint(?::\S+)?)\b/i],
  ['typecheck', /\b(?:tsc(?:\s+.*)?\s--noEmit|mypy|pyright|(?:npm|pnpm|yarn)\s+(?:run\s+)?(?:typecheck|type-check|tsc))\b/i],
  ['build', /\b(?:(?:npm|pnpm|yarn)\s+(?:run\s+)?build|cargo\s+build|go\s+build|dotnet\s+build|mvnw?\s+.*(?:package|compile)|gradlew?\s+build)\b/i],
];

/** @returns {'test'|'lint'|'typecheck'|'build'|null} */
function classifyCommand(command) {
  if (!command) return null;
  // ignore heredoc bodies: a script that merely mentions "npm test" is not a test run
  const head = String(command).split(/<<-?\s*['"]?\w+['"]?/)[0];
  const segments = head.split(/&&|\|\||;|\r?\n|\|/);
  for (let seg of segments) {
    seg = seg.trim().replace(/^(?:\w+=\S+\s+)+/, '').replace(/^cd\s+\S+\s*/i, '');
    if (!seg || READ_ONLY_VERBS.test(seg)) continue;
    for (const [kind, re] of TEST_RULES) if (re.test(seg)) return kind;
  }
  return null;
}

function num(m, i) {
  return m && m[i] != null ? Number(m[i]) : null;
}

/**
 * Pull pass/fail counts out of common test runners' output. `failedFlag` is the tool's own
 * verdict (non-zero exit / is_error). Returns status 'passed' | 'failed' | 'unknown'.
 */
function parseTestOutput(rawOutput, failedFlag) {
  // drop harness noise that Claude's Bash tool appends to every result
  const out = stripAnsi(rawOutput || '').split('\n').filter((l) => !/^Shell cwd was reset/.test(l.trim())).join('\n');
  let passed = null, failed = null, skipped = null, total = null;

  // node:test (TAP-ish "# pass 3" or spec reporter "ℹ pass 3")
  const nodeCount = (name) => {
    const m = new RegExp(`(?:^|\\n)\\s*(?:#|ℹ)\\s*${name}\\s+(\\d+)`, 'g');
    let last = null, x;
    while ((x = m.exec(out))) last = x;
    return last ? Number(last[1]) : null;
  };
  const nt = nodeCount('tests');
  if (nt != null) {
    total = nt;
    passed = nodeCount('pass');
    failed = nodeCount('fail');
    skipped = nodeCount('skipped');
  }

  if (total == null) {
    // Jest: "Tests:       1 failed, 2 skipped, 10 passed, 13 total"
    const j = /Tests:\s+(.*?)\s*,?\s*(\d+) total/i.exec(out);
    if (j) {
      total = Number(j[2]);
      passed = num(/(\d+) passed/.exec(j[1]), 1) ?? 0;
      failed = num(/(\d+) failed/.exec(j[1]), 1) ?? 0;
      skipped = num(/(\d+) (?:skipped|todo)/.exec(j[1]), 1) ?? 0;
    }
  }
  if (total == null) {
    // Vitest: "      Tests  1 failed | 10 passed | 2 skipped (13)"
    const v = /^\s*Tests\s+(.+)$/im.exec(out);
    if (v && /passed|failed/.test(v[1])) {
      passed = num(/(\d+) passed/.exec(v[1]), 1) ?? 0;
      failed = num(/(\d+) failed/.exec(v[1]), 1) ?? 0;
      skipped = num(/(\d+) skipped/.exec(v[1]), 1) ?? 0;
      total = num(/\((\d+)\)/.exec(v[1]), 1) ?? passed + failed + skipped;
    }
  }
  if (total == null) {
    // pytest: "== 1 failed, 10 passed, 2 skipped in 0.32s ==" (also the short "10 passed in 0.1s")
    const lines = out.split('\n').filter((l) => /\b(?:passed|failed|error|errors)\b.* in [\d.]+s/.test(l));
    const p = lines.length ? lines[lines.length - 1] : null;
    if (p) {
      passed = num(/(\d+) passed/.exec(p), 1) ?? 0;
      failed = (num(/(\d+) failed/.exec(p), 1) ?? 0) + (num(/(\d+) errors?/.exec(p), 1) ?? 0);
      skipped = num(/(\d+) skipped/.exec(p), 1) ?? 0;
      total = passed + failed + skipped;
    }
  }
  if (total == null) {
    // cargo: "test result: ok. 5 passed; 0 failed; 1 ignored"
    const re = /test result: (?:ok|FAILED)\. (\d+) passed; (\d+) failed(?:; (\d+) ignored)?/g;
    let x, p = 0, f = 0, s = 0, any = false;
    while ((x = re.exec(out))) {
      any = true;
      p += +x[1];
      f += +x[2];
      s += +(x[3] || 0);
    }
    if (any) {
      passed = p;
      failed = f;
      skipped = s;
      total = p + f + s;
    }
  }
  if (total == null && /^(?:ok|FAIL)\s+\S+/m.test(out)) {
    // go test: package lines
    const ok = (out.match(/^ok\s+\S+/gm) || []).length;
    const bad = (out.match(/^FAIL\s+\S+/gm) || []).length;
    passed = ok;
    failed = bad;
    total = ok + bad;
  }

  let status = 'unknown';
  if (failed != null && failed > 0) status = 'failed';
  else if (failedFlag) status = 'failed';
  else if (total != null && total >= 0 && failed === 0) status = 'passed';
  else if (failedFlag === false) status = 'passed'; // exit code 0 and no counts to contradict it

  const lastLine = out.split('\n').map((l) => l.trim()).filter(Boolean).pop() || '';
  let summary;
  if (total != null) summary = `${passed ?? 0} passed` + (failed ? `, ${failed} failed` : '') + (skipped ? `, ${skipped} skipped` : '') + ` of ${total}`;
  else if (status === 'passed') summary = 'no errors reported';
  else summary = clip(lastLine, 140, { oneLine: true }) || status;
  return { status, passed, failed, skipped, total, summary };
}

module.exports = { classifyCommand, parseTestOutput };
