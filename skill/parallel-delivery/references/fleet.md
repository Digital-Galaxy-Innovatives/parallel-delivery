# Work servers and the fleet

This guide covers running `parallel-delivery` on Linux work servers so stories are built, reviewed, checked, and merged
without a laptop staying open. Read it in order the first time.

## 1. What it is

A **work server** is an always-on Linux machine you control. People SSH in under their own user. A separate ordinary
user, `fleet`, runs GitHub Actions self-hosted **runners** for unattended build, review, preflight, and supervisor jobs.
Check runners use their own user, `fleet-check`, never `fleet`, because `fleet` holds the agent sign-ins and whoever
can push runs code on the check runner.

One **supervision pass** (`fleet-pass.cjs`) reads the board on GitHub, applies fixed rules, asks `coordinator_agent`
only for judgement, starts workflow runs, and keeps one comment up to date on one open issue titled
**`Delivery status`**.

| Workflow | How it starts | Runner labels | Runs |
|---|---|---|---|
| `fleet-supervise.yml` | Timer (`fleet_supervise_every_minutes`) or by hand | `supervisor` | `fleet-pass.cjs` |
| `fleet-preflight.yml` | By hand | `fleet`, `server-<name>`, `agent-<tool>` | `fleet-job.cjs preflight` (server card) |
| `fleet-build.yml` | Dispatched by `fleet-pass.cjs` | `fleet`, `server-<name>`, `agent-<tool>` | `fleet-job.cjs build` |
| `fleet-review.yml` | Dispatched by `fleet-pass.cjs` | `fleet`, `server-<name>`, `agent-<tool>` | `fleet-job.cjs review` (read-only) |
| `fleet-check.yml` | Every push (`branches: ['**']`) or by hand | `fleet`, `fleet-check` | `fleet-job.cjs check` |

All runners use `--no-default-labels` so they never pick up ordinary GitHub jobs.

What it does not do: it never merges into `release_branch`, never deploys to production, never reviews or merges fork
pull requests, and never takes a story claimed by a person or labelled `human-only` or `needs-decision`.
`fleet-server.cjs` only prints commands; it changes nothing itself.

## 2. Two ways to work, mixed freely

| Mode (`work_modes`) | Where files live | Who uses it |
|---|---|---|
| `server-user` | A person's own clone on a work server | Developers over SSH |
| `local` | A person's own computer | Developers working locally |

Both meet on GitHub with the same rules: one story, one branch, one worktree, claimed by assignment, pushed after every
commit. The shared clone mode (`server-common`) is **not built yet**; `work-on.cjs` refuses a `work_modes` setting
that allows only `server-common`.

Claim and open a story with `work-on.cjs`:

```bash
node .agents/skills/parallel-delivery/scripts/work-on.cjs 42
```

It assigns issue `#42` to your `gh` account, creates or reopens `<repo>-42` beside your clone (from
`origin/<working_branch>`, or the pushed story branch), writes `fleet-env` in the worktree's git directory, runs
`setup_command` once, and prints the worktree path on the last line of stdout. Push after every commit with `git push`.

Open or return to a `tmux` session named `<repo>-42` with the slot variables exported (`tmux` 3.2+):

```bash
node .agents/skills/parallel-delivery/scripts/work-on.cjs 42 --attach
```

Other options: `--branch <name>` (pick among pushed branches) and `--initials <xx>` (override branch initials). Exit
code `3` means the worktree is ready but `tmux` is missing or older than 3.2.

A story assigned without the `fleet` label is a person's: the pass never builds or reassigns it, though it still
reviews the pull request, watches overlaps on pushed branches, and merges when `merge_working_branch_by` is
`coordinator`. `work-on.cjs` refuses any issue labelled `fleet` or assigned to another account.

## 3. Before you start

- **The repository must be PRIVATE** (or `INTERNAL`). Self-hosted runners execute workflow and pull-request code on
  your server; on a public repository, strangers can run their code there. `fleet-workflows.cjs` refuses public or
  unknown visibility unless you pass `--public-repository-is-safe`.
