# Security

## Reporting a problem

Please report a security problem privately, through GitHub's "Report a vulnerability" button on this repository's
Security tab, not in a public issue. Say what you found, how to reproduce it, and what it exposes. You will get an
answer within a week.

## What is in scope

- **The agent monitor** (`monitor/`): it reads every Claude Code and Codex transcript on the machine. It serves on
  127.0.0.1 only, refuses requests whose `Host` is not a loopback name, and redacts secrets in common formats before
  showing or sending anything. Redaction is pattern matching, not a guarantee: a secret in a form it does not know can
  still appear on the dashboard or reach a team hub inside a command or an error line.
- **The team hub** (`hub/`): one team password for viewers and one token per device; device tokens are stored as
  hashes. Run it behind TLS off its own machine, and behind a proxy bind it to 127.0.0.1.
- **The skill's scripts** (`skill/parallel-delivery/scripts/`): `preflight` runs each agent tool unattended (for
  Claude Code with `--permission-mode auto`) in a throwaway worktree; `wait-and-merge` runs `check_command` and
  `deploy_command` from the project's `delivery.yml`, so that file is as trusted as the project's own code.
