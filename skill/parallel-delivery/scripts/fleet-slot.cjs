'use strict';
// Computes the isolated port and database slot for a story's issue number.

const SLOTS = 600;
const PORT_START = 20000;
const PORT_STRIDE = 20;

function parseIssue(issue) {
  if (typeof issue === 'number') {
    if (Number.isSafeInteger(issue) && issue > 0) return issue;
  } else if (typeof issue === 'string' && /^[1-9][0-9]*$/.test(issue)) {
    const n = Number(issue);
    if (Number.isSafeInteger(n) && n > 0) return n;
  }
  throw new RangeError(`Expected a positive whole issue number, got: ${String(issue)}`);
}

function slotFor(issue) {
  const n = parseIssue(issue);
  const slot = n % SLOTS;
  const portBase = PORT_START + slot * PORT_STRIDE;
  const dbSuffix = `_s${slot}`;
  return {
    slot,
    portBase,
    dbSuffix,
    env: {
      FLEET_SLOT: String(slot),
      FLEET_PORT_BASE: String(portBase),
      FLEET_DB_SUFFIX: dbSuffix,
    },
  };
}

function main(argv = process.argv.slice(2)) {
  if (argv[0] === '-h' || argv[0] === '--help') {
    process.stdout.write('Usage: node fleet-slot.cjs <issue>\n');
    return 0;
  }
  if (argv.length !== 1) {
    process.stderr.write('Usage: node fleet-slot.cjs <issue>\n');
    return 1;
  }
  try {
    const { env } = slotFor(argv[0]);
    for (const [key, value] of Object.entries(env)) {
      process.stdout.write(`${key}=${value}\n`);
    }
    return 0;
  } catch (err) {
    process.stderr.write(`${err.message}\n`);
    return 1;
  }
}

if (require.main === module) {
  process.exitCode = main();
}

module.exports = { slotFor };
