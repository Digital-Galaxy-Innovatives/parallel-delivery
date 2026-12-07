# Team hub for the agent monitor: design

Date: 2026-12-07. Status: draft for approval. Reviewed once by a builder reading it against the monitor code; the
answers to its questions are marked "design call" below.

## Why

A project often has more than one developer, each with one or more computers in different places, each running Claude
Code and Codex sessions. Today the agent monitor shows only the sessions on the machine it runs on. The team wants one
dashboard that shows every developer's sessions for the project, live, wherever they are.

Privacy is the main constraint. A developer works on more than one project, and their agents see everything they do.
Only sessions of the projects the developer chooses to share may leave their machine.

## Goals

- One web dashboard per team (the **hub**) that shows the live session cards of every developer and device on the team,
  grouped project → developer → device → session.
- Each developer's own monitor sends a summary of its sessions to the hub (**reporting**), over a connection it opens
  itself. Nothing on a developer's machine accepts incoming connections.
- Only sessions of projects that are switched on for sharing are sent. Filtering happens on the developer's machine,
  before anything is sent.
- Works across locations: home, office, different networks, behind NAT.

## Non-goals (this version)

- **Sending messages to sessions, stopping them, or any other control.** Deferred. The design keeps a path open (see
  "Later: controls") but builds none of it.
- Per-project viewing rights. One hub serves one team, and everyone who can sign in to it sees everything on it.
- Transcripts, prompt history, command output, file lists or anything else from the detail view leaving the machine.
- Long-term history, reports or analytics on the hub.
- Hosting the hub for the team. The team runs it somewhere of their own.

## Anti-goals (a failure even if it works)

- Any byte about a session from a project that is not shared reaching the network.
- The hub becoming a way into a developer's machine.
- The local monitor breaking, slowing down or losing its read-only guarantees when the hub is down or misbehaving.
- A teammate being able to switch on reporting for someone else's machine.

## Approaches considered

1. **Each machine reports to the hub (chosen).** The monitor opens an outbound HTTPS connection and posts summaries.
   No inbound ports on developer machines; works from any network; a later control channel can ride on a connection
   the machine opened itself. Costs: a hub to run, and a token per device.
2. **The hub reads each machine's monitor over a private network (Tailscale/VPN).** Least code: the hub subscribes to
   each monitor's existing `/api/events`. Rejected: every monitor must accept remote connections and its full detail
   API (timeline, files, final messages) becomes reachable; later controls would mean developer machines accepting
   commands from outside.
3. **A dashboard built from GitHub (PRs, CI, issues).** Nothing new leaves machines. Rejected: it shows only what has
   reached GitHub, not what agents are doing now, which is the point of the monitor.

Chosen by the product owner in conversation: approach 1, view-only, one team per hub, everyone on the team sees all.

## How it works

```
 Dev A laptop             Dev B desktop             Build box
 agent-monitor            agent-monitor             agent-monitor
  └ reporter ─┐            └ reporter ─┐             └ reporter ─┐
              │  HTTPS POST, device token                        │
              └──────────────────────┬───────────────────────────┘
                                     ▼
                         hub (Node, no dependencies)
                 project → developer → device → session cards
                                     ▲
                        team members' browsers (shared sign-in)
```

### 1. Project identity

A project is identified by its git remote, not its folder, so every clone and worktree of the same repository on any
machine is the same project.

- Extend `monitor/src/git.js` to read the `origin` URL from the repository's `config` file (in the common git dir, so
  worktrees resolve to their main repository). Still read from files; git is never run.
- Normalise it to `host/owner/repo`: lower-case host and path, strip scheme, user, port, `.git` suffix and trailing
  slash; `git@github.com:Org/Repo.git` and `https://github.com/org/repo` both become `github.com/org/repo`.
- A session with no git repository, or a repository with no `origin`, has no project identity and is never sent.
- **Subagents follow their top-level session, never their own folder** (design call, for privacy). A subagent is sent
  only when the session that started it is sent, and under that session's project, even if the subagent works in a
  worktree of a different repository. So the hub never gets a subagent whose parent it doesn't have, and a subagent
  can't open a path for an unshared repository. (`Store._gitFor` only borrows the parent's repository when the
  subagent's own folder is gone; the reporter does its own gating by parent.)

### 2. Choosing what to share (on the developer's machine)

Two things must both be true before a session is sent. Default: nothing is shared.

