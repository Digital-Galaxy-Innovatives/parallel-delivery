# Merge without rebasing every branch (design)

Date: 5 December 2026. Size: small change. Target version: 0.3.0.

## Why

Running stories in parallel, the slow part was not conflicts: it was waiting. After each merge every other open pull
request was brought up to date and its checks ran again from the start, though nothing in it had changed. With five
stories open that is ten extra full check runs before the last one lands.

## Goals

- A pull request whose own checks passed and that GitHub says does not conflict merges as it is: no rebase, no rerun.
- A branch is brought up to date only when it must: it conflicts, or it changes a shared file or migration that the
  merge just changed.
- What two stories break only together is still caught before the test server runs it.

## Non-goals

- A merge queue or batching (GitHub's, or our own).
- Changing the repository's branch protection: that stays the user's setting.

## Anti-goals

- The working branch red with nobody told, or deployed while red.
- Skipping or weakening any check to merge faster.

## Approaches

- **A. Merge on the pull request's own green, then check the working branch after each merge (chosen).** Removes nearly
  all the waiting with little new machinery; the cost is that a break that needs two stories together shows on the
  working branch one merge late instead of on the pull request. The split test (different files, different
  migrations) makes that rare.
- B. GitHub merge queue: only on organization repositories on some plans, and each project's CI must be set up for it;
  against the skill's "no service, no account".
- C. Our own batch in `wait-and-merge` (combine every green pull request, check once, merge all): a merge queue to write
  and keep, with awkward failures when a batch is red.

## The design

`wait-and-merge` (bash and PowerShell), after its squash-merge:

1. **Check the working branch.** Pull it in the main checkout and run `check_command` there. If the main checkout is not
   on the working branch or has uncommitted changes, it does not check, says so, and refuses `--deploy`.
2. **Deploy only on green.** With `--deploy`, deploy only after that check passed. If the check fails: no deploy, exit
   non-zero, and say that the working branch is red after #N and that no further merge or deploy should happen until a
   pull request (a revert or a fix) makes it green again.
3. **Say which branches need updating.** List the open pull requests into the working branch that change any file the
   merged one changed; only those are brought up to date. The rest merge as they are.
4. **Explain GitHub's up-to-date rule.** Before merging, if GitHub reports the branch as behind and the merge is refused
   for it, stop with a plain message: branch protection requires branches to be up to date, which brings back the
   reruns; turning "Require branches to be up to date before merging" off for the working branch is the user's choice
   (`references/merge-and-deploy.md`).

The skill's pages:

- `SKILL.md` stage 3: no "bring the branch up to date" before every pull request; update it only when it conflicts or
  `wait-and-merge` names it. Stage 5: the merge is followed by the working-branch check.
- `references/merge-and-deploy.md`: the new sequence, why there is no rebase after each merge, what to do when the
  working branch is red after a merge, and the branch-protection setting.
- `references/parallel-sessions.md`: the coordinator updates only the branches `wait-and-merge` names.
- `VERSION` 0.3.0 and `CHANGELOG.md`.

## Calls I made (not decided together)

- The after-merge check runs `check_command` locally, not by waiting for CI on the working branch: `delivery.yml`
  already names it as the one command that must pass, and every project has it; CI on push is not set up everywhere.
- The check runs after every merge, not only with `--deploy`, so the next merge never lands on a red branch.
- A red working branch is fixed through a pull request (revert or fix forward), never a direct push; which of the two
  is the coordinator's call, told to the user.
- "Needs updating" is judged by files changed in common, read with `gh pr view --json files`.

## Left to the builder

- The exact wording of messages, and how the "behind" refusal is detected from `gh` in each script.
- Tests: the scripts have none today; check both by hand against a scratch repository, and say what was not verified.
