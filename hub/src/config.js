'use strict';
const fs = require('node:fs');
const path = require('node:path');

const DEFAULTS = {
  host: '127.0.0.1',
  port: 4318,
  passwordHash: null, // from `hash-password`; viewers cannot sign in without it
  tls: null, // { cert, key } file paths: serve HTTPS directly
  behindProxy: false, // a reverse proxy terminates TLS in front of the hub
  historyHours: 24, // sessions of a device silent this long are dropped
  devicesFile: null, // default: hub-devices.json next to the config file (or in the working folder)
  stateFile: null, // default: hub-state.json next to the config file (or in the working folder)
};

function parseFlags(argv) {
  const flags = {};
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) {
      rest.push(a);
      continue;
    }
    const [rawKey, inline] = a.slice(2).split('=');
    const k = rawKey.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
    if (inline !== undefined) flags[k] = inline;
    else if (argv[i + 1] && !argv[i + 1].startsWith('--')) flags[k] = argv[++i];
    else flags[k] = true;
  }
  return { flags, rest };
}

/** Defaults, then the JSON config file (--config / AMD_HUB_CONFIG / ./hub.config.json), then flags. */
function loadHubConfig({ argv = process.argv.slice(2), env = process.env } = {}) {
  const { flags, rest } = parseFlags(argv);
  const cfg = { ...DEFAULTS };
  const file = flags.config || env.AMD_HUB_CONFIG || (fs.existsSync('hub.config.json') ? 'hub.config.json' : null);
  if (file) {
    try {
      Object.assign(cfg, JSON.parse(fs.readFileSync(file, 'utf8')));
    } catch (e) {
      throw new Error(`Cannot read config file ${file}: ${e.message}`);
    }
  }
  if (flags.host !== undefined) cfg.host = String(flags.host);
  if (flags.port !== undefined) cfg.port = Number(flags.port);
  if (flags.behindProxy) cfg.behindProxy = true;
  if (flags.devicesFile) cfg.devicesFile = String(flags.devicesFile);
  if (flags.stateFile) cfg.stateFile = String(flags.stateFile);
  cfg.port = Number.isInteger(cfg.port) && cfg.port >= 0 && cfg.port < 65536 ? cfg.port : DEFAULTS.port;
  cfg.historyHours = Number(cfg.historyHours) > 0 ? Number(cfg.historyHours) : DEFAULTS.historyHours;
  cfg.historyMs = cfg.historyHours * 3600000;
  cfg.tls = cfg.tls && cfg.tls.cert && cfg.tls.key ? { cert: String(cfg.tls.cert), key: String(cfg.tls.key) } : null;
  cfg.behindProxy = cfg.behindProxy === true;
  const baseDir = file ? path.dirname(path.resolve(file)) : process.cwd();
  cfg.devicesFile = path.resolve(cfg.devicesFile || path.join(baseDir, 'hub-devices.json'));
  cfg.stateFile = path.resolve(cfg.stateFile || path.join(baseDir, 'hub-state.json'));
  cfg.args = rest;
  return cfg;
}

function isLoopback(host) {
  return host === 'localhost' || host === '::1' || host === '[::1]' || /^127\./.test(host);
}

module.exports = { loadHubConfig, isLoopback, DEFAULTS };
