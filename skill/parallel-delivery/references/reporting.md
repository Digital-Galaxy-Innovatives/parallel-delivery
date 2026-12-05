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

## Defects from testers

Testers do not need the code, a server or a clone. Each installs the `log-defect` skill once on their own computer, for
Claude Code and Codex, from the project's copy (the installer puts it in `.agents/skills/log-defect/`):

```powershell
gh api repos/<owner/repo>/contents/.agents/skills/log-defect/install-tester.ps1 -H "Accept: application/vnd.github.raw" > install-tester.ps1
powershell -ExecutionPolicy Bypass -File .\install-tester.ps1 -Repo <owner/repo> -Form <defect_form> [-Guide <defect_guide>]
```

```bash
gh api repos/<owner/repo>/contents/.agents/skills/log-defect/install-tester.sh -H "Accept: application/vnd.github.raw" > install-tester.sh
bash install-tester.sh <owner/repo> <defect_form> [<defect_guide>]
```

Then they describe a problem to their agent in plain words ("log a defect: ..."); it reads the form from GitHub, asks
for what is missing, keeps real data out, checks for an open duplicate, shows the draft, and files it on their yes.
Never give a tester's agent access to a server: testing needs only the app and GitHub, and a server holds secrets
and data that would end up in the agent's history.

Setting it up in a project: copy `templates/defect-form.yml` to the `defect_form` path, change its roles and places,
create its labels, and set `defect_form` (and `defect_guide`, a page of project rules, if any) in `delivery.yml`.

Triage, by the coordinating agent: list new defects (`gh issue list --label <the form's label> --state open`),
reproduce or ask on the issue, then turn each real one into a story or add it to an open one. Close duplicates with a
link. A defect is fixed by a story like any other work, never on the tester's machine.

## Task lists for teammates

`templates/teammate-tasks.md`: an ordered table (when, task, issue), then one section per task with exact steps, what
they should see, and what to do if it fails. Name the server, folders and commands; never include a secret. Pin it on
the board as an issue and send a short chat message pointing to it.