- **Push access means trust with the `fleet` account** — see
  [Who may push: what push access gives away](#who-may-push-what-push-access-gives-away) below.
- **Linux** for every work server (with `bash`, `systemd` for runner services and linger).
- **Accounts**: a dedicated GitHub account for `fleet` (access to this repository only), one per person, and agent
  accounts licensed for unattended use.

### Who may push: what push access gives away

What a person with push access **can** do:

- Push a workflow file of their own (on any branch) that asks for the labels `fleet`, `agent-<tool>` or `supervisor`.
  It needs no merge, no review and no approval. The push alone starts it. It runs as the user `fleet`.
- As `fleet`, read and copy the agent sign-ins and the `gh` sign-in of that user, spend their allowance, push and
  comment as the fleet's GitHub account (its review records count for a merge), and leave something behind on the
  server, such as an SSH key in that user's home. Copied sign-ins keep working after the person's push access is
  removed, until those sign-ins are ended.
- Without any workflow file too: build jobs (also the `update` job that merges the working branch into a pull request
  with a conflict) run `setup_command` and `check_command` as `fleet` with the files of the story branch, and the agent
  itself runs commands from the branch while it works (its tests, its scripts). Whatever those start from the branch,
  such as a package's install script or a test file, runs as `fleet`. A GitHub rule that protects only
  `.github/workflows` makes this harder. It does not close it.
- Protecting the working branch against direct pushes does not change any of this. Any branch is enough.

What a person with push access **cannot** do through this alone:

- Read the sign-ins on GitHub's pages. They are files on the server, not GitHub secrets. (`FLEET_HUB_TOKEN` is a
  GitHub secret of the supervise workflow; a workflow of their own can ask for it as well.)
- Become administrator of the server, as long as `fleet` has no `sudo` and is in no container group.
- Read other people's homes. They are mode `700`. Their own sign-ins are safe there from `fleet`, but not from an
  administrator.
- Reach other repositories with the fleet's GitHub account, if that account has access to this one only.

What the project can do about it today:

1. Give push access only to people you would trust with the `fleet` account itself. That is the real protection.
   The separate `fleet-check` user only keeps the checks of `fleet-check.yml` away from the sign-ins; build jobs still
   run `check_command` as `fleet`.
