---
name: parallel-delivery
description: >-
  Run a project as small stories built in parallel, each reviewed, merged only when its checks pass, and deployed to
  the test server, with plain status reports. Use in a project that has a delivery.yml at its root, or when asked to
  set up parallel delivery: to plan work into stories or issues, to run or split stories across sessions, to review or
  merge pull requests, to redeploy the test server after a merge, to say how much is done and what is left, or to
  write a message or task list for testers or teammates. Without a delivery.yml, ordinary requests such as "review
  this pull request" are not for this skill.
---

# Parallel delivery

A goal becomes stories; independent stories are built at the same time, each in its own branch; every change is
reviewed by someone who did not write it, merged only when its checks pass, and deployed to the test server; the
person in charge always knows what is done, what is left for them, and what waits on others.

## Before anything: the project's settings

Read `delivery.yml` at the repository root. It names the branches, the check command, who may merge where, the labels,
the shared files, the data rules and the test server. If there is none, the project does not use this skill: do what
was asked in the ordinary way and do not mention the skill. Only when the user asks to set up parallel delivery, copy
`delivery.example.yml` from this skill's folder to `delivery.yml` at the root and fill it in with them before anything
else. Project rules in `AGENTS.md` (or `CLAUDE.md`) come first; this skill never overrides them.

**Paths in this skill.** `scripts/`, `references/`, `templates/` and `delivery.example.yml` are in this skill's own
folder (the one holding this file, such as `.claude/skills/parallel-delivery/` or `.agents/skills/parallel-delivery/`),
not the project's folders of the same name. Run the scripts with the project root as the working directory, for
example `bash .claude/skills/parallel-delivery/scripts/status.sh`. The `.ps1` versions need PowerShell 7 (`pwsh`), not
Windows PowerShell; where only Windows PowerShell is installed, use the `.sh` versions in Git Bash.

## Before starting stories: pre-flight

Run `scripts/preflight.sh` (or `preflight.ps1`) before the first story of a delivery run, and again when a session is
blocked, a tool or model joins, or the user fixed something it reported. The full run starts a small real task in each
agent tool, which spends a little of its allowance: say so the first time, and use `--quick` (`-Quick`) when only
installs and sign-ins need checking. A FAIL outside the `agent`
lines stops the run until fixed; an agent or model that FAILs gets no jobs until it passes. Tell the user each fix it
names; never apply one that needs their yes. Read `references/preflight.md` the first time.

Before each build, review, or check, consult local and harness usage as described in `references/choosing-models.md`.

## The rules that always apply

- **Decisions belong to the product owner** (named in `delivery.yml`). A choice that changes what the product does is
  asked, not made in code. A story waiting on a decision is labelled for it and nobody builds it.
- **Agents never merge into the release branch** and never deploy to production. Merging into the working branch
  follows `merge_working_branch_by` in `delivery.yml`.
- **No merge with a failing or missing check.** Wait for the checks; never skip, weaken or delete a test to get green.
- **Real data and secrets stay out**: of the repository, tests, fixtures, logs, issues, pull requests, commits and chat.
  Never print a secret, a password or a `.env`. Where real data is allowed (`real_data_allowed_in`), work with
  counts and aggregates, never values.
- **One story, one branch, one session.** Anything else a session notices becomes a new issue, not part of its branch.
- **Report what happened**, including what failed, what was skipped and what was not verified.

## The stages

Do the stage the request needs; a request like "build these stories" runs 2 to 6 for each.

1. **Plan.** Turn the goal into stories, one GitHub issue each, written with `templates/story.md`: goal, area, "done
   when", limits, shared files, migration. Order them by dependency; mark each `agent-ready`, `human-only` or
   `needs-decision`. Read `references/planning.md` when writing or ordering stories.
2. **Split.** Start in parallel only stories that touch different files and do not need each other's result. Claim
   shared files and migration numbers on the issue before starting. Read `references/parallel-sessions.md` before
   starting more than one story.
3. **Build.** One story per session, on its own branch and worktree, cut from the working branch. Tests come with the
   change. Run `check_command` until it passes, open a pull request into the working branch with
   `templates/pull-request.md`. Bring a branch up to date only when it conflicts or `wait-and-merge` names it, not
   after every merge.
4. **Review.** Before merge, someone who did not write it reviews the diff: another agent session given the diff and the
   story, not the builder's summary, or a person. Real defects are fixed on the branch and checked again. Read
   `references/review.md` when reviewing.
5. **Merge.** When every check passes and review is done: merge into the working branch (squash unless
   `merge_method` says otherwise) and delete the branch (`scripts/wait-and-merge`). The script then names the open pull requests that change the same files, and runs
   `check_command` on the working branch. If that fails, nothing else merges or deploys until a pull request (a
   revert or a fix) makes it green again. Before a release into the release branch, `scripts/release-check` lists
   changes in `owner_review_paths` that still wait for the product owner's approval.
6. **Deploy and verify.** After each merge whose working-branch check passed, redeploy the test server with
   `deploy_command`, check `health_url`, and check the changed behaviour itself where it can be seen. Run a new
   migration before relying on it. Read `references/merge-and-deploy.md` the first time on a project, when a deploy
   fails, and when the working branch is red after a merge.
7. **Report.** Asked "how much is done, what is left?": answer with `templates/status-report.md`, built from the board
   and the repository (`scripts/status`), not from memory. Messages for testers and task lists for teammates use
   `templates/tester-message.md` and `templates/teammate-tasks.md`. Read `references/reporting.md` when writing any of
   them.
8. **Defects.** Testers log problems through their own agent with the `log-defect` skill, into the project's defect
   form (`defect_form` in `delivery.yml`, from `templates/defect-form.yml`). Before a status report and before planning,
   read the new defects; each real one becomes a story or joins one. Read `references/reporting.md`, "Defects from
   testers", when setting this up or triaging.

## When the agent can start other sessions

Claude Code can start subagents (and, in the desktop app, whole sessions); Codex can run `codex exec` in another
worktree. Use
them for stories that passed the split test in stage 2, give each a brief that stands alone (the issue, the branch,
the shared files it may touch, the check command, what done looks like, and the agent tool, model and effort you chose
for it), and stay the coordinator: you review, merge and deploy. You choose the tool, model and effort for every build,
review and check, from what the tools offer today: read `references/choosing-models.md` before writing a brief. Where no parallel sessions are available, do the stories one after another; the stages and rules are the
same.

While sessions run, and before a status report, check them with the agent monitor (`~/.agent-monitor`, one per
machine): it shows which are waiting for an answer, stalled, failed or done. Read `references/monitoring.md` the first
time you use it.

## Cleaning up after a merge

When a story's pull request is merged, its worktree has done its job: check it holds no uncommitted change or new file,
then `git worktree remove <folder>` and delete its local branch. Ask the user before removing worktrees you did not
create.

## Work servers and the fleet (optional)

Applies only when `delivery.yml` sets `fleet: on` or configures `work_modes`. A story with the `fleet` label or a fleet
brief comment belongs to `fleet-pass.cjs`: leave it alone. People claim and open their own stories with
`scripts/work-on.cjs`. Read `references/fleet.md` before touching work servers, runners, or fleet workflows.

## Guardrails in full

`references/guardrails.md`: what needs the user's yes, what an agent never does, and how real data and secrets are
handled. Read it before touching a server, real data, credentials or anything outside the repository.
