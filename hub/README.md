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
- Other settings: `historyHours` (default 24: a device silent this long is dropped; a fleet project should set
  `historyHours` to `168`), `devicesFile` (default `hub-devices.json` next to the config), `stateFile` (default
  `hub-state.json` next to the config).

## Devices and progress tokens

```powershell
node src/index.js add-device Asha laptop-home --config hub.config.json           # prints the token once
node src/index.js add-progress github.com/example/shop --config hub.config.json  # prints the token once
node src/index.js list-devices --config hub.config.json
node src/index.js revoke-device laptop-home --config hub.config.json
node src/index.js revoke-device github.com/example/shop --config hub.config.json
```

Give each computer its own device token. The hub shows the developer and device names from here, whatever a device
sends, so one device cannot post as another developer. Changes apply to a running hub within 5 seconds. On the
developer's machine, the token goes in the monitor's config (`report.hubs[].token`, or `tokenEnv` naming an environment
variable), and the project's `delivery.yml` names the hub (`team_hub: https://hub.example.com`). See "Reporting to a
team hub" in the monitor's README for what is and is not sent.

A progress token (`add-progress <project>`) belongs to one project, written as sessions show it (`host/owner/name`,
for example `github.com/example/shop`). The project name is stored in lower case, and `add-progress` and `revoke-device`
match progress tokens without regard to case (device names still match exactly). Duplicate checks between a device name
and a progress project name also ignore case, so one `revoke-device` can never remove both kinds. It can only post story counts to `POST /api/progress` and cannot access
`/api/ingest` or `/api/device`; an ordinary device token cannot post to `/api/progress`. The body must hold exactly
`ready`, `inProgress`, `inReview`, `overlapping`, `needsDecision`, `needsAttention`, `done` (whole numbers `0` to
`1000000`), `workingBranchGreen` (`true`, `false` or `null`), `lastMergeAt` and `lastDeployAt` (milliseconds since
1970, or `null`). Bodies over 4096 bytes get `413`; extra, missing or mistyped fields get `400`.

## Run it on a server

Example files live in `hub/deploy/`:

- `agent-hub.service`: systemd unit running `/usr/bin/node src/index.js serve --config /etc/agent-hub/hub.config.json --behind-proxy`
  as its own `agent-hub` user, restarting on failure, and restricting writes to `/var/lib/agent-hub`.
- `Caddyfile.example`: terminates TLS for `hub.example.com` and forwards `/api/events` with `flush_interval -1` so
  live updates are not buffered.

Follow these steps in order (requires Node 22 at `/usr/bin/node`):

1. Create the system user with no login shell:

   ```sh
   sudo useradd --system --no-create-home --shell /usr/sbin/nologin agent-hub
   ```

2. Put the repository code in `/opt/parallel-delivery`, readable by `agent-hub`:

   ```sh
   sudo git clone <repository-url> /opt/parallel-delivery
   ```

3. Create `/etc/agent-hub/hub.config.json`, readable by `agent-hub`. Generate `passwordHash` first:

   ```bash
   sudo install -d -o root -g agent-hub -m 0750 /etc/agent-hub
   read -rs PW; printf '%s\n' "$PW" | node /opt/parallel-delivery/hub/src/index.js hash-password; unset PW
   ```

   Save this JSON in `/etc/agent-hub/hub.config.json` (keep `host` on `127.0.0.1`, put `devicesFile` and `stateFile`
   in `/var/lib/agent-hub`, and set `historyHours` to `168` so machines off over a weekend stay visible as offline):

   ```json
   {
     "host": "127.0.0.1",
     "port": 4318,
     "passwordHash": "scrypt$...",
     "behindProxy": true,
     "historyHours": 168,
     "devicesFile": "/var/lib/agent-hub/hub-devices.json",
     "stateFile": "/var/lib/agent-hub/hub-state.json"
   }
   ```

   Make it readable only by root and `agent-hub`:

   ```sh
   sudo chown root:agent-hub /etc/agent-hub/hub.config.json
   sudo chmod 0640 /etc/agent-hub/hub.config.json
   ```

4. Create `/var/lib/agent-hub` owned by `agent-hub`. This folder must exist before the first `add-device` (or
   `add-progress`):

   ```sh
   sudo install -d -o agent-hub -g agent-hub -m 0700 /var/lib/agent-hub
   ```

5. Install and start the systemd unit:

   ```sh
   sudo cp /opt/parallel-delivery/hub/deploy/agent-hub.service /etc/systemd/system/agent-hub.service
   sudo systemctl daemon-reload
   sudo systemctl enable --now agent-hub
   ```

   Put Caddy (or another reverse proxy) in front using `hub/deploy/Caddyfile.example`.

6. Run device and progress commands as `agent-hub`:

   ```sh
   cd /opt/parallel-delivery/hub
   sudo -u agent-hub node src/index.js add-device <developer> <device> --config /etc/agent-hub/hub.config.json
   sudo -u agent-hub node src/index.js add-progress <project> --config /etc/agent-hub/hub.config.json
   sudo -u agent-hub node src/index.js list-devices --config /etc/agent-hub/hub.config.json
   sudo -u agent-hub node src/index.js revoke-device <device|project> --config /etc/agent-hub/hub.config.json
   ```

If someone does run `add-device`, `add-progress`, or `revoke-device` as root on Unix, the hub copies the owner and
group of the existing `hub-devices.json` (or of its folder when there is no file yet) onto the temporary file before
renaming it, so the service can still read it. If changing the owner fails, the command fails clearly, leaves the old
file unchanged, and removes the temporary file.

## What it keeps

- `hub-devices.json`: device and progress ids, names and a SHA-256 hash of each token. A registry file with bad JSON or
  the wrong shape fails at start with a clear message; during a running reload it is ignored with one log line, and the
  previous registry and state are kept.
- `hub-state.json` (version 1): each device's id, developer, device name, last-seen time and latest sessions, plus the
  latest progress post per project. No token and no hash are written here. It is written atomically (mode `0600`) at
  most once every 5 seconds after changes (using a monotonic clock) and once more on a clean stop. Failed writes are
  retried every 5 seconds while unsaved; only one warning is logged until a save works again. Leftover `.tmp` files are
  removed when a write fails.
- On restart, restored devices stay **offline until they report again**, however recent their last-seen time. Devices
  no longer in `hub-devices.json` or silent longer than `historyHours`, and progress for a project with no token in
  `hub-devices.json`, are not restored and are removed from `hub-state.json` right away. Progress for a revoked project
  is also dropped when the registry is re-read (including for open viewers via a `progress-remove` event). A missing
  state file starts empty; a corrupt or wrong-version file is kept as `hub-state.json.bad`, logged on stderr, and the
  hub starts empty.
- Viewers are signed out by a restart.
- A device not heard from for 3 minutes shows as offline, its cards greyed with when it was last seen.

## View-only

Nothing on the hub can send input to, or stop, a session. That is deliberately not built yet.

## Tests

`npm test` in `hub/`: the device registry, state persistence, progress route, server (tokens, sign-in, cookie flags,
body limit, TLS refusal) and an end-to-end run of a real monitor store and reporter against a real hub, including a hub
restart.
