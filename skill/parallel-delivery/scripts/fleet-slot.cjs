'use strict';
// Computes the isolated port and database slot for a story's issue number.
const fs = require('node:fs');

const SLOTS = 600;
const DEFAULT_PORT_START = 20000;
const PORT_STRIDE = 20;
const MIN_PORT_START = 1024;
const MAX_PORT_END = 65536;
const MAX_PORT_START = MAX_PORT_END - SLOTS * PORT_STRIDE; // 53536
const DEFAULT_PORT_START_FILE = '/etc/parallel-delivery/port-start';

const USAGE = [
  'Usage: node fleet-slot.cjs <issue>',
  '',
  `First port order: FLEET_PORT_START, else the first line of ${DEFAULT_PORT_START_FILE}, else ${DEFAULT_PORT_START}.`,
  `Valid range: ${MIN_PORT_START}..${MAX_PORT_START} (${SLOTS} slots of ${PORT_STRIDE} ports, all below ${MAX_PORT_END}).`,
].join('\n') + '\n';

function parseIssue(issue) {
  if (typeof issue === 'number') {
    if (Number.isSafeInteger(issue) && issue > 0) return issue;
  } else if (typeof issue === 'string' && /^[1-9][0-9]*$/.test(issue)) {
    const n = Number(issue);
    if (Number.isSafeInteger(n) && n > 0) return n;
  }
  throw new RangeError(`Expected a positive whole issue number, got: ${String(issue)}`);
}

function parsePortStart(raw, source) {
  const value = String(raw ?? '').trim();
  if (/^[1-9][0-9]*$/.test(value)) {
    const n = Number(value);
    if (Number.isSafeInteger(n) && n >= MIN_PORT_START && n <= MAX_PORT_START) return n;
  }
  throw new RangeError(
    `Invalid port start in ${source}: must be a whole number from ${MIN_PORT_START} to ${MAX_PORT_START} (${SLOTS} slots of ${PORT_STRIDE} ports below ${MAX_PORT_END})`,
  );
}

function resolvePortStart(portStartFile = DEFAULT_PORT_START_FILE) {
  const fromEnv = process.env.FLEET_PORT_START;
  if (fromEnv !== undefined && fromEnv !== '') {
    return parsePortStart(fromEnv, 'FLEET_PORT_START');
  }
  let text;
  try {
    text = fs.readFileSync(portStartFile, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') return DEFAULT_PORT_START;
    throw new Error(`Could not read port start file ${portStartFile}: ${err.message}`);
  }
  const firstLine = text.split(/\r?\n/)[0];
  return parsePortStart(firstLine, portStartFile);
}

function slotFor(issue, portStartFile = DEFAULT_PORT_START_FILE, { check = false } = {}) {
  const n = parseIssue(issue);
  const portStart = resolvePortStart(portStartFile);
  const baseSlot = n % SLOTS;
  // Of each issue's 20 ports, the first 10 belong to whoever builds and the last 10 to the check workflow,
  // so both can run at once for the same issue on one server without colliding on ports or databases.
  const slot = check ? SLOTS + baseSlot : baseSlot;
  const portBase = portStart + baseSlot * PORT_STRIDE + (check ? 10 : 0);
  const dbSuffix = check ? `_c${baseSlot}` : `_s${baseSlot}`;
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
    process.stdout.write(USAGE);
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
