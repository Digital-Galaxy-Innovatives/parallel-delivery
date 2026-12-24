#!/usr/bin/env node
'use strict';
// One pass over the project's board: read it, decide by the rules, ask an agent only for judgement, act, end.
const fs = require('node:fs');
const path = require('node:path');
const settings = require('./fleet/settings.cjs');
const { connect, run } = require('./fleet/github.cjs');
const board = require('./fleet/board.cjs');
const rules = require('./fleet/rules.cjs');
const coordinator = require('./fleet/coordinator.cjs');
const act = require('./fleet/act.cjs');
const progress = require('./fleet/progress.cjs');

const USAGE = `Usage: node fleet-pass.cjs [--dry-run] [--help]

Run at the project's root. One pass: reads delivery.yml and the board on GitHub, decides what happens next, does it,
records it on the status issue and ends. Needs git, gh signed in, and fleet: on in delivery.yml.

  --dry-run  print the actions and do none

Exit codes: 0 the pass finished, 1 it could not work.
`;

const say = (line) => process.stdout.write(`${line}\n`);

async function main(args) {
  if (args.includes('--help') || args.includes('-h')) { process.stdout.write(USAGE); return 0; }
  if (args.some((a) => a !== '--dry-run')) { process.stderr.write(USAGE); return 1; }
  const dryRun = args.includes('--dry-run');
  // Held here only: no program the pass starts is given it.
  const token = (process.env.FLEET_HUB_TOKEN || '').trim();
  delete process.env.FLEET_HUB_TOKEN;

  const top = run('git', ['rev-parse', '--show-toplevel']);
  const root = top.code === 0 ? top.stdout.trim() : process.cwd();
  const file = path.join(root, 'delivery.yml');
  if (!fs.existsSync(file)) { process.stderr.write('No delivery.yml at the project root: nothing to work from.\n'); return 1; }
  const text = fs.readFileSync(file, 'utf8');
  // Before fleet: is looked at: "fleet : on" must not read as a fleet that is off.
  const wrong = settings.misspelt(text, settings.KEYS);
  if (wrong.length) { process.stderr.write(`${wrong.join('\n')}\n`); return 1; }
  const cfg = settings.parse(text);
  if (cfg.fleet !== 'on') { say('fleet is off in delivery.yml: nothing done.'); return 0; }
  if (!cfg.working_branch) { process.stderr.write('No working_branch in delivery.yml.\n'); return 1; }

  const gh = connect(root);
  if (dryRun) return pass(cfg, root, gh, { dryRun, token });
  const lock = gh.passLockFile();
  const holder = board.takeLock(lock);
  if (holder) { say(`another fleet pass (${holder}) is running in this checkout: nothing done.`); return 0; }
  try {
    return await pass(cfg, root, gh, { dryRun, token });
  } finally {
    board.dropLock(lock);
  }
}

async function pass(cfg, root, gh, { dryRun, token }) {
  let s;
  try {
    s = board.read(gh, cfg, Date.now());
  } catch (e) {
    process.stderr.write(`Could not read the board: ${e.message}\n`);
    return 1;
  }
  for (const line of s.bad) say(`ignored: ${line}`);

  const { asked } = rules.plan(s, null);
  let answer = null;
  let refused = [];
  let down = false;
  if (Object.values(asked).some((list) => list.length)) {
    const why = coordinator.unusable(cfg.coordinator);
    let reply = { error: why };
    if (!why) {
      const made = coordinator.prompt(s, asked);
      const env = { ...process.env };
      // Whatever the case of the name: Windows reads them all the same, and a copied environment does not.
      for (const key of Object.keys(env).filter((k) => /^(GH|GITHUB)(_ENTERPRISE)?_TOKEN$/i.test(k))) delete env[key];
      reply = await coordinator.ask(cfg.coordinator, made.text, { cwd: root, env });
      if (!reply.error) ({ answer, refused } = coordinator.check(reply.text, made.asked, s));
    }
    if (reply.error) { say(reply.error); refused = [`${reply.error}.`]; }
    down = !answer;
  }

  const plan = rules.plan(s, answer);
  const outcome = await act.perform(s, plan, { gh, root, scripts: __dirname, dryRun, refused, down,
    paragraph: answer?.status || '', say: (line) => say(dryRun ? `would: ${line}` : line) });

  if (!dryRun && cfg.team_hub && token) say(await progress.post(cfg.team_hub, token, progress.payload(outcome, s.working.check)));
  return 0;
}

main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (e) => {
  process.stderr.write(`The pass could not work: ${e.message}\n`);
  process.exitCode = 1;
});
