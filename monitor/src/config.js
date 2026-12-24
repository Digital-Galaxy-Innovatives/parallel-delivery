'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { normalizeRemote } = require('./git');
const { normHubUrl } = require('./share');
const { DEFAULT_USAGE_LIMIT, usageThreshold } = require('./limits');

/**
 * Nothing project-specific lives here. Everything comes from defaults, an optional JSON file
 * (--config / AMD_CONFIG / ./agent-monitor.config.json) and environment variables, in that order.
 */
const DEFAULTS = {
  host: '127.0.0.1',
  port: 4317,
  allowRemote: false,
  claudeHome: path.join(os.homedir(), '.claude'),
  codexHome: path.join(os.homedir(), '.codex'),
  claudeUsageFile: path.join(os.homedir(), '.agent-usage', 'claude.json'),
  usageLimit: DEFAULT_USAGE_LIMIT,
  limitsOtherTools: [],
  enableClaude: true,
  enableCodex: true,
  claudeSubagents: true, // also track Claude subagents (each shown under the session that started it)
  historyHours: 24, // sessions untouched for longer than this are not tracked
  pollMs: 1000, // tail active sessions this often
  idlePollMs: 10000, // tail ended/dormant sessions this often
  discoverMs: 5000, // look for new sessions this often
  processMs: 15000, // full process-table scan (a cheap per-PID probe runs in between)
  stallMinutes: 10, // an open turn with no transcript activity for this long is "stalled"
  approvalHintSeconds: 45, // quick tools pending longer than this are probably waiting for approval
  initialWindowMB: 8, // when first seeing a huge transcript, read only this much of the tail
};

function num(v, fallback) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function bool(v) {
  return /^(1|true|yes|on)$/i.test(String(v));
}

function loadConfig({ argv = process.argv.slice(2), env = process.env, readConfigFile = true } = {}) {
  const cfg = { ...DEFAULTS };
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const [rawKey, inline] = a.slice(2).split('=');
    const k = rawKey.replace(/-([a-z])/g, (_, c) => c.toUpperCase()); // --claude-home → claudeHome
    if (inline !== undefined) flags[k] = inline;
    else if (argv[i + 1] && !argv[i + 1].startsWith('--')) flags[k] = argv[++i];
    else flags[k] = true;
  }

  const file = readConfigFile && (flags.config || env.AMD_CONFIG || (fs.existsSync('agent-monitor.config.json') ? 'agent-monitor.config.json' : null));
  if (file) {
    try {
      Object.assign(cfg, JSON.parse(fs.readFileSync(file, 'utf8')));
    } catch (e) {
      throw new Error(`Cannot read config file ${file}: ${e.message}`);
    }
  }

  const map = {
    AMD_HOST: ['host', String],
    AMD_PORT: ['port', Number],
    AMD_CLAUDE_HOME: ['claudeHome', String],
    AMD_CODEX_HOME: ['codexHome', String],
    AMD_HISTORY_HOURS: ['historyHours', Number],
    AMD_POLL_MS: ['pollMs', Number],
    AMD_STALL_MINUTES: ['stallMinutes', Number],
    AMD_USAGE_LIMIT: ['usageLimit', String],
    PARALLEL_DELIVERY_CLAUDE_USAGE_FILE: ['claudeUsageFile', String],
  };
  for (const [e, [k, f]] of Object.entries(map)) if (env[e] != null && env[e] !== '') cfg[k] = f(env[e]);
  if (env.AMD_ALLOW_REMOTE != null) cfg.allowRemote = bool(env.AMD_ALLOW_REMOTE);
  if (env.AMD_DISABLE_CODEX != null) cfg.enableCodex = !bool(env.AMD_DISABLE_CODEX);
  if (env.AMD_DISABLE_CLAUDE != null) cfg.enableClaude = !bool(env.AMD_DISABLE_CLAUDE);
  if (env.AMD_NO_SUBAGENTS != null) cfg.claudeSubagents = !bool(env.AMD_NO_SUBAGENTS);

  for (const k of ['host', 'claudeHome', 'codexHome']) if (flags[k] !== undefined) cfg[k] = String(flags[k]);
  for (const k of ['port', 'historyHours', 'pollMs', 'stallMinutes']) if (flags[k] !== undefined) cfg[k] = Number(flags[k]);
  cfg.usageLimit = usageThreshold(flags.usageLimit ?? cfg.usageLimit);
  const otherTools = new Map();
  for (const value of Array.isArray(cfg.limitsOtherTools) ? cfg.limitsOtherTools : []) {
    const label = typeof value === 'string' ? value.trim() : '';
    if (label && !otherTools.has(label.toLowerCase())) otherTools.set(label.toLowerCase(), label);
  }
  cfg.limitsOtherTools = [...otherTools.values()];
  if (flags.allowRemote) cfg.allowRemote = true;
  if (flags.noCodex) cfg.enableCodex = false;
  if (flags.noClaude) cfg.enableClaude = false;
  if (flags.noSubagents) cfg.claudeSubagents = false;
  cfg.once = !!flags.once;
  cfg.help = !!(flags.help || flags.h);

  cfg.port = Number.isInteger(cfg.port) && cfg.port >= 0 && cfg.port < 65536 ? cfg.port : DEFAULTS.port;
  for (const k of ['historyHours', 'pollMs', 'idlePollMs', 'discoverMs', 'processMs', 'stallMinutes', 'approvalHintSeconds', 'initialWindowMB']) {
    cfg[k] = num(cfg[k], DEFAULTS[k]);
  }
  cfg.claudeHome = path.resolve(cfg.claudeHome);
  cfg.codexHome = path.resolve(cfg.codexHome);
  cfg.stallMs = cfg.stallMinutes * 60000;
  cfg.historyMs = cfg.historyHours * 3600000;
  cfg.report = normalizeReport(cfg.report, env);
  return cfg;
}

/**
 * The config file's `report` block: which team hubs to send shared sessions to. Only from the
 * config file (it names projects and holds tokens). https only, except a loopback hub for testing.
 */
function normalizeReport(raw, env = {}) {
  if (!raw || !Array.isArray(raw.hubs) || !raw.hubs.length) return null;
  const hubs = raw.hubs.map((h, i) => {
    const where = `report.hubs[${i}]`;
    let u;
    try {
      u = new URL(String(h.url));
    } catch {
      throw new Error(`${where}: url is not a URL`);
    }
    if (u.protocol !== 'https:' && !(u.protocol === 'http:' && isLoopback(u.hostname))) throw new Error(`${where}: the hub must use https`);
    const token = h.token || (h.tokenEnv ? env[h.tokenEnv] : null);
    if (!token) throw new Error(`${where}: no token (set token, or tokenEnv naming a set environment variable)`);
    const projects = (Array.isArray(h.projects) ? h.projects : []).map((p) => normalizeRemote(p) || normalizeRemote(`https://${p}`) || String(p).toLowerCase());
    return { url: normHubUrl(u.href), token: String(token), projects };
  });
  return { hubs };
}

function isLoopback(host) {
  return host === 'localhost' || host === '::1' || host === '[::1]' || /^127\./.test(host);
}

module.exports = { loadConfig, DEFAULTS, isLoopback, normalizeReport };
