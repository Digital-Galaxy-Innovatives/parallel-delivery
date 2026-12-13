# Demo data

Runs the monitor against **made-up** Claude Code and Codex sessions, so you can look at the UI and take
screenshots without any real session data.

```
cd monitor
npm run demo                              # http://127.0.0.1:4398
node demo/run-demo.js --port 4400         # another port (0 picks a free one)
node demo/run-demo.js --out ./demo-data   # keep the generated files in a folder you choose
```

It prints `Demo monitor on http://127.0.0.1:<port>` and keeps running. Press Ctrl+C to stop. The
temporary folder is removed when you stop; a folder given with `--out` is kept.

Everything is invented: two projects (`acme-shop`, `atlas-api`), their branches, tasks, plans, commands
and messages. Nothing is read from your own `~/.claude` or `~/.codex`.

The demo shows every state: sessions asking a question and waiting for approval, working ones (one with a
plan and two subagents, one with a background command), a stuck one, a failed one, idle ones and finished
ones (34 in `acme-shop`, to try the shelf).

While it runs, a small line is appended to the live sessions' transcripts every minute so they stay in
the same state. The monitor itself never writes anything.