2. A lower-trust way exists on GitHub. A person with the
   [Read role in an organisation's repository](https://docs.github.com/en/organizations/managing-user-access-to-your-organizations-repositories/managing-repository-roles/repository-roles-for-an-organization)
   can open issues, comment, and send pull requests from their own fork, if forking private repositories is allowed
   for the organisation and for the repository. Read cannot push and cannot set labels (that needs Triage or higher).
   A private repository owned by a personal account has no such role. Every collaborator can push, so this way needs
   an organisation.
   **Whose comments count:** a comment counts only when its author can push to the repository, or is the account the script runs as.
   This holds for a review record (`Review: pass at <commit>`), for the pass and for `wait-and-merge`, and for a
   `Shared files I will change:` line, a job result, a server card and the `Delivery status` issue. With the Read or
   Triage role a person can write all of these, and none of them counts. So nobody without push access can pass a
   review, of their own fork's pull request or of any other. The scripts ask GitHub for each author's permission, once
   per author: Admin, Maintain and Write can push. Being a member of the organisation or an invited collaborator is not
   enough. A comment by an app, such as a review bot, does not count, unless the script itself runs as that app.
   GitHub answers this question only to an account that can push itself, so the fleet's account needs the Write role
   (it needs that for its work anyway). When GitHub does not answer, nothing is taken on trust: `wait-and-merge` does
   not merge and names the account it could not ask about; the pass and the pre-flight job stop with that message
   before they write anything, and the next pass tries again. Only an account that GitHub says does not exist any more
   does not stop them: its comments do not count.
   What stays open: somebody with push access can pass their own pull request. A required approving review in GitHub's
   protection of the working branch closes that, since GitHub does not let authors approve their own; but then the
   fleet cannot merge by itself either, and a person approves every pull request.
3. What the fleet does with a fork's pull request: nothing on its own. The pass lists it under the owner's section.
   It neither reviews, updates nor merges it. `fleet-review` refuses it. `fleet-check` does not run for it here,
   because a push to a fork is not a push to this repository. A person with push access reads it, and merges it or
   brings it onto a branch of this repository. From that moment its code runs on the runners like any other code.
   Read it before that, setup and build scripts included.
4. Keep "Run workflows from fork pull requests" OFF for this repository (*Settings -> Actions -> General*, the part
   about pull requests from forks of private repositories; see
   [managing GitHub Actions settings for a repository](https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/enabling-features-for-your-repository/managing-github-actions-settings-for-a-repository)).
   With it on, a fork's pull request can bring a workflow file of its own that asks for the fleet's labels. Even a
   person with read access could then run code as `fleet`. GitHub's own
   [security hardening guidance for GitHub Actions](https://docs.github.com/en/actions/security-for-github-actions/security-guides/security-hardening-for-github-actions)
   warns that anyone who can fork a private repository and open a pull request can compromise a self-hosted runner.
   If you must have it on, also turn on "Require approval for fork pull request workflows". Never turn on the two
   settings that send write tokens or secrets. Read the workflow files before approving.
5. An issue's text goes to an agent. Read an issue written by someone else before you give it the label for ready
   stories.
6. Optional, extra: on GitHub Team or Enterprise, a
   [push ruleset](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/about-rulesets)
   can block pushes that change `.github/workflows/**`, with exceptions for named people. It does not close the
   `setup_command`, `check_command` or agent way.
7. When a trusted person leaves, or you are unsure: remove their access, end the fleet's agent and `gh` sign-ins and
   sign in again, and look at `~/.ssh/authorized_keys`, running processes and crontab of `fleet`.

## 4. Set up a server, step by step

**Administrator** has `sudo` on the server; **You** set up the `fleet` account over SSH.

The scripts below come from a clone of the project that has the skill installed, on the server or on another Linux
computer. The `user` and `runner` commands only print text, so they can be printed anywhere and pasted on the server.

1. **Administrator** — install `git`, **Node 22+**, and `tmux` 3.2+. Every fleet workflow runs `fleet-pass.cjs` or
   `fleet-job.cjs` under the runner service, which does not load `~/.bashrc` or `nvm`, so Node 22+ must be reachable on
   the service's `PATH` (see step 8). A distribution's `gh` package can be 2.46; `work-on.cjs` works with it, but
   `fleet-pass.cjs` needs **2.48+**. Install `gh` from GitHub's package source:
   <https://github.com/cli/cli/blob/trunk/docs/install_linux.md>
2. **You or Administrator** — check installed tools and suggested runner count (`--json` for JSON output):

```bash
node .agents/skills/parallel-delivery/scripts/fleet-server.cjs check
```

3. **Administrator** — print and run commands to create `fleet` and `fleet-check` (no sudo/docker/podman, mode `700`
   home, SSH key, and `loginctl enable-linger`). Replace `<path-to-public-key-file>`, review, and run. Repeat per
   developer:

```bash
node .agents/skills/parallel-delivery/scripts/fleet-server.cjs user fleet
```

```bash
node .agents/skills/parallel-delivery/scripts/fleet-server.cjs user fleet-check
```

   No `gh`, `codex`, or `claude` sign-in goes on `fleet-check`; steps 5 and 6 are for `fleet` only.
4. **Administrator** — install the agent CLIs (`claude`, `codex`, optionally `agy`). Other tools are left off the server
   card (see section 13).
5. **You (as `fleet`)** — SSH in as `fleet` using the key given in step 3 (`ssh fleet@<server>`), then sign in without
   a screen (each prints a code to enter in a browser elsewhere):

```bash
gh auth login --web
```

```bash
codex login --device-auth
```

```bash
claude auth login
```

   Antigravity (`agy`) on Linux is untried; verify it before adding it to `agents:`. The `fleet` user needs its own
   sign-ins: whether a runner's user can use a person's was not tested, and is taken as no.
6. **You (as `fleet`)** — set git identity (`fleet-job.cjs` requires both):

```bash
git config --global user.name "Fleet Bot"
```

```bash
git config --global user.email "fleet@example.com"
```

7. **Administrator** — register runners using one lower-case `<server>` name. Fill in `<RUNNER_REGISTRATION_TOKEN>`,
   `<RUNNER_ARCHIVE_URL>`, and `<RUNNER_ARCHIVE_SHA256>` from *Settings -> Actions -> Runners -> New self-hosted
   runner*. Every command passes `--no-default-labels`.

   Build runner (runs as `fleet`; repeat with `--number 2`, ... up to your capacity):

```bash
node .agents/skills/parallel-delivery/scripts/fleet-server.cjs runner --repo <owner>/<repo> --server <server> --kind build --number 1 --tools claude,codex
```

   Check runner (sets up the runner under `fleet-check`, never `fleet`):

```bash
node .agents/skills/parallel-delivery/scripts/fleet-server.cjs runner --repo <owner>/<repo> --server <server> --kind check --number 1
```

   Supervisor runner (runs as `fleet`; **only one** per repository):

```bash
node .agents/skills/parallel-delivery/scripts/fleet-server.cjs runner --repo <owner>/<repo> --server <server> --kind supervisor --number 1
```

8. **Administrator** — make sure `node` (22+) is on each runner service's `PATH`. Services started by `svc.sh` do not
   load `~/.bashrc` or `nvm`. Put `node` in `/usr/bin` or `/usr/local/bin`, or add its directory to `.path` in the
   runner folder and restart the service.

## 5. Turn it on

1. Edit `delivery.yml` at the project root:

```yaml
fleet: on
work_modes: server-user, local
coordinator_agent: claude:<model>
agents: claude:<model>, codex:<model>
fleet_usage_limit: 70
fleet_supervise_every_minutes: 15
fleet_job_timeout_minutes: 120
fleet_max_attempts: 2
fleet_max_review_rounds: 2
fleet_card_days: 14
overlap_ignore: CHANGELOG.md
```

2. Run the installer from your clone of `parallel-delivery` (it checks Node 22+ and visibility, then runs
   `fleet-workflows.cjs`):

```bash
./install.sh /path/to/project
```

```powershell
.\install.ps1 -Target C:\path\to\project
```

3. Commit `.agents/skills`, `.claude/skills`, `.github/workflows`, `AGENTS.md`, `delivery.yml`, and `.gitattributes` on
   `working_branch` (or a branch not yet merged into the default branch).
4. **Before putting the workflows on the default branch**, run `fleet-pass.cjs --dry-run` to preview actions without
   changing GitHub. `fleet-supervise.yml` acts on its own from the moment it is on the default branch, at the timer:

```bash
node .agents/skills/parallel-delivery/scripts/fleet-pass.cjs --dry-run
```

5. **Put the workflow files on the default branch.** When `working_branch` and the default branch differ, the workflow
   files are needed on **both**: GitHub reads the timer and manual dispatches from the default branch, and
   `fleet-check.yml` runs on a push only when the pushed commit holds the file.
6. Run **`fleet-preflight.yml`** by hand (*Actions -> fleet-preflight -> Run workflow*). It spends a little allowance
   and posts a **server card** comment on `Delivery status` (creating the issue if missing). Inputs:

| Input | Required | Meaning |
|---|---|---|
| `server` | yes | Lower-case `<server>` matching the `server-<name>` label |
| `agent` | yes | One agent tool this server has a build runner for; without it the run could land on the check runner, which has no sign-ins |
| `jobs` | yes | Whole number `1`–`50`: concurrent build/review jobs allowed |
| `accounts` | no | Comma-separated `tool=account` pairs (letter or short lower-case word; same value = shared allowance). Defaults to `<server>-<tool>` |

   Read the posted card and verify every expected tool and model passed.
7. Run **`fleet-supervise.yml`** by hand once in GitHub Actions to confirm the `supervisor` runner works.
8. Create one small issue using `templates/story.md`, label it `agent-ready`, and watch the next pass take it through
   build, review, and merge (or list it for you).

## 6. What one pass does

Each pass reads `delivery.yml` from the checkout root (`working_branch` in `fleet-supervise.yml`) and acts in order:

- **Cleanup**: closes PRs and deletes branches from older attempts; releases unbriefed `fleet` claims after 10 min.
- **Working branch & deploy**: toggles `working-branch-red` on `Delivery status`; removes a stale check lock. Runs
  `deploy_command` (and checks `health_url` for HTTP 200) once per green commit when the checkout is at that commit.
- **Merge**: if `merge_working_branch_by` is `coordinator`, merges at most one ready PR per pass via
  `wait-and-merge --no-wait --no-check` (not draft, not fork, reviewed `pass` at head, checks green, mergeable,
  working branch green). Otherwise lists ready PRs under *Waits for the owner*.
- **Overlap watch**: compares pushed files across open story branches (ignoring `overlap_ignore` and shared files
  claimed on the issue), comments on both, and adds `overlap` to the one claimed later.
- **Fixes & retries**: dispatches `update` (conflict), `fix` (failing check or review `findings`), or retry builds.
- **Reviews**: dispatches `fleet-review.yml` with another tool than the builder when one is available.
- **New builds**: claims up to 3 `agent-ready` stories per pass (`fleet`, `in-progress`), posts the brief, and starts
  `fleet-build.yml`.

| Situation | What the pass does |
|---|---|
| Failed, timed out, or lost | Counts an attempt (`fleet_max_attempts`, default 2); cuts `<base>-a<attempt>` from newest pushed branch; asks coordinator to retry, else labels `needs-attention`. |
| Failing check | `fix` on same branch; counts an attempt (`fleet_max_attempts`). Past limit: `needs-attention`. |
| Review `findings` | `fix` on same branch; counts a review round (`fleet_max_review_rounds`, default 2), not an attempt. Past limit: `needs-attention`. |
| Conflict with `working_branch` | `update` on same branch; does not count an attempt, up to `fleet_max_attempts` in a row. |
| Account `over` limit | Does not count; pauses `(tool, account)` until reset (or 60 min). |
| No / expired card | Older than `fleet_card_days` (default 14): no builds or reviews on that server. |
| Board labels | `agent-ready`, `human-only`, `needs-decision`, `fleet`, `in-progress`, `overlap`, `needs-attention`, `working-branch-red`. |

## 7. The check workflow

`fleet-check.yml` runs `setup_command` and `check_command` on every push (`branches: ['**']`) and by hand, via
`fleet-job.cjs check`, on runners labelled `fleet` and `fleet-check`. Set `fleet_check_workflow` in `delivery.yml` to
control what the installer (`fleet-workflows.cjs`) does:

| `fleet_check_workflow` | What the installer does |
|---|---|
| `fleet` | Writes `fleet-check.yml` |
| `own` | Skips `fleet-check.yml` (warns if an older one is still there) |
| empty (default) | Scans `.yml`/`.yaml` workflows in `.github/workflows/` except the five template files (`fleet-build.yml`, `fleet-check.yml`, `fleet-preflight.yml`, `fleet-review.yml`, `fleet-supervise.yml`); a project's own `fleet-ci.yml` counts. Writes `fleet-check.yml` if none runs on `push` or `pull_request`. Skips if one runs `check_command` as a whole command (not part of a longer word or argument like `check-links` or `check:all`) on an unlimited `push` or `pull_request` (no `branches`, `branches-ignore`, `tags`, `tags-ignore`, `paths`, `paths-ignore`, or `pull_request` `types` filter; `branches: ['**']` alone counts as unlimited). Otherwise, including when a trigger is limited or cannot be read, exits `1` before writing anything, names the files, and asks for `fleet_check_workflow: own` or `fleet` |

- **Anyone who can push can run code on the check runner as that runner's user.** Give it its own user,
  `fleet-check`, never `fleet`, with no agent sign-ins, no `gh` sign-in, and no extra rights.
- **Every push uses the server**, so a busy server queues checks behind other jobs.
- A server that `setup_command` leaves running must send its output to a file (`> server.log 2>&1 &`), because a build
  job closes the command's output 5 seconds after `setup_command` ends.
- Build, review, preflight, and supervise jobs push and comment using the `fleet` user's own `gh` sign-in, not the
  built-in workflow token, because what the built-in token pushes or comments starts no other workflow. Check jobs run
  under `fleet-check` without a `gh` sign-in.

## 8. Capacity and allowance

`fleet-server.cjs check` suggests `max(1, min(floor((RAM_GB - 2) / 4), floor(CPU_count / 2)))`. It counts memory and
CPUs only, **not** other workloads: on a server that carries other runners, every processor can be busy while the
suggestion still says two or three. On a shared server, run **one story at a time**.

Set `fleet_usage_limit` (default `70`, range `1`–`100`) below `usage_limit` (default `90`, range `50`–`100`) so fleet
jobs leave allowance for people.

## 9. Ports and database slots

`fleet-slot.cjs` gives every issue `slot = issue % 600` (`600` slots, `20` ports each). Of an issue's 20 ports, the
first ten are for whoever builds (a person or a build job) and the last ten are for the check workflow:

| Role | `FLEET_SLOT` | `FLEET_PORT_BASE` (10 ports) | `FLEET_DB_SUFFIX` | Issue 42 (default) |
|---|---|---|---|---|
| Build / person | `issue % 600` | `port_start + slot * 20` | `_s<slot>` | `42`, `20840`–`20849`, `_s42` |
| Check workflow | `600 + issue % 600` | `port_start + slot * 20 + 10` | `_c<slot>` | `642`, `20850`–`20859`, `_c42` |

For a branch without an issue number, the run number takes the issue's place, so two checks at once on one server can,
rarely, meet.

`port_start` order: `FLEET_PORT_START`, then the first line of `/etc/parallel-delivery/port-start` (whole server), then
`20000` (valid range `1024`–`53536`, below `65536`). Check listening ports first:

```bash
ss -tlnp
```

Two projects with the same issue number on one server get the same slot. Give each project its own user and
`FLEET_PORT_START`. Note `FLEET_DB_SUFFIX` (`_s<slot>` / `_c<slot>`) is still identical, so prefix database names by
project too.

## 10. A server that already does other work

- Use a separate ordinary user with no `sudo`, and **never** put it in `docker` or any container group (same as root).
- Inspect what that user can read:

```bash
sudo -u fleet find /srv /var/lib /opt -maxdepth 3 -readable 2>/dev/null
```

- **Never** remove world-read/execute (`chmod o-rwx`) from a shared folder: containers may rely on it. Block the one
  user with an ACL rule, then check:

```bash
sudo setfacl -m u:fleet:--- /srv/private-app
```

```bash
sudo -u fleet ls /srv/private-app
```

- Any service listening on `127.0.0.1` is reachable by every local user.
- Existing org runners use default labels (`self-hosted`, `linux`, `x64`). Fleet runners carry `--no-default-labels`
  (`fleet`, `server-<name>`, `agent-<tool>`, `fleet-check`, `supervisor`), so neither takes the other's jobs. Never
  add a default label.

## 11. Add or remove a person

**Add**: run `fleet-server.cjs user <name>` as above, fill in their SSH key, and run the printed block. They clone the
repo in their home, sign in to `gh` and their agent tools, set git identity, and use `work-on.cjs`.

**Remove**: revoke their GitHub access, lock the account, disable linger, and stop their processes:

```bash
sudo usermod --lock --expiredate 1 <name>
```

```bash
sudo loginctl disable-linger <name>
```

```bash
sudo pkill -u <name>
```

## 12. When something goes wrong

| Symptom | Meaning | What to do |
|---|---|---|
| Job `lost` | No run in 10 min, or failed without result | Check `sudo ./svc.sh status` (in the runner folder) and logs; pass retries up to `fleet_max_attempts` |
| Server lost | Runner offline or box down | Jobs go `lost`, retry elsewhere; old PRs close |
| `needs-attention` | Limit hit, or coordinator declined | Read `Needs attention:` comment, fix cause, remove label |
| No / old card | Missing or older than `fleet_card_days` | Run `fleet-preflight.yml` for that server |
| Nothing starts | `fleet: off`, no `coordinator_agent`, off default branch, or accounts `over` | Check `Delivery status`, default branch, `--dry-run` |
| Checks wait | Busy server or offline check runner | Check queue/service; lower concurrency or add runner |

When an agent rewrote commits that were already pushed, the job pushes its work to a branch `fleet-kept/<issue>-<brief>`
and names it in the result; look at it and delete it yourself.

**Take a story back from the fleet**: remove the `fleet` label. The pass stops building, fixing, retrying, updating,
closing old-attempt PRs, and deleting old-attempt branches for it. It does **not** unassign the `fleet` account or
cancel a running `fleet-build.yml` run, and it still watches overlaps, reviews the PR, and merges when
`merge_working_branch_by` is `coordinator`. Unassign the `fleet` account, cancel any active build run if needed, and
run `work-on.cjs <issue>`.

**Move the supervisor**: register `--kind supervisor` on the new machine, then stop and remove the old one (only one
runner may carry `supervisor`).

## 13. Secrets and trust

- **Push access means trust with the `fleet` account** — anyone who can push a workflow file runs code as `fleet`, and
  `fleet-check` does not stop that; see
  [Who may push: what push access gives away](#who-may-push-what-push-access-gives-away) in section 3.
- **Server administrators can read every sign-in on the machine**, including a guest's.
- The pass gives jobs to only `claude`, `codex` and `agy`, because only these three come on a server card; a build
  started by hand with another tool runs when `agent_command_<tool>` is set.
- Unattended tools use named permission modes and allowed commands (`acceptEdits` + `--allowedTools` for `claude`,
  `--sandbox workspace-write` for `codex`, `--mode auto` for `agy`; read-only for review and coordinator).
  `fleet-job.cjs` refuses the known permission-skipping flags in `agent_command_<tool>`, but no list knows every flag,
  so read this setting yourself.
- With the built-in command, Claude builds load only the `fleet` user's own settings, not the project's
  `.claude/settings.json`; project rules belong in `AGENTS.md`. If you set `agent_command_claude`, add
  `--setting-sources user` to it yourself.
- `actions/checkout` removes `.env` files in the runner checkout every run. Pass runner variables (like
  `FLEET_PORT_START`) through `.env` in the runner's own folder.
- `FLEET_HUB_TOKEN` is given only to `fleet-supervise.yml` as a GitHub secret; `fleet-pass.cjs` deletes it from
  `process.env` before starting child processes.
- An agent running as `fleet` can reach that user's `gh` sign-in. Limit that account to **this one repository only**.

## 14. Stop it

1. Set `fleet: off` in `delivery.yml` and commit. The pass and new work stop, but `fleet-check.yml` still runs on every
   push until its workflow is disabled.
2. Run the installer again; it warns about any remaining `fleet-*` workflows in `.github/workflows/`.
3. Disable the workflows in GitHub Actions, or delete them from `.github/workflows/` and push to the default branch
   (and for `fleet-check.yml`, to any other branch that receives pushes).
4. On each server, stop, uninstall, and remove each runner. `<user>` is `fleet`, or `fleet-check` for a check runner.
   `svc.sh` needs `sudo` and runs in the runner's folder, which only an administrator can enter:

```bash
sudo bash -c 'cd /home/<user>/actions-runner-<name> && ./svc.sh stop'
```

```bash
sudo bash -c 'cd /home/<user>/actions-runner-<name> && ./svc.sh uninstall'
```

   `config.sh remove` must not run as root:

```bash
sudo -u <user> -H bash -c 'cd /home/<user>/actions-runner-<name> && ./config.sh remove --token <REMOVE_TOKEN>'
```

What stays: issues, PRs, comments, `Delivery status`, pushed branches, user homes, and existing worktrees.

## 15. Not there yet

Not built yet: `fleet-server.cjs monitor`, agent monitor support for Antigravity (`agy`), the shared clone
(`server-common`), limiting builds to specific hours (`fleet_build_hours`), and running checks in a container
(`fleet_check_image`).
