# Running stories in parallel

## The split test

Two stories may be built at the same time only when all of these hold:

- neither needs the other's result (code, table, endpoint) to be finished;
- they change different files, or the shared files they need are claimed by one of them only;
- they use different migration numbers;
- neither must land in the same pull request as the other.

If a story fails the test, it waits for the one it depends on to merge. Never start two writers on the same files.

## Claim before you start

Comment on the issue before the first change:

> Starting on branch `feature/<initials>-<issue>-<slug>`. Shared files I will change: `README.md`. Migration: 0012.

A claim lasts until the pull request merges or closes. Needing a shared file you did not claim: say so on the issue
first and check that nobody else holds it. Migration numbers are reserved in the order the project's migrations folder
says; a story uses only its own number.

## One story, one branch, one worktree, one session

```
git fetch origin
git worktree add ../<repo>-<issue> -b feature/<initials>-<issue>-<slug> origin/<working branch>
```

The branch name follows `branch_pattern` in `delivery.yml`. Each session works only in its own worktree. Ports,
databases and other local resources that two sessions could share get a separate value per worktree where the project
allows it, or the sessions run their database tests one at a time.

## The brief for a session you start

A session you start knows only what you give it. Its brief names:

1. the issue (number and link) and that it builds that story only;
2. the branch and worktree to use, cut from the working branch;
3. the shared files and migration number it may use, and that anything else goes to a new issue;
4. the check command, and that the pull request goes into the working branch with the pull request template;
5. that it does not merge, and that it reports what it ran, what passed and what it did not verify;
6. when `setup_command` is set in `delivery.yml`, that it runs it in the new worktree before anything else.

Write the brief in your own words from what you know; do not tell it to "follow the findings above".

## The coordinator

One session stays the coordinator: it keeps the board, starts sessions, reviews or has reviewed each pull request,
merges, deploys and reports. It does not build stories itself while sessions it started are working on the same
files. A session's report is a claim, not proof: the coordinator reads the diff and the checks before merging.

After each merge the coordinator brings up to date only the branches `wait-and-merge` names (they change a file the
merge changed) and any that conflict; it asks a story's session to do it while that session is still running. The
other open pull requests merge as they are, without rerunning their checks.

Recheck usage before each job. If the coordinator’s own tool is over, it continues coordinating and delegates
all new builds, reviews, and checks. Let already-running jobs finish. When every agent is over, report the earliest reset
and the waiting stories, then recheck and resume after the reset. Record switches in the brief and pull request
according to `references/choosing-models.md`.

## Tools

The coordinator chooses the tool, model and effort for each build, review and check, and names them in the brief
(`references/choosing-models.md`). The tools below are examples; any agent tool that can work in a worktree will do.

Unattended command-line jobs start with the project's `agent_command_<tool>` from `delivery.yml`, or else the built-in
command pre-flight tested (`references/preflight.md`), with the brief as the prompt: what pre-flight tested is what
runs. Desktop sessions and subagents start as before.

- **Claude Code (desktop)**: start a session per story with its own worktree, or a subagent for a piece whose result you
  need now. Reviews go to a fresh subagent given the diff.
- **Codex**: `codex exec` in the story's worktree, with the brief as its prompt; a second `codex exec` reviews the diff.
- **Others** (Gemini CLI, OpenCode, Cursor and the like): the same pattern: one session per story in its worktree, the
  brief as its prompt, a separate session for the review.
- **No parallel sessions available**: build the stories in order when the coordinating tool is eligible.
