# Usage-aware routing implementation plan

1. Add shared harness scenarios for both shells. Cover window mapping, missing and expired readings, bounded Codex fallback, threshold 100, and active and expired transcript hits. Run the tests to confirm they fail before implementation.
2. Add the read-only usage scripts. Parse local snapshots and recent transcripts, then emit matching status, window, reset, and age fields. Run the shared usage scenarios.
3. Add warning-only preflight output and tests for Claude snapshot availability. Update the example settings, coordinator rules, skill, preflight reference, and changelog. Run `node --test usage.test.js preflight.test.js` from `tests/scripts`.
