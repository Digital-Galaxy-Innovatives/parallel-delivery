# Planning: stories and their order

## A story an agent can build from the issue alone

Write each story with `templates/story.md`. It is ready when a session that has read only the issue and the repository
could finish it:

- **Goal**: one sentence on what a user can do afterwards.
- **Area**: the folder or module it lives in, and the files it may change.
- **Done when**: tests a reviewer can run or see. "The page lists X; a Y without Z is refused with message M" beats
  "works well".
- **Limits**: what it must not do or change, and what is left for a later story.
- **Shared files**: files several stories touch (listed in `delivery.yml`), so they can be claimed.
- **Migration**: the number it will use, or "none".
- **Who**: `agent-ready`, `human-only` (servers, real data, credentials, security, machines) or `needs-decision`.

Keep a story to about one day of agent work: one module, one screen, one rule. Split larger ones by layer (library,
API, screen) or by case.

## Questions belong to the product owner

When the request leaves open something that changes what the product does (a rule, a threshold, who may do what, what
data is kept), do not choose. Write the question as its own `needs-decision` issue with the options and your
recommendation, and link the stories it blocks. Build what does not depend on it. A placeholder value is allowed only
when the issue says so, and the code and its README say it is a placeholder until the decision.

## Order

1. **Rails first**: the check command, the rules file, fixtures, shared libraries. Everything after depends on them.
2. Then by dependency: a story starts when what it reads exists. Write the order as a table with a "depends on"
   column (`templates/status-report.md` has the shape).
3. Within a level, prefer stories that unblock the most others, and those the test server needs first.

## Keep the plan honest

The board is the plan. When something is learned while building (a defect in real data, a missing rule), it becomes a
new issue the same day, labelled and placed in the order, not a note in a chat.
