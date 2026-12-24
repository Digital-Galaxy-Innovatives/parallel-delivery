# Merge and deploy

## Merge

`scripts/wait-and-merge <pr>` in this skill's folder (`.sh`, or `.ps1` in PowerShell 7; `--help` lists its options),
run from the project root, does the safe sequence below. An option it does not know, or a second number, is refused at
once with exit `1`, before `gh` is called. So is a `delivery.yml` that has one of the script's settings in other letter
case or with a space before the colon, such as `REVIEW_RECORD:` or `review_record :`: settings are read as `key:` exactly,
and the message names the line. `release-check`, `status`, `usage`, `fleet-pass`, `work-on` and `fleet-server check` do
the same for theirs, and pre-flight reports them all.

1. refuses a pull request whose base is not the working branch;
2. waits for every check, and stops if one fails, none ran, or one is still pending after `checks_timeout_minutes`
   (default 60);
3. stops if a new commit was pushed while it waited, or GitHub says the branch conflicts. Just after another merge,
   GitHub takes a few seconds to work that out: the script waits up to 15 seconds for its answer;
4. unless `review_record` in `delivery.yml` is `off`, reads the pull request's comments and refuses if none has
   `Review: pass at <commit>` on its first line matching the head commit (full or at least 7 characters). A line counts
   only when its author can push to the repository (GitHub's roles Write, Maintain and Admin), or is the account the
   script runs as. Being a member or an invited collaborator is not enough, and an app's line does not count. When only
   other accounts wrote one, the refusal says so. When GitHub does not say what an author may do, the script refuses and
   names the author: GitHub tells it only to an account that can push itself;
5. merges exactly the commit whose checks passed (`--match-head-commit`), by `merge_method` (default `squash`), and
   deletes the branch. If gh reports an error after GitHub has merged (deleting a local branch a worktree still holds),
   the script carries on; the branch may then still be on GitHub, to delete there. A branch that
   is only behind merges as it is; if GitHub refuses it because the repository requires branches to be up to date,
   the script says so (see below);
6. names the open pull requests into the working branch that change a file this one changed: only those need
   bringing up to date;
7. pulls the working branch in the main checkout and runs `check_command` on it, one run at a time (below), unless
   `--no-check` (`-NoCheck`) is passed;
8. with `--deploy`, runs the deploy command and checks the health address, only if that check passed.

For a project whose working-branch check runs elsewhere, pass `--no-check` (`-NoCheck`). It runs everything up to the
merge and the list of overlapping pull requests, then skips taking the lock, pulling, making a database and running
`check_command`, prints `Did not check <working branch> here (--no-check): the check that runs for the merge commit
decides.`, and exits `0` regardless of which branch the checkout is on. Nothing else merges or deploys until that
check is green. With `--deploy` (`-Deploy`), it is refused at once with exit `1`, before `gh` is called: a branch
that was not checked is not deployed.

The review record check is a tripwire, not a lock: sessions usually run `gh` as the same account as the person in
charge, so the script can tell that an account that counts wrote the line, not whether the person or an agent did. It
catches a forgotten review and a stranger's line, not one faked from such an account. Merging with
GitHub's button, or with `gh pr merge` directly, still skips every check in this script.

Run it from the main checkout, on the working branch, with no uncommitted change to a tracked file (untracked files,
such as a worktree folder inside the repository, do not matter). Otherwise it cannot check the working branch: it
says why and what to do by hand (switch, pull, run `check_command`), and refuses to deploy. Merge only after review. If a merge adds a migration, run it before relying
on it locally and on the test server.

Exit codes: `0` done; `1` refused or failed, as the message says; `2` the health check failed after the deploy; `3`
merged, but the working branch fails its checks; `4` merged, but the working branch was not checked, so nothing was
deployed. A check that was started but could not run (below) is also `4`, with or without `--deploy`.

### One check at a time, each on its own database

Two merges made minutes apart, from two sessions, would otherwise run their working-branch checks at once in the same
checkout: the second pull changes the files under the first check, and both use the same test database, so each sees
the other's records and fails for no fault of the code.

- **A lock.** Before it pulls, the script takes `parallel-delivery-check.lock` in the git directory (shared by every
  worktree and by both twins), holding the pull request's number, the process that took it and when. A second run
  says `Waiting for the <working branch> check of #N to finish (started M minutes ago, ...)` and waits, at most
  `checks_timeout_minutes`. The lock is let go when the check ends, passed or failed, and before any deploy, and only
  if it is still this run's own. A run that is killed outright can leave it behind: the waiting run then says the lock
  looks stale when that process is no longer running on this machine, and after the wait it stops with exit `4` and
  names the file. Delete it only when no check is running.
- **A database per run**, when `check_database_prefix` is set in `delivery.yml`. The check gets `<prefix>_<pr>` (lower
  case, with `test` or `scratch` as a word of its own in the prefix, such as `myapp_test_merge`, at most 63
  characters) in the variable `check_database_variable`
  (default `TEST_DATABASE_URL`). Its address is the first of `check_database_from` (default `TEST_DATABASE_URL
  DATABASE_URL`) that is set in the environment, or else in `.env` at the top of the repository, with only the
  database name changed; the script goes on only if the database in the new address (its path, before any `?` or
`#`) is exactly that name. The name never comes from the working database's name, so a check cannot land on it. After
  the check, passed or failed, `check_database_drop_command` runs with the same variable set, to drop it; if it fails,
  the script names the database to drop by hand. The script never prints the address, under `bash -x` too; the
  check's own output must not print it either. The check itself must create the
  database when it is missing, and must refuse a database that is not a test one.
- **A check that could not run is not a failing check.** When the check fails and its output has a line that says the
  machine refused to start part of it (`check_machine_errors`, a case-sensitive regular expression; by default `spawn UNKNOWN`,
  `spawn EAGAIN`, `spawn ENOMEM`, `EMFILE` or `ENFILE` as words of their own, `Cannot allocate memory` or `Resource
  temporarily unavailable`),
  the script says the working branch was not checked, exit `4`, not that it fails. Until a check has run, merge and
  deploy nothing else: run `check_command` again when the machine is less busy.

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

Before merging into the release branch, the person named in `release_branch_by` runs `scripts/release-check` (`.sh`,
or `.ps1` in PowerShell 7). It lists every pull request and direct push on `working_branch` since `release_branch`
whose changed files match `owner_review_paths` in `delivery.yml`, whether each carries `owner_approved_label` (default
`owner-approved`), and refuses with exit `1` until none wait for approval. Only matched files that still differ between
`release_branch` and `working_branch` count, so changes already released by a squash merge are not listed again and a
pull request or push with no such file left is omitted. An agent asked to open the release pull
request runs `release-check` and pastes its output into that pull request.

This check is a tripwire, not a lock: sessions usually run `gh` as the same account as the product owner, so the
script cannot tell who added `owner_approved_label`. `release-check` reads only; it never merges, labels or comments.
