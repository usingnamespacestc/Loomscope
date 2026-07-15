// Which local Loomscope instance CC's command-hook shim (services/
// hookScript) delivers to. Single source of truth: ~/.loomscope/
// hook-port, a bare integer. The shim reads it; $LOOMSCOPE_HOOK_PORT
// (per-terminal) overrides it at fire time.
//
// Auto-alignment (alignHookPort): on boot an instance CLAIMS the target
// when it's unset OR points at a port nothing is listening on — but
// NEVER steals it from another LIVE instance. So a single instance keeps
// hooks pointed at itself (even across a port change = self-heal), while
// prod+dev coexistence stays under explicit control (loomscope-target /
// the UI toggle).
//
// 中: hook 投向的单一真相源 ~/.loomscope/hook-port;启动自愈对齐——空/
// 指向死端口就认领自己,但不抢占活着的实例(多实例靠显式开关)。

import { promises as fsp } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export const DEFAULT_HOOK_PORT = 5180;

export function hookPortFilePath(): string {
  return path.join(os.homedir(), ".loomscope", "hook-port");
}

/** The configured target port, or null when unset / unparseable. */
export async function readHookPortTarget(): Promise<number | null> {
  try {
    const raw = (await fsp.readFile(hookPortFilePath(), "utf8")).trim();
    const n = Number(raw);
    return Number.isInteger(n) && n > 0 && n < 65536 ? n : null;
  } catch {
    return null;
  }
}

/** Write the target port (creates ~/.loomscope, mode 0700/0600). */
export async function writeHookPortTarget(port: number): Promise<void> {
  const p = hookPortFilePath();
  await fsp.mkdir(path.dirname(p), { recursive: true, mode: 0o700 });
  await fsp.writeFile(p, `${port}\n`, { encoding: "utf8", mode: 0o600 });
}

/** Probe whether a Loomscope instance is live on `port` (fast, ~500ms). */
async function probeLive(port: number): Promise<boolean> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/health`, {
      signal: AbortSignal.timeout(500),
    });
    return res.ok;
  } catch {
    return false;
  }
}

export interface AlignOptions {
  /** Injectable liveness probe (tests). Defaults to a real /api/health fetch. */
  isLive?: (port: number) => Promise<boolean>;
  log?: (msg: string) => void;
}

/**
 * Claim the hook target for `myPort` when appropriate. Call at boot
 * AFTER this instance is listening. Rules:
 *   - target === myPort            → no-op (already us)
 *   - target is another LIVE port  → no-op (respect explicit choice /
 *                                    the other running instance)
 *   - target unset / stale (dead)  → write myPort (auto-align + self-heal)
 * Best-effort / non-fatal — a failure just leaves the shim on its
 * previous target (or the 5180 default), which is harmless.
 */
export async function alignHookPort(
  myPort: number,
  opts: AlignOptions = {},
): Promise<void> {
  const isLive = opts.isLive ?? probeLive;
  const log = opts.log ?? (() => {});
  try {
    const cur = await readHookPortTarget();
    if (cur === myPort) return;
    if (cur !== null && (await isLive(cur))) {
      log(
        `[loomscope] hook target :${cur} is live — left as-is (this instance is :${myPort}; use loomscope-target to switch)`,
      );
      return;
    }
    await writeHookPortTarget(myPort);
    log(
      `[loomscope] hook target aligned → :${myPort}` +
        (cur !== null ? ` (was stale :${cur})` : " (was unset)"),
    );
  } catch {
    /* best-effort */
  }
}
