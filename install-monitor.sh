#!/usr/bin/env bash
# Install or update the agent monitor on this machine (once per machine, not per project).
#   ./install-monitor.sh [<folder>]        (default: ~/.agent-monitor)
# Copies monitor/ there. Your own agent-monitor.config.json in that folder is kept. Needs Node 22 or later.
# Start it: node ~/.agent-monitor/src/index.js   then open http://127.0.0.1:4317
set -euo pipefail

if [ "${1:-}" = "-h" ] || [ "${1:-}" = "--help" ]; then sed -n '2,5p' "$0" | sed 's/^# \{0,1\}//'; exit 0; fi
here=$(cd "$(dirname "$0")" && pwd)
dest="${1:-$HOME/.agent-monitor}"
src="$here/monitor"
[ -f "$src/src/index.js" ] || { echo "The monitor is missing from $src." >&2; exit 1; }
command -v node >/dev/null || { echo "Node.js is not installed: the monitor needs Node 22 or later." >&2; exit 1; }
major=$(node --version | sed 's/^v//; s/\..*//')
[ "$major" -ge 22 ] || { echo "Node $major is too old: the monitor needs Node 22 or later." >&2; exit 1; }

mkdir -p "$dest"
for part in src public test demo; do rm -rf "${dest:?}/$part"; cp -R "$src/$part" "$dest/$part"; done
cp "$src/package.json" "$src/README.md" "$dest/"
cp "$here/VERSION" "$dest/VERSION"

echo "Installed the agent monitor in $dest ($(cat "$here/VERSION"))."
echo "Start it:   node \"$dest/src/index.js\"   then open http://127.0.0.1:4317"
echo "Snapshot:   node \"$dest/src/index.js\" --once"
