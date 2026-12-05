# Review: #<pr> for #<issue>

Reviewed from the diff and the story, without the builder's summary.

- [ ] Every "done when" line is met and has a test that would fail if it were wrong
- [ ] Nothing outside the story's limits changed; only claimed shared files changed
- [ ] Cases: empty, duplicate, missing value, exactly on a threshold, wrong permission
- [ ] Every new route or action checks its permission; input is validated
- [ ] No secret, password or real data in code, tests, fixtures, logs or the pull request
- [ ] Database changes are a new migration with the reserved number; none edited
- [ ] No test weakened, skipped or deleted
- [ ] README and user-facing docs say what changed

## Findings, most severe first

| # | File:line | What goes wrong | Input that shows it | Severity |
|---|---|---|---|---|
| 1 | | | | must fix / should fix / note |
