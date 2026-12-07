# Watching the sessions: the agent monitor

The agent monitor is a read-only local dashboard of every Claude Code and Codex session on this machine: status,
project, worktree and branch, plan progress, the last test result, blockers, tokens and last activity. It is installed
once per machine, not per project: `install-monitor.ps1` or `install-monitor.sh` from the parallel-delivery repository
puts it in `~/.agent-monitor` (Node 22 or later, no other dependency).

## For the person

```
node ~/.agent-monitor/src/index.js        # then open http://127.0.0.1:4317
```

Leave it open while stories run. A card that says **waiting** needs an answer or an approval; **stalled** has been
silent with a turn open; **failed** or **interrupted** needs a look before anything is merged from that branch.
Subagents a session started (builders, reviewers, workflow agents) have their own cards, right after that session's.

## For the coordinating agent

Before a status report, and while sessions you started are working, take a snapshot instead of guessing:

```
node ~/.agent-monitor/src/index.js --once     # JSON: { sessions: [...], meta }
```

Read only these fields of each session: `agent`, `status`, `statusReason`, `blocked`, `project`, `worktree`, `branch`,
`lastActivityAt`, `lastTest`, `blockers`, `background` (`running` and `failed` counts of its background commands, and
`items`: `description`, `status`, `exitCode`, `lastLine`), and for a subagent `parentKey` and `subagent` (its parent
session's `key`; `null` for a session). Then:

- **waiting**: tell the user which session waits and on what (`statusReason`); do not answer for them.
- **stalled**, **failed**, **interrupted**: say so in the report; do not merge that branch until its session or a
  person has looked at it.
- **completed**: check its pull request and the checks yourself; a finished session is a claim, not proof.
- A background command with `status` **failed**: name it and its exit code in the report. One still **running** in an
  idle session is usually a server or a watch: not a reason to wait for that session.

If `~/.agent-monitor` is not there, say the monitor is not installed and carry on from the board and `scripts/status`.

## Keep it private

Session transcripts hold whatever the agents saw, which can include secrets and real data. The monitor redacts common
secret patterns, but treat its page and its snapshot as sensitive:

- it listens on `127.0.0.1` only; never start it with `--allow-remote` or a public `--host`;
- never paste a snapshot, a task text or a screenshot of it into an issue, a pull request, a commit or a chat;
- in reports, quote statuses and counts, not what a session was told or said.

The monitor only reads: it never writes a file, never runs or stops an agent, and never sends input to a session.
Its own README (`~/.agent-monitor/README.md`) lists its options and limits.

## Team hub

A team with more than one developer or computer can see every session together on a team hub. Each developer's
monitor sends a short summary of the sessions of the projects they share; nothing else leaves their machine.

- The project opts in: `team_hub:` in `delivery.yml` names the hub.
- Each developer opts in, per project, in their own monitor config (`report.hubs[].projects`), with a device token
  from whoever runs the hub. A commit cannot switch on reporting for someone else's machine.
- Never sent: transcripts, prompts after the first, local paths, background command output, file lists. A blocker's
  text can be the first line of a failed tool's error.
- Setting up and running the hub: `hub/README.md` in the parallel-delivery repository.
