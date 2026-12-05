---
name: log-defect
description: >-
  Log a problem a tester found as a GitHub issue in the project's defect form, with no real data, after the tester
  approves the draft. Use when asked to log, report, file or raise a defect, bug or problem found while testing, or to
  add new details to a defect already logged.
---

# Log a defect

The tester describes a problem in their own words; you turn it into one GitHub issue shaped by the project's defect
form, and file it only after they say yes. You log; you never fix. Do not change code, create a branch or a pull
request, connect to a server, or close, assign or relabel an issue.

## Which project

1. If `projects.txt` exists next to this file, each line is `<owner/repo> <form path> [<guide path>]`. One line: that
   project. Several: the one the tester names, or ask.
2. Otherwise, inside a clone of a project: the repository from `gh repo view --json nameWithOwner`, and the
   `defect_form` and `defect_guide` lines of its `delivery.yml`.
3. Neither: tell the tester to install this skill for their project (`install-tester` in this folder) and stop.

`gh auth status` must pass. If it does not, ask the tester to run `gh auth login`, and stop.

## Steps

1. **Read the form and the guide** from GitHub, so they are current:

   ```bash
   gh api repos/<owner/repo>/contents/<form path> -H "Accept: application/vnd.github.raw"
   gh api repos/<owner/repo>/contents/<guide path> -H "Accept: application/vnd.github.raw"   # if there is a guide
   ```

   The form gives the title prefix, the labels and each field: its label, its options, and whether it is required.
   The guide gives the project's own rules; where it is stricter than this page, it wins.
2. **Collect every field.** Ask the tester for any required field they have not given; never guess. A dropdown answer
   is one of the form's options, word for word. Quote messages on the screen word for word.
3. **Keep real data and secrets out**, even if the tester gives them to you: names of real people, identity numbers,
   phone numbers, addresses, bank details, passwords, temporary passwords, sign-in links and tokens. Describe the record
   in words or as the guide allows. If you are unsure whether something is personal data, leave it out and tell the
   tester.
4. **Look for the same problem first:**

   ```bash
   gh issue list --repo <owner/repo> --state open --label <the form's first label> --search "<key words>"
   gh issue list --repo <owner/repo> --state open --search "<the message on the screen>"
   ```

   If an open issue already describes it, show it and offer a comment with the new details instead
   (`gh issue comment <number> --repo <owner/repo> --body-file <file>`).
5. **Draft the issue and show all of it**: the title (the form's title prefix, then the problem in a few words) and the
   body. The body has one `### <field label>` heading per field, in the form's order; under it the answer, the chosen
   option, or `_No response_` for an empty optional field. Under a checkbox field's heading, one line per option:
   `- [x] <the option's own label>` when it holds (a data check only once step 3 is done), `- [ ]` when it does not.
   A required option that does not hold means the issue is not ready. File only after a clear yes, with the changes
   the tester asks for.
6. **File it** from a temporary file, so nothing is lost to quoting, with every label of the form:

   ```bash
   gh issue create --repo <owner/repo> --title "<title>" --label <label> --label <label> --body-file <file>
   ```

   Delete the file afterwards. If a label does not exist, file without it and tell the tester which one.
7. **Give the tester the link**, and say whether you filed a new issue or commented on an old one. A screenshot can be
   added on the issue's page by the tester, only if it shows no real data.
