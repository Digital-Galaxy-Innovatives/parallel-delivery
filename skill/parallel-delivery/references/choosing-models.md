# Choosing the agent and model for each job

This holds for any agent tool: Claude Code, Codex, Gemini CLI, OpenCode, Cursor or any other that is installed. The
skill names no tool or model as a default; models change too often for that.

## The coordinator decides, job by job

When the coordinator writes a brief for a build, a review or a check, it chooses:

- the agent tool that runs it;
- the model;
- the effort or reasoning level, when the tool has one.

It writes all three in the brief with a one-line reason, for example: "Agent: `<tool>`, model `<model>`, effort
medium: docs-only re-check." The session that gets the brief uses exactly that and does not choose for itself.

## Choose from what is installed and offered today

- Choose only from the agents and models that passed pre-flight in this run (`references/preflight.md`); one that
  failed gets no job until it passes.
- Ask each tool for its current models (its model list, its model picker or its `--help`), not from memory.
- Prefer the newest generation. A model the tool calls "previous generation" or "legacy" is not a default.
- Do not use a faster or priority tier that costs more unless the user asks for it.

## Match the job to the model

| Job | Model | Effort |
|---|---|---|
| Small check: a docs-only change, a re-review of lines already fixed, a one-file change | the tool's everyday model, or a smaller one | low |
| Ordinary story: building it, or reviewing its diff | the everyday model | high |
| Hard review: security and permissions, data migrations, a story in an `owner_reviews` area, a finding the first review could not settle | the most capable model | as needed |

The most capable model is not the safe default: on a small job it spends the user's credits and time for nothing.

## Check usage before assigning a job

- Run `scripts/usage.sh` or `scripts/usage.ps1` before every build, review, and check. Give work to an eligible
  agent that is `ok`, or `unknown` with no recent limit hit. Within the job's model requirements, prefer the agent
  with the most room left in its tighter window. See `references/preflight.md` for the output and setup.
- For Claude, prefer usage reported by the coordinator's harness, such as Claude desktop's `get_usage`. Apply
  `usage_limit` to the 5-hour and all-models weekly windows for the whole tool, and to each model's weekly window
  for that model. Use the local file when the harness has no reading. An active 5-hour or session limit hit in a
  transcript still applies. A weekly limit message is not counted, because it does not say which model it is for.
- If the coordinator's own tool is `over`, it keeps planning, briefing, reading results, and merging, and delegates
  all new builds, reviews, and checks. Let jobs already running finish.
- If every agent is `over`, start no new jobs. Tell the user the earliest reset time and which stories are waiting.
  Recheck usage at that reset and resume as soon as an eligible agent has room.
- Record a usage-driven switch in the brief and pull request, for example, “Agent: Codex, because Claude is at 91%
  of its weekly window until Dec 16 at 08:30 UTC.”

## Keep the review independent

The reviewer is never the session that built the change. Where a second tool or model is available, the coordinator
may give the review to it, so the reading is its own.

## When a model or tool is refused

- **A model is refused.** First check the tool is up to date: an old version often does not know a newer model.
  Updating a tool needs the user's yes. If a current version still refuses the model, ask the user. Never switch to
  another model without saying so in the brief or the pull request.
- **Out of credits or quota.** Stop that step; do not retry it in a loop. Recheck usage and give the job to another
  eligible tool or model, with the same brief and none of the coordinator's conclusions. The pull request says which tool did
  the review and why it changed.
