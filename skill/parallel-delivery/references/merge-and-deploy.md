# Merge and deploy

## Merge

`scripts/wait-and-merge <pr>` (`.sh` or `.ps1`; `--help` lists its options) does the safe sequence:

1. refuses a pull request whose base is not the working branch;
2. waits for every check, and stops if one fails or none ran;
3. stops if a new commit was pushed while it waited, or GitHub says the branch conflicts;
4. squash-merges exactly the commit whose checks passed (`--match-head-commit`) and deletes the branch;
5. with `--deploy`, runs the deploy command and checks the health address.

Merge only after review. After a merge, pull the working branch in the main checkout. If a merge adds a migration,
run it before relying on it locally and on the test server.

An agent merges into the working branch only when `merge_working_branch_by` in `delivery.yml` says agents may. Nobody but
`release_branch_by` merges into the release branch; when asked, open that pull request and leave it to them.

## Deploy to the test server

The test server runs the working branch. After each merge:

1. run `deploy_command` (it pulls, builds, migrates, restarts);
2. check `health_url`;
3. check the change itself where it shows: a page, a count, a flag. Read-only queries that print counts, never values.

If a deploy fails, the previous build should keep running. Read the last lines of the deploy log, fix forward on a new
branch, and say plainly what is down. Do not change the server by hand outside the deploy script, and do not touch
other applications on the same machine (`do_not_touch`).

## Production

Agents never deploy to production and never merge into the release branch. Production steps belong to the people named
in `delivery.yml`.
