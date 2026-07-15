#!/usr/bin/env bash
# r7 prod stack up. Brings up the main Loomscope server on port 5180.
# Idempotent.
#
# Invoked from the Mac via:
#   ssh -t -L 5180:localhost:5180 r7 'bash ~/loomscope-up.sh'
#
# The cc-hook fanout container is GONE as of the graceful command-hook
# migration: CC hooks now go straight to a local instance via
# ~/.loomscope/hook.sh, which resolves the target port itself
# ($LOOMSCOPE_HOOK_PORT → ~/.loomscope/hook-port → 5180) and is a silent
# no-op when nothing is listening. See src/server/services/hookScript.
# Dev live-testing: `loomscope-target dev` points hooks at :5181.
#
# Architecture:
#   Mac SSH-L:5180 ─────▶ r7:5180  (prod Loomscope, bare node)
#   CC ─command hook (~/.loomscope/hook.sh)─▶ r7:5180  (or :5181 via loomscope-target)

set -euo pipefail
export NVM_DIR="$HOME/.nvm"
[ -s "$NVM_DIR/nvm.sh" ] && . "$NVM_DIR/nvm.sh"

REPO_DIR="${LOOMSCOPE_REPO_DIR:-$HOME/Loomscope}"
PROD_PORT="${LOOMSCOPE_PROD_PORT:-5180}"
LOG="${LOOMSCOPE_LOG:-$HOME/loomscope.log}"

if [ ! -f "$HOME/.loomscope/secret" ]; then
  echo "ERROR: ~/.loomscope/secret not found. First-run: start Loomscope once" >&2
  echo "       directly (the server will generate one) or copy from another host." >&2
  exit 1
fi
export LOOMSCOPE_SECRET="$(cat "$HOME/.loomscope/secret")"

# Mark Loomscope-spawned sessions entrypoint=cli so terminal `claude
# --resume` lists them (SDK-spawned default sdk-cli is hidden). Only
# affects the entrypoint tag, not billing.
export LOOMSCOPE_CC_ENTRYPOINT_OVERRIDE="cli"

# --- prod loomscope server ----------------------------------------------------
if curl -sf "http://localhost:${PROD_PORT}/api/health" >/dev/null 2>&1; then
  echo "prod: already up on :${PROD_PORT}"
else
  echo "prod: building + starting on :${PROD_PORT} ..."
  cd "$REPO_DIR"
  npx vite build >/tmp/loomscope-build.log 2>&1 || \
    echo "prod: build warning (see /tmp/loomscope-build.log)"
  setsid nohup npm start -- -p "$PROD_PORT" >"$LOG" 2>&1 </dev/null &
  for i in $(seq 1 60); do
    curl -sf "http://localhost:${PROD_PORT}/api/health" >/dev/null 2>&1 && break
    sleep 1
  done
  if curl -sf "http://localhost:${PROD_PORT}/api/health" >/dev/null 2>&1; then
    echo "prod: up on :${PROD_PORT}"
  else
    echo "prod: FAILED — tail $LOG" >&2
    exit 1
  fi
fi

cat <<EOF

────────────────────────────────────────
Prod up.

  prod      :${PROD_PORT}  (bare node)

Open http://localhost:${PROD_PORT} on your Mac (tunneled).
CC hooks: ~/.loomscope/hook.sh → :${PROD_PORT}  (switch with \`loomscope-target dev\`).

Ctrl-C closes the tunnel; prod stays up on r7.
────────────────────────────────────────
EOF
exec sleep infinity
