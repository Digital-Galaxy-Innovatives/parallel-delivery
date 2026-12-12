# Contributing

This repository is built the way the skill tells projects to build: small changes, each on its own branch in its own
worktree, built in parallel by people and coding agents, reviewed by someone who did not write it, and merged only
when its checks pass. These rules apply to people and agents alike. An agent working here should be given this page.

## Branches

| Branch | What it is | Who merges into it |
|---|---|---|
| `main` | Released versions. Every commit on it has a version in `VERSION` and a section in `CHANGELOG.md` | The owner, from `dev`, at a release |
| `dev` | The working branch. Every change merges here first | Any maintainer, after review and green checks |
| `<type>/<initials>-<issue>-<slug>` | One change. `<type>` is `feature`, `fix` or `docs`; for example `feature/sk-14-codex-briefs` | Nobody: it is merged into `dev` by pull request, then deleted |

There are no long-lived branches per area or per person. A change branch is cut from `dev` when the work starts and
is gone once it merges. Branch protection is not available on this repository's plan, so "only the owner merges to
`main`" is a rule everyone keeps, not one GitHub enforces.

## One change, one issue, one branch, one worktree

1. **Open or pick an issue.** One issue is one change small enough to review in one sitting.
2. **Claim it.** Comment on the issue before the first change, naming the branch and any shared files (below) you
   will change:

   > Starting on branch `feature/sk-14-codex-briefs`. Shared files I will change: `README.md`.

3. **Make a worktree for it**, next to your clone, cut from the latest `dev`:

   ```
   git fetch origin
   git worktree add ../parallel-delivery-14 -b feature/sk-14-codex-briefs origin/dev
   ```

   Work, and run your agent, only inside that folder. Several worktrees can be open at once, one per change; your
   main clone stays on whatever you had there.

4. **Run the checks** (below) and open a pull request into `dev` (not `main`), filled in from
   `skill/parallel-delivery/templates/pull-request.md`.
5. **Get it reviewed** by someone, or a fresh agent session, that did not write it.
6. **After it merges**, remove the worktree and the branch:

   ```
   git worktree remove ../parallel-delivery-14
   git branch -d feature/sk-14-codex-briefs
   ```

## Which changes can run at the same time

Two changes can be built in parallel when neither needs the other's result and they change different files. The
repository splits into areas that rarely touch each other:

| Area | Paths |
|---|---|
| The playbook | `skill/parallel-delivery/SKILL.md`, `skill/parallel-delivery/references/`, `skill/parallel-delivery/templates/` |
| The scripts and their tests | `skill/parallel-delivery/scripts/`, `tests/scripts/` |
| The tester skill | `skill/log-defect/` |
| The agent monitor | `monitor/`, `install-monitor.sh`, `install-monitor.ps1` |
| The team hub | `hub/` (the monitor's side of it, its reporter, is in `monitor/src/`) |
| The installers | `install.sh`, `install.ps1` |

**Shared files**: claim these on the issue before changing them, and check nobody else holds them:
`README.md`, `CHANGELOG.md`, `skill/parallel-delivery/SKILL.md`, `skill/parallel-delivery/delivery.example.yml`.
A bash script and its PowerShell twin always change together, in the same branch.

## Versions and the changelog

A change does **not** edit `VERSION`. It adds its lines to the `## Unreleased` section at the top of `CHANGELOG.md`
(create the section if it is not there). When two pull requests both add lines there, the second one keeps both sets
of lines when it resolves the conflict.

At a release the owner opens one pull request from `dev` into `main` that sets `VERSION` (and the same version in
`monitor/package.json` and `hub/package.json`) and turns `## Unreleased` into `## <version> (<date>)`.

## Checks

All three must pass before a pull request is opened and again before it merges. Node 22 or later; the script tests
also need bash and PowerShell 7.

```
cd tests/scripts && npm test
cd monitor && npm test
cd hub && npm test
```

## Working with coding agents

- One agent session per change, started inside that change's worktree. Never point two sessions at the same worktree
  or the same files.
- Give the session a brief: the issue, the branch and worktree, the shared files it may change, the three check
  commands, that the pull request goes into `dev`, and that it does not merge.
- An agent's report is a claim. The reviewer reads the diff and the check output before approving.
- Do not run `install.ps1` or `install.sh` against this repository itself: they would copy the skill into
  `.claude/skills` and `.agents/skills` inside its own source.