1. **The developer switched the project on**, in their own monitor configuration (not in any repository):

   ```json
   {
     "report": {
       "developer": "Asha",
       "device": "laptop-home",
       "hubs": [
         {
           "url": "https://hub.example.com",
           "token": "<device token>",
           "projects": ["github.com/org/field-app", "github.com/org/field-api"]
         }
       ]
     }
   }
   ```

   The token may instead come from an environment variable named in the entry (`"tokenEnv": "AMD_HUB_TOKEN"`), so the
   config file can be shared without it. `developer` and `device` are names the developer picks; the git e-mail and
   the computer's real host name are not sent.
2. **The project names that hub** in its committed `delivery.yml`:

   ```yaml
   team_hub: https://hub.example.com
   ```

   Read with a single-line match (no YAML parser) from **both** the session's own folder root (`root` in `git.js`, the
   worktree) and the main checkout (`repoRoot`); both must name this hub (design call: the safe default, since
   branches can differ). A copy that is missing, or a line that is missing or names a different hub, means the session
   is not sent to this hub. This stops a project going to the wrong team's hub, and the
   developer's list stops a teammate switching on reporting for someone else's machine by committing a file.

A developer on two teams lists two hubs, each with its own token and projects.

The local dashboard is unchanged and still shows every session on the machine. It marks the cards that are being
shared, so the developer can see at a glance what leaves the machine.

### 3. What is sent

An explicit allow-list, built from the session summary (`toSummary` in `monitor/src/session.js`). A field not on this
list is not sent, so a field added to the summary later stays local until someone adds it here on purpose.

