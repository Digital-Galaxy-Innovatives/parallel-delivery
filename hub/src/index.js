#!/usr/bin/env node
'use strict';
const { loadHubConfig } = require('./config');
const { DeviceRegistry } = require('./devices');
const { hashPassword } = require('./auth');

const HELP = `agent-hub — team dashboard for the agent monitor (view-only)

Usage: node src/index.js <command> [options]
  serve                              run the hub
  add-device <developer> <device>    register a device; prints its token once
  revoke-device <device>             stop a device's token from working
  list-devices                       show registered devices
  hash-password                      read a password on stdin, print the passwordHash for the config

Options:
  --config <file>     JSON config (also AMD_HUB_CONFIG, ./hub.config.json)
  --host <addr>       bind address (default 127.0.0.1; a non-loopback address needs tls or --behind-proxy)
  --port <n>          port (default 4318)
  --behind-proxy      a reverse proxy in front of the hub terminates TLS
  --devices-file <f>  device registry (default hub-devices.json next to the config)
`;

async function main() {
  const cfg = loadHubConfig();
  const [cmd, ...args] = cfg.args;
  if (!cmd || cmd === 'help') return console.log(HELP);
  if (cmd === 'add-device') {
    const token = new DeviceRegistry(cfg.devicesFile).add(args[0], args[1]);
    console.log(`Device ${args[1]} (${args[0]}) added. Its token, shown only now:\n\ntoken: ${token}\n\nPut it in that machine's monitor config (report.hubs[].token, or an environment variable named by tokenEnv).`);
    return;
  }
  if (cmd === 'revoke-device') {
    const ok = new DeviceRegistry(cfg.devicesFile).revoke(args[0]);
    console.log(ok ? `Device ${args[0]} revoked.` : `No device named ${args[0]}.`);
    if (!ok) process.exitCode = 1;
    return;
  }
  if (cmd === 'list-devices') {
    for (const d of new DeviceRegistry(cfg.devicesFile).list()) console.log(`${d.device}\t${d.developer}\t${new Date(d.createdAt).toISOString()}`);
    return;
  }
  if (cmd === 'hash-password') {
    let pw = '';
    for await (const c of process.stdin) pw += c;
    pw = pw.replace(/\r?\n$/, '');
    if (!pw) throw new Error('no password on stdin');
    console.log(hashPassword(pw));
    return;
  }
  if (cmd === 'serve') return require('./server').serve(cfg);
  console.error(`Unknown command ${cmd}.\n\n${HELP}`);
  process.exitCode = 2;
}

main().catch((e) => {
  console.error(e.message || e);
  process.exit(1);
});
