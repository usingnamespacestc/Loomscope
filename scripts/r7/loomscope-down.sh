#!/usr/bin/env bash
# r7 prod stack down. Stops the prod Loomscope process. Dev (port 5181)
# is independent and not touched. (The cc-hook fanout container is gone
# — see loomscope-up.sh.)

set -euo pipefail

PROD_PORT="${LOOMSCOPE_PROD_PORT:-5180}"

echo "Stopping prod Loomscope (:${PROD_PORT}) ..."
pids=$(pgrep -f "src/server/cli.ts" || true)
if [ -n "$pids" ]; then
  echo "  kill $pids"
  kill $pids
fi

echo "Down."
