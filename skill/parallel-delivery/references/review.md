# Reviewing a pull request

## Who reviews

Someone who did not write the change: a fresh agent session or a person. Give the reviewer the diff, the story and the
project rules; do not give it the builder's explanation or your own conclusion, so its reading is its own. Stories in
the product owner's areas (`owner_reviews` in `delivery.yml`) also go to the product owner; pull requests in
`owner_review_paths` are reviewed by the product owner before release (checked by `scripts/release-check`), not before
the merge into the working branch.

The coordinator chooses the reviewer's tool, model and effort to fit the change (`references/choosing-models.md`): a
small check does not need the most capable model; security, permissions and migrations do.

## What to look for, in order

1. **Does it do the story?** Each "done when" line is met and tested. Nothing outside the story's limits changed.
2. **Correctness**: wrong results, missed cases (empty, duplicate, missing value, exactly on a threshold), errors that
   are swallowed, race conditions, time zones, rounding.
3. **Safety**: every route or action checks its permission; input is validated; no secret or real data in code, tests,
   fixtures or logs; database changes are append-only migrations with the reserved number.
4. **Tests**: they would fail if the change were wrong; no test was weakened, skipped or deleted to pass.
5. **Shared files and docs**: only claimed shared files changed; the module's README and any user-facing docs say what
   changed.

Report findings most severe first, each with the file and line, what goes wrong, and the input that shows it. Leave out
taste and style unless the project's rules ask for them.

## After the review

Real defects are fixed on the same branch by the session that built it, then checked and reviewed again for those
lines. A finding the builder disputes goes to the product owner. Note on the pull request what was found and fixed.

After a review with no open findings, the coordinator posts a comment on the pull request whose first line is
`Review: pass at <commit>`, where `<commit>` is the head commit that was reviewed (full or at least 7 characters).
The reviewer's findings, or `none`, follow on the next lines. `wait-and-merge` counts the comment only from the
repository's owner, a member, a collaborator or the account it runs as.
