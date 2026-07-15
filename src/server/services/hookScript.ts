// The Loomscope CC hook shim script.
//
// Replaces the always-on fanout middleware + raw `type:"http"` hooks.
// `~/.claude/settings.json` command hooks call `hook.sh <EventName>`;
// the script best-effort delivers CC's event to a LOCAL Loomscope
// instance and — crucially — NEVER errors when none is running (the
// old http hooks surfaced "non-2xx = non-blocking error" every time
// Loomscope was closed).
//
// Why a script (not a JSON-embedded one-liner): the routing/graceful
// logic lives in ONE file we can regenerate on launch, so changing it
// never requires re-patching every user's settings.json.
//
// Target-port resolution (so dev/prod switching needs no resident
// middleware — see the UI toggle / loomscope-target):
//   1. $LOOMSCOPE_HOOK_PORT   — per-terminal override (export before `claude`)
//   2. ~/.loomscope/hook-port — global default (written by the UI toggle)
//   3. 5180                    — prod default
//
// PreToolUse is a blocking relay: the endpoint returns a permission-
// decision JSON when the interactive gate is ON, or an empty 204
// otherwise. `--connect-timeout 1` fails fast when Loomscope is down so
// tool use isn't delayed; `-f` avoids relaying a 5xx error body as a
// bogus decision. Every other event is fire-and-forget with a short cap.
//
// 中: Loomscope 的 CC hook 垫片脚本。取代常驻 fanout + 裸 http 钩子。
// 没开 Loomscope 时静默零报错;端口 env→文件→5180 解析,dev/prod 切换
// 无需常驻服务。PreToolUse 阻塞 relay 权限决定,其余 fire-and-forget。

import { promises as fsp } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

/** Stable marker string embedded in the script + the settings.json
 *  `command`, so ccSettingsPatcher can recognise "our" command hooks
 *  regardless of the absolute home path. */
export const HOOK_SCRIPT_MARKER = ".loomscope/hook.sh";

export function hookScriptPath(): string {
  return path.join(os.homedir(), ".loomscope", "hook.sh");
}

/** The script body. Kept POSIX-sh compatible (no bashisms) so it runs
 *  under whatever `/bin/sh` CC invokes the command hook with. */
export const HOOK_SCRIPT_BODY = `#!/bin/sh
# Loomscope CC hook shim — MANAGED BY LOOMSCOPE, regenerated on launch.
# Do not edit. Usage (from ~/.claude/settings.json): hook.sh <EventName>
set -u
EVENT="\${1:-}"

# Port: per-terminal env override → global file → prod default.
PORT="\${LOOMSCOPE_HOOK_PORT:-}"
[ -z "$PORT" ] && PORT="$(cat "$HOME/.loomscope/hook-port" 2>/dev/null || true)"
[ -z "$PORT" ] && PORT=5180

URL="http://127.0.0.1:\${PORT}/api/cc-hook?event=\${EVENT}"
SECRET="\${LOOMSCOPE_SECRET:-}"
BODY="$(cat)"

if [ "$EVENT" = "PreToolUse" ]; then
  # Blocking relay of the permission decision. -f => no 5xx body relayed;
  # --connect-timeout 1 => fast no-op when Loomscope is down; -m allows
  # the interactive gate's long-poll when it is up. Empty output on any
  # failure => CC proceeds normally, no error.
  RESP="$(printf '%s' "$BODY" | curl -sf --connect-timeout 1 -m 300 \\
    -H 'Content-Type: application/json' \\
    -H "X-Loomscope-Secret: $SECRET" \\
    --data-binary @- "$URL" 2>/dev/null || true)"
  [ -n "$RESP" ] && printf '%s' "$RESP"
else
  # Fire-and-forget. Endpoint returns 204 immediately, so a short cap is
  # plenty; a dead endpoint refuses the connection in well under 1s.
  printf '%s' "$BODY" | curl -s --connect-timeout 1 -m 5 \\
    -H 'Content-Type: application/json' \\
    -H "X-Loomscope-Secret: $SECRET" \\
    --data-binary @- "$URL" >/dev/null 2>&1 || true
fi
exit 0
`;

/**
 * Write (or refresh) the hook shim to ~/.loomscope/hook.sh, mode 0755.
 * Idempotent; safe to call on every boot. Non-fatal on failure (the
 * caller logs) — CC hooks that can't find the script just no-op, which
 * is the whole point. Returns the absolute path written.
 */
export async function installHookScript(): Promise<string> {
  const p = hookScriptPath();
  await fsp.mkdir(path.dirname(p), { recursive: true, mode: 0o700 });
  await fsp.writeFile(p, HOOK_SCRIPT_BODY, { encoding: "utf8", mode: 0o755 });
  // writeFile honours mode only on create; chmod makes refreshes executable too.
  await fsp.chmod(p, 0o755);
  return p;
}
