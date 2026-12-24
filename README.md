# parallel-delivery

A skill for coding agents (Claude Code and Codex) that runs a project as small stories, built in parallel on their
own branches, each reviewed by someone who did not write it, merged only when its checks pass, deployed to the test
server after each merge, and reported in plain language.

It is instructions, templates and small scripts, with optional server and fleet tools. No service, no account, nothing to
pay for. MIT licensed.

## Requirements

- A GitHub repository, and the GitHub CLI (`gh`) signed in: stories are issues and changes are pull requests.
- bash (Linux, macOS, or Git Bash on Windows) or PowerShell 7 (`pwsh`) for the scripts. Windows PowerShell 5.1 runs the
  installers, not the skill's scripts.
- Node 22 or later for the fleet scripts (when `fleet: on`), the agent monitor, and the team hub (optional).

## First run

1. Install the skill in the project (below).
2. Fill in `delivery.yml` at the project root: branches, `check_command`, who merges, the test server.
3. Commit what the installer added.
4. Ask your agent "run pre-flight": it checks the project and each agent tool before any story starts.
5. Ask "plan these features as stories", then "start the ready stories in parallel".

## What is in it

| Path | What |
|---|---|
| `skill/parallel-delivery/SKILL.md` | The playbook: the rules that always apply and the eight stages |
| `skill/parallel-delivery/references/` | Planning, parallel sessions, choosing the agent and model for each job, pre-flight, review, merge and deploy, monitoring, reporting, guardrails, work servers and the fleet |
| `skill/parallel-delivery/templates/` | Story, pull request, review checklist, status report, tester message, teammate tasks, defect form |
| `skill/parallel-delivery/templates/workflows/` | Five workflow templates for fleet passes, server checks, builds, reviews, and push checks |
| `skill/parallel-delivery/delivery.example.yml` | The project's settings: branches, checks, who merges, data rules, test server, optional fleet settings |
| `skill/parallel-delivery/scripts/` | `preflight`, `status`, `wait-and-merge`, `release-check` and `usage` (bash and PowerShell); optional fleet scripts `fleet-pass.cjs`, `fleet-job.cjs`, `fleet-workflows.cjs`, `fleet-server.cjs`, `fleet-slot.cjs` and `work-on.cjs` |
| `skill/log-defect/` | A second skill, for testers: their Claude Code or Codex logs a problem as a GitHub issue in the project's defect form. `install-tester` installs it on a tester's own computer, no clone needed |
| `install.sh`, `install.ps1` | Install or update the skill in a project |
| `monitor/` | The agent monitor: a read-only local dashboard of every Claude Code and Codex session on the machine |
| `hub/` | The team hub: one view-only dashboard of every developer's and device's shared sessions, fed by their monitors |
| `install-monitor.sh`, `install-monitor.ps1` | Install or update the monitor once per machine, in `~/.agent-monitor` |

## Install in a project

From a clone of this repository:

```powershell
.\install.ps1 -Target C:\path\to\project
```

```bash
./install.sh /path/to/project
```

The installer:

1. copies the skills `parallel-delivery` and `log-defect` to `.agents/skills/` (Codex and tools that read the shared
   skills folder) and `.claude/skills/` (Claude Code);
2. adds a short "Parallel delivery" section to `AGENTS.md`, between markers, so every agent that reads `AGENTS.md`
   finds the skill;
3. creates `delivery.yml` from the example if the project has none;
4. adds `*.sh text eol=lf` to `.gitattributes`, so the bash scripts work after a Windows checkout;
5. when `delivery.yml` has `fleet: on`, checks Node 22+ and that the repository is private (or internal), then installs
   the fleet workflows into `.github/workflows/`. Otherwise it warns if old fleet workflows remain; see
   `skill/parallel-delivery/references/fleet.md`.

Then fill in `delivery.yml` and commit the five paths (six, including `.github/workflows`, when `fleet: on`). Run the
installer again to update: it replaces the two skill folders and the `AGENTS.md` section, and never touches
`delivery.yml` or the rest of `AGENTS.md`. Do not edit the installed skill folders in a project; change this repository
and reinstall.

## Testers: log defects through their own agent

A tester needs no clone, no server access and no code: the GitHub CLI signed in, and the `log-defect` skill installed
once from the project's copy. The commands, and how a project sets up its defect form, are in
`skill/parallel-delivery/references/reporting.md`, "Defects from testers".

## Install the agent monitor (once per machine)

```powershell
.\install-monitor.ps1
node $HOME\.agent-monitor\src\index.js     # then open http://127.0.0.1:4317
```

```bash
./install-monitor.sh
node ~/.agent-monitor/src/index.js           # then open http://127.0.0.1:4317
```

![The monitor's Floor view: a room per project, a robot per session](docs/images/monitor-floor.png)

It watches every Claude Code and Codex session on the machine, for every project: status (working, needs you,
stuck, failed, done), branch, plan progress, last test result and blockers. It only reads, listens on
127.0.0.1 only, and needs Node 22 or later and nothing else. It is developed on Windows; macOS and Linux are covered by
the tests but less used. The skill's coordinator uses its `--once` snapshot to
see which sessions need attention (`skill/parallel-delivery/references/monitoring.md`). Its own README is
`monitor/README.md`; its tests run with `npm test` in `monitor/`.

## Run a team hub (optional)

When a project has more than one developer or computer, one team hub shows all their sessions together, grouped
project → developer → device. Each developer's monitor sends a summary of only the projects they share, and only
when the project's `delivery.yml` names the hub too: no transcripts, local paths, later prompts or command output.
The hub is view-only, needs TLS off its own machine, and gives each computer its own token. How to run it:
`hub/README.md`; what a monitor sends: "Reporting to a team hub" in `monitor/README.md`.

## Use

Ask the agent in plain words: "plan these features as stories", "start the ready stories in parallel", "review and
merge PR 12", "redeploy the test server", "how much is done, what is left?", "write a message for the testers". The
skill's description makes Claude Code load it for these; Codex is pointed to it by `AGENTS.md`. Other assistants can
be given `SKILL.md` and the page it names as instructions.

## Tests

Three suites, each `npm test` (Node 22 or later); CI runs them on Linux, macOS and Windows:

- `tests/scripts/`: both versions of `preflight` and `wait-and-merge`, against a throwaway git project with a fake
  `gh` and fake agent tools (needs bash and PowerShell 7; takes about fifteen minutes on Windows, less elsewhere);
- `monitor/`: the agent monitor;
- `hub/`: the team hub.

They are not installed into projects.

## Contributing

Changes are built on their own branch and worktree, cut from `dev`, and merged into `dev` by pull request; `main`
holds releases only. `CONTRIBUTING.md` has the branches, the worktree commands and which changes can run in parallel.

## Versions

`VERSION` holds the version of the whole repository, skill, monitor and hub together; `CHANGELOG.md` says what
changed. Each installed copy carries its version in `VERSION`.

## License

MIT: see `LICENSE`. Security problems: see `SECURITY.md`.
