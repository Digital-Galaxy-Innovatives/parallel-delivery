# Monitor Limits implementation plan

1. Add clock-driven usage normalization and hit parsing. Test window mapping, expired and stale readings, threshold bounds, and both agents’ hit formats.
2. Ingest readings and hits from tracked transcripts and the Claude usage file. Test initial and changed SSE events, expiry, session blocker resets, and the actual payload sent to a team hub.
3. Build the Limits row and session reset labels. Test the shared view helpers for thresholds, spoken labels, local resets, countdowns, the Claude setup fallback, and configured tools with no usage record. Check the row at 375 px in both themes and verify that ticks preserve focus.
4. Add synthetic demo readings and document the flag, setup, and privacy behavior. Test the demo through the store, then run `node --test --test-isolation=none test/*.test.js` from `monitor/`.
