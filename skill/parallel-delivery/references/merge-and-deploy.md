# Merge and deploy

## Merge

`scripts/wait-and-merge <pr>` in this skill's folder (`.sh`, or `.ps1` in PowerShell 7; `--help` lists its options),
run from the project root, does the safe sequence:

1. refuses a pull request whose base is not the working branch;
2. waits for every check, and stops if one fails, none ran, or one is still pending after `checks_timeout_minutes`
   (default 60);
3. stops if a new commit was pushed while it waited, or GitHub says the branch conflicts. Just after another merge,
   GitHub takes a few seconds to work that out: the script waits up to 15 seconds for its answer;
4. merges exactly the commit whose checks passed (`--match-head-commit`), by `merge_method` (default `squash`), and
   deletes the branch. If gh reports an error after GitHub has merged (deleting a local branch a worktree still holds),
   the script carries on; the branch may then still be on GitHub, to delete there. A branch that
   is only behind merges as it is; if GitHub refuses it because the repository requires branches to be up to date,
   the script says so (see below);
5. names the open pull requests into the working branch that change a file this one changed: only those need
   bringing up to date;
6. pulls the working branch in the main checkout and runs `check_command` on it;
7. with `--deploy`, runs the deploy command and checks the health address, only if that check passed.

Run it from the main checkout, on the working branch, with no uncommitted change to a tracked file (untracked files,
such as a worktree folder inside the repository, do not matter). Otherwise it cannot check the working branch: it
says why and what to do by hand (switch, pull, run `check_command`), and refuses to deploy. Merge only after review. If a merge adds a migration, run it before relying
on it locally and on the test server.

Exit codes: `0` done; `1` refused or failed, as the message says; `2` the health check failed after the deploy; `3`
merged, but the working branch fails its checks; `4` merged, but the working branch was not checked, so nothing was
deployed.

An agent merges into the working branch only when `merge_working_branch_by` in `delivery.yml` says agents may. Nobody but
`release_branch_by` merges into the release branch; when asked, open that pull request and leave it to them.

### Why there is no rebase after each merge

Every pull request was checked on its own, and the working branch is checked again after each merge. Bringing every
open branch up to date after each merge would rerun all their checks though nothing in them changed: with five stories
open, that is ten extra full runs before the last one lands. The split test keeps parallel stories to different files
and migrations, so what two of them break only together is rare, and the working-branch check catches it before the
test server runs it. A branch is brought up to date only when GitHub says it conflicts, or when `wait-and-merge` names
it because it changes a file the merge just changed.

### When the working branch is red after a merge

Stop: merge nothing else and deploy nothing until it is green. Tell the user which merge it followed. Make it green
through a pull request, never a push to the working branch: a revert of that merge, or a fix. The coordinator picks
which, says why, and the pull request goes through review and `wait-and-merge` like any other.

### GitHub's "up to date" rule

If the working branch's protection has "Require branches to be up to date before merging" turned on, GitHub refuses
every pull request that is behind, which brings back the rerun after every merge. `wait-and-merge` stops and says so.
Turning that setting off for the working branch is the user's choice; an agent explains the trade-off and never
changes it. GitHub's own refusal suggests `--admin` to merge anyway: an agent never uses it, nor any other way around
the working branch's protection.

## Deploy to the test server

The test server runs the working branch. After each merge whose working-branch check passed:

1. run `deploy_command` (it pulls, builds, migrates, restarts);
2. check `health_url`;
3. check the change itself where it shows: a page, a count, a flag. Read-only queries that print counts, never values.

If a deploy fails, the previous build should keep running. Read the last lines of the deploy log, fix forward on a new
branch, and say plainly what is down. Do not change the server by hand outside the deploy script, and do not touch
other applications on the same machine (`do_not_touch`).

## Production

Agents never deploy to production and never merge into the release branch. Production steps belong to the people named
in `delivery.yml`.
