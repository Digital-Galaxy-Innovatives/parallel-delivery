#!/usr/bin/env node
'use strict';
const { loadConfig, isLoopback } = require('./config');
const { Store } = require('./store');
const { createServer } = require('./server');
const { Reporter } = require('./report');

const HELP = `agent-monitor — read-only dashboard for Claude Code and Codex sessions

Usage: node src/index.js [options]
  --port <n>            port (default 4317; env AMD_PORT)
  --host <addr>         bind address (default 127.0.0.1; non-loopback needs --allow-remote)
  --claude-home <dir>   Claude Code data dir (default ~/.claude; env AMD_CLAUDE_HOME)
  --codex-home <dir>    Codex data dir (default ~/.codex; env AMD_CODEX_HOME)
  --history-hours <n>   track sessions active within this window (default 24)
  --stall-minutes <n>   "stalled" threshold for an open turn (default 10)
  --usage-limit <n>     usage warning threshold (50–100, default 90; env AMD_USAGE_LIMIT)
  --no-claude | --no-codex
  --no-subagents        do not track Claude subagents (env AMD_NO_SUBAGENTS=1)
  --config <file>       JSON config (also ./agent-monitor.config.json)
  --once                print a JSON snapshot and exit
`;

async function main() {
  const cfg = loadConfig();
  if (cfg.help) return console.log(HELP);
  if (!isLoopback(cfg.host) && !cfg.allowRemote) {
    console.error(`Refusing to bind ${cfg.host}: transcripts can contain secrets. Pass --allow-remote if you really mean it.`);
    process.exit(2);
  }
  const store = new Store(cfg);
  if (cfg.once) {
    await store.prime();
    console.log(JSON.stringify({ sessions: store.list(), meta: store.meta() }, null, 2));
    return;
  }

  const server = createServer(store, cfg);
  server.on('error', (e) => {
    console.error(e.code === 'EADDRINUSE' ? `Port ${cfg.port} is in use. Try --port <n>.` : e.message);
    process.exit(1);
  });
  server.listen(cfg.port, cfg.host, () => {
    const addr = server.address();
    console.log(`Agent monitor (read-only) on http://${cfg.host === '::1' ? '[::1]' : cfg.host}:${addr.port}`);
    console.log(`Claude: ${cfg.enableClaude ? cfg.claudeHome : 'off'} · Codex: ${cfg.enableCodex ? cfg.codexHome : 'off'} · last ${cfg.historyHours}h`);
  });
  // The page is served immediately; sessions stream in over SSE as the first scan completes.
  const reporter = cfg.report ? new Reporter(store, cfg) : null;
  if (reporter) {
    store.reportStatus = () => reporter.status();
    console.log(`Reporting shared projects to: ${cfg.report.hubs.map((h) => h.url).join(', ')}`);
  }
  store
    .prime()
    .then(() => {
      store.start();
      if (reporter) reporter.start();
    })
    .catch((e) => console.error('initial scan failed:', e));
  const bye = () => {
    if (reporter) reporter.stop();
    store.stop();
    server.closeAll();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 500).unref();
  };
  process.on('SIGINT', bye);
  process.on('SIGTERM', bye);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
