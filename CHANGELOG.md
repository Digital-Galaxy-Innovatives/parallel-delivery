# Changelog

## 0.1.3 (5 December 2026)

- The installers say plainly when the project folder does not exist, with an example, instead of a raw error.

## 0.1.2 (5 December 2026)

From the first end-to-end test, a Codex review of the install in DataAccurly Field:

- `wait-and-merge` merges only the commit whose checks passed (`--match-head-commit`) and stops if a commit was
  pushed while it waited.
- `wait-and-merge` reads `gh pr checks` from a tagged answer, so a pending or failed check, or a failed `gh` call,
  can no longer be mistaken for green; the PowerShell version checks every external command's exit code.
- `delivery.example.yml`: the deploy command must fail when the deploy fails (no `| tail` at the end).

## 0.1.1 (5 December 2026)

- The installers warn when `.gitignore` hides `.claude/skills`, and say how to let it be committed.
- The bash installer keeps a Windows (CRLF) `AGENTS.md` CRLF on every line.

## 0.1.0 (5 December 2026)

First version, written from how DataAccurly Field reached its UAT: the playbook (`SKILL.md`), six reference pages,
six templates, the project settings example, `status` and `wait-and-merge` scripts in bash and PowerShell, and the
installers.
