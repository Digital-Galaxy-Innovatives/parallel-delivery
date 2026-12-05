# Reporting

## "How much is done, what is left?"

Build the answer from the repository and the board, not from memory: run `scripts/status` (open pull requests, open
issues by label, recent merges, test server health). Then answer with `templates/status-report.md`:

- **Since the last update**: one line on what changed.
- **Done**: grouped (build, test server, data, fixes, documents), with pull request numbers.
- **Left for you**: only what the person asking must do or decide.
- **Left for <teammate>**: their tasks, with the issue that holds them.
- **Waiting on <client or others>**: the open questions by issue.
- **Not needed yet**: what can wait until later (for example until production).
- One closing line: whether anything is blocked on the agent, and what the agent does next.

Short lines, no percentages unless counted, nothing claimed that was not checked.

## Messages for testers

`templates/tester-message.md`, written for a chat app: short, bold headings with `*`, numbered steps. It has the
address, how they get their login (always one to one, never in a group), what to test, how to report a problem, and
the data warning if real data is on the test server. Passwords never go in it.

## Task lists for teammates

`templates/teammate-tasks.md`: an ordered table (when, task, issue), then one section per task with exact steps, what
they should see, and what to do if it fails. Name the server, folders and commands; never include a secret. Pin it on
the board as an issue and send a short chat message pointing to it.