| Sent | Not sent |
|---|---|
| agent, session id (hashed with the device's hub id), name, task (first prompt, already redacted and clipped), status, status reason, blocked | `cwd`, `repoRoot`, any local path |
| project identity, worktree name, branch, detached | PID, process start, entrypoint, permission mode, source file |
| model, kind, headless, subagent marker (type, background, finished), parent key (hashed the same way) | `subagent.parentId` and `agentId` raw (only the hashed keys go), later prompts (`lastPrompt`), `finalMessage`, last assistant text |
| started at, last activity at, current activity text and in-flight count | timeline, changed files, detail view of any kind |
| plan totals and items, last 12 milestones, last test result, open blockers | background command output lines and output file names |
| token counts, background command counts (running / failed / recent failed) | the monitor's own errors and stats |

Everything sent has already been through the monitor's redactor. The reporter runs the redactor once more on the
string fields before sending, in case a field reaches it by a path that skipped redaction.

**Paths inside free text are scrubbed** (design call, for privacy). Free-text fields that are sent (`task`, activity
text such as `$ <command>`, `lastTest.command`, blocker, milestone and plan texts) can hold full local paths, and with
them the OS user name. Before sending, the reporter rewrites every string field:

- the session's folder root and the main checkout → `<repo>`;
- the user's home folder → `~`;
- any other absolute path (`C:\…`, `\\server\…`, `/…` with two or more parts) → `…/<last two parts>`;
- the OS user name, wherever it still appears as a whole word → `<user>`.

Matching ignores case and treats `\` and `/` alike. The allow-list test checks that no absolute path and no user name
appears in anything sent.

**Size.** A full snapshot holds every shared session from the last `historyHours`. To stay well under the hub's limit,
each sent session is capped (plan items 30, milestones 6, blockers 6, each text field 240 characters). If a snapshot
still goes over 4 MB, the reporter leaves out the oldest finished sessions first and marks the snapshot
`truncated: true`; the hub then does not drop sessions it holds that the snapshot leaves out, only the ones it lists
as removed. The reporter's status in the local dashboard says it truncated.

### 4. Reporter (in the monitor)

- New module `monitor/src/report.js`, started from `index.js` only when `report.hubs` is configured. It listens to the
  store's `upsert` and `remove` events, applies the filter and the allow-list, and sends.
- Sending: `POST <hub>/api/ingest` with `Authorization: Bearer <token>` and a JSON body
  `{ developer, device, monitorVersion, sentAt, full: bool, sessions: [...], removed: [...] }`. Changes are batched
  every 2 s; a full snapshot of all shared sessions is sent on start, after any failed send, and every 60 s (which is
  also the heartbeat).
- `https://` only. `http://` is accepted only for a loopback hub (for testing).
- If the hub is down or slow: a send times out after 10 s, retries back off up to 5 minutes, and at most one request is
  in flight per hub. Nothing is queued to disk; the next full snapshot catches the hub up. The local dashboard and the
  store never wait on the reporter.
- The local dashboard's `meta` gains a `report` block: per hub, last success, last error, number of sessions shared.
- The read-only guarantees in `monitor/README.md` still hold (no file writes, no `claude`/`codex` runs, no signals).
  The README gains one new line: when reporting is configured, the monitor sends the listed summary fields of shared
  projects to the configured hubs, and nothing else leaves the machine.

### 5. Hub

- New folder `hub/` in this repository: Node 22+, no dependencies, same style as the monitor.
- **Ingest:** `POST /api/ingest` with a valid device token. **The token decides both the developer and the device**
  (design call): the hub groups by the names in its own token record and ignores the body's `developer` and
  `device`, so one device's token cannot post as another developer. Bodies over 8 MB are refused.
- **Devices:** an admin command creates and revokes device tokens (`node hub/src/index.js add-device <developer>
  <device>` prints a token once; `revoke-device <device>`). Each record has a fixed random id, the developer and device
  names, and a hash of the token, in `hub-devices.json` next to the hub's config. This is the only file the hub writes.
  The hub sends the device its id in every ingest reply; the reporter hashes session keys with that id, so renaming a
  device on the hub doesn't change its session keys.
- **State:** in memory. The latest summary per session, keyed by device + session id. A device's sessions are dropped
  when a full snapshot no longer lists them. A device not heard from for 3 minutes is shown as offline, with its
  sessions greyed and "last seen" times. Sessions of a device silent for longer than `historyHours` (default 24) are
  dropped. A restart loses the state; every device's next full snapshot (within 60 s) restores it.
- **Viewing:** the same browser UI as the monitor (`public/`), adapted: grouping and filters for project, developer and
  device; a device-offline state; no detail panel beyond what was sent. Live updates over Server-Sent Events, as today.
- **Sign-in for viewers:** one shared team password set in the hub's config (stored as a hash). Signing in sets an
  `HttpOnly`, `Secure`, `SameSite=Strict` session cookie. Every viewing route needs it.
- **Transport:** the hub can serve HTTPS itself (certificate and key paths in its config) or sit behind a reverse proxy
  that terminates TLS. It refuses to start on a non-loopback address without either TLS configured or
  `--behind-proxy`.
- Same security headers and strict CSP as the monitor; the UI keeps rendering with `textContent` only.

### 6. Skill and install

- `delivery.example.yml` gains a commented `team_hub:` line.
- `skill/parallel-delivery/references/monitoring.md` gains a short "Team hub" section: what is shared, how a
  developer switches a project on, how to run the hub.
- `install-monitor` scripts are unchanged; reporting is switched on by editing the monitor's config.
- Version 0.8.0; `CHANGELOG.md` entry. The working tree already holds an uncommitted 0.7.0 (background commands in
  the monitor). That lands first, and the hub builds on it; its background `items` and `lastLine` fields stay local.

## Later: controls

Not built now. When messaging or stopping sessions is added, the device will open a long-lived `GET` stream to the hub
(still outbound) for commands, so developer machines still accept nothing incoming. Who may control whose sessions is
an open question for then.

## Testing

- **Leak test:** fixture sessions in three repositories, one shared, one switched on locally but whose `delivery.yml`
  names another hub, one not switched on; a fake hub records every request body. Assert that no body contains any
  string from the two unshared projects (names, paths, branches, tasks), including after removals, restarts and
  subagents. Also: a subagent of a shared session working in an unshared repository (sent under the parent's project,
  with no unshared names); a subagent of an unshared session working in a shared repository (not sent); a worktree
  whose `delivery.yml` differs from the main checkout's (not sent); and the OS user name inside commands and errors
  (scrubbed).
- Size: a device with enough sessions to pass 4 MB sends a truncated snapshot, and the hub keeps what it left out.
- **Allow-list test:** a session summary with every field filled; assert the sent object has exactly the allowed keys,
  and no local path appears anywhere in it.
- Remote URL normalisation cases (ssh, https, with user, with port, `.git`, case).
- Reporter: hub down, slow, returning 401/500; the store's tick timing is unaffected and no file is written.
- The monitor's existing read-only test still passes with reporting on.
- Hub: ingest without or with a revoked token is refused; viewer routes need the cookie; offline and drop timings;
  oversize bodies refused; a device cannot overwrite another device's sessions.

## Left to the builder

- Exact hub UI layout for the project/developer/device grouping and filters, within the existing visual style.
- The hashing used for session keys and tokens (Node's `crypto`).
- Hub config file format and flags, following `monitor/src/config.js`.
- Whether the hub reuses the monitor's `public/` files directly or keeps a copy.
