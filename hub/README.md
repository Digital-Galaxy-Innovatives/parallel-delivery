# Team hub

One view-only dashboard for a team: every developer's and device's shared Claude Code and Codex sessions, grouped
project → developer → device, live. Each developer's [agent monitor](../monitor/README.md) sends a short summary of
the sessions of the projects they share; the hub never connects to anyone's machine.

Node 22 or later, no dependencies. One team per hub; everyone who can sign in sees everything on it.

## Run it

```powershell
cd hub
"<team password>" | node src/index.js hash-password      # prints scrypt$…; put it in hub.config.json
node src/index.js serve --config hub.config.json
```

`hub.config.json`:

```json
{
  "host": "0.0.0.0",
  "port": 4318,
  "passwordHash": "scrypt$…",
  "tls": { "cert": "/etc/hub/cert.pem", "key": "/etc/hub/key.pem" }
}
```

- **TLS is required off this machine.** Device tokens and the team password cross the network. The hub refuses a
  non-loopback `host` unless `tls` is set, or `--behind-proxy` (`"behindProxy": true`) says a reverse proxy such as
  Caddy or nginx terminates TLS in front of it.
- Other settings: `historyHours` (default 24: a device silent this long is dropped), `devicesFile` (default
  `hub-devices.json` next to the config).

## Devices

```powershell
node src/index.js add-device Asha laptop-home --config hub.config.json   # prints the token once
node src/index.js list-devices --config hub.config.json
node src/index.js revoke-device laptop-home --config hub.config.json
```

Give each computer its own token. The hub shows the developer and device names from here, whatever a device sends, so
one device cannot post as another developer. Changes apply to a running hub within 5 seconds. On the developer's
machine, the token goes in the monitor's config (`report.hubs[].token`, or `tokenEnv` naming an environment variable),
and the project's `delivery.yml` names the hub (`team_hub: https://hub.example.com`). See "Reporting to a team hub" in
the monitor's README for what is and is not sent.

## What it keeps

- `hub-devices.json`: device ids, names and a SHA-256 hash of each token. The only file the hub writes.
- In memory only: the latest summary of each shared session. A restart empties it, and every device's next full
  snapshot (within a minute) fills it again. Viewers are signed out by a restart.
- A device not heard from for 3 minutes shows as offline, its cards greyed with when it was last seen.

## View-only

Nothing on the hub can send input to, or stop, a session. That is deliberately not built yet.

## Tests

`npm test` in `hub/`: the device registry, state, server (tokens, sign-in, cookie flags, body limit, TLS refusal) and
an end-to-end run of a real monitor store and reporter against a real hub, including a hub restart.
