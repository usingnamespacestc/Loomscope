// Entry binary — boots the listener. Wired into `npm run dev:server` and
// (eventually) the published `loomscope-server` bin.

import * as crypto from "node:crypto";
import { existsSync } from "node:fs";
import * as path from "node:path";

import { serve } from "@hono/node-server";

import { createApp, parseArgs } from "@/server/index";
import {
  getCurrentSecret,
  getOrCreateSecret,
} from "@/server/services/loomscopeSecret";
import { installProcessSafetyNets } from "@/server/services/processSafetyNets";
import { installHookScript } from "@/server/services/hookScript";
import { alignHookPort } from "@/server/services/hookTarget";

async function main(): Promise<void> {
  // Install last-resort safety nets FIRST so any boot-time or runtime
  // async failure is logged loudly and kept non-fatal, instead of
  // silently killing this unsupervised (bare-node, no watchdog) prod
  // process. See services/processSafetyNets for the rationale + tradeoff.
  installProcessSafetyNets();

  // Drop the `node`/`tsx` and script paths — commander expects the user
  // arg list when called with `from: 'user'`.
  const cli = parseArgs(process.argv.slice(2));
  const csrfToken = process.env.LOOMSCOPE_CSRF_TOKEN ?? crypto.randomBytes(24).toString("hex");
  const allowedOrigin =
    process.env.LOOMSCOPE_ALLOWED_ORIGIN ?? `http://localhost:${cli.port}`;

  // v∞.0 PR 1: load (or generate-and-persist) the per-installation
  // hook secret. CC's settings.json template references it via
  // `$LOOMSCOPE_SECRET` (substituted from the user's shell env at
  // hook fire time); onboarding (PR 3) walks the user through both
  // setup steps. Failing to read/write is non-fatal — see service
  // for graceful-degradation semantics.
  // Prime the in-memory cache; routes use `getCurrentSecret` so a
  // mid-run rotate-secret takes effect without restart.
  const bootSecret = await getOrCreateSecret();
  // v2.9: write/refresh the CC hook shim (services/hookScript) alongside
  // the secret, so settings.json command hooks have their script on disk.
  // Non-fatal — a missing shim just makes hooks silently no-op, which is
  // the graceful design (no more "non-2xx" errors when Loomscope is off).
  try {
    await installHookScript();
  } catch (err) {
    console.warn("[loomscope] could not install CC hook shim:", err);
  }
  // Re-export into our own process env (idempotent — overwrites any
  // stale value) so Loomscope-spawned CC subprocesses (via SDK
  // `query()` in SessionRegistry) inherit it automatically. Without
  // this, when the user runs `npm run dev:server` from a shell that
  // didn't source ~/.bashrc, both this server AND every CC child
  // it spawns lack LOOMSCOPE_SECRET — every hook fire then resolves
  // `$LOOMSCOPE_SECRET` to "" and the secret-validating middleware
  // 403s the entire cc-hook bus, so PermissionRequest banners /
  // PreToolUse activity / SessionStart pings never reach the
  // browser. Terminal-side CC instances the user starts manually
  // are independent — they need their own shell-rc export, which
  // the onboarding modal already prompts for.
  if (!process.env.LOOMSCOPE_SECRET) {
    process.env.LOOMSCOPE_SECRET = bootSecret;
  }

  // v1.0 ship prep: detect a built frontend bundle. If `dist/` exists
  // next to the cwd, serve it (production mode = single process for
  // backend + frontend). Otherwise leave undefined so dev mode keeps
  // working — Vite at 5175 owns the frontend and proxies /api.
  // Override path via LOOMSCOPE_STATIC_DIR for non-standard layouts.
  const staticDirOverride = process.env.LOOMSCOPE_STATIC_DIR;
  const candidate =
    staticDirOverride ?? path.resolve(process.cwd(), "dist");
  const staticDir = existsSync(path.join(candidate, "index.html"))
    ? candidate
    : undefined;

  const app = createApp({
    rootDir: cli.rootDir,
    csrfToken,
    allowedOrigin,
    hookSecret: getCurrentSecret,
    staticDir,
    // Interactive write-gate (off unless both are set). See
    // docs/interactive-cert-gate.md.
    interactiveCertHeader: process.env.LOOMSCOPE_INTERACTIVE_CERT_HEADER,
    interactiveCertValue: process.env.LOOMSCOPE_INTERACTIVE_CERT_VALUE,
  });

  serve({ fetch: app.fetch, port: cli.port, hostname: cli.bind }, (info) => {
    console.log(
      `[loomscope] backend listening at http://${info.address}:${info.port}  (rootDir=${cli.rootDir})`,
    );
    // Auto-align the CC hook shim's target at boot, once we're
    // LISTENING so the liveness probe of OTHER ports is meaningful:
    // claim ~/.loomscope/hook-port when it's unset / stale (dead),
    // but never steal it from another live instance. Non-fatal —
    // alignHookPort swallows its own errors.
    void alignHookPort(cli.port, { log: (m) => console.log(m) });
    if (staticDir) {
      console.log(`[loomscope] serving frontend bundle from ${staticDir}`);
    } else {
      console.log(
        `[loomscope] frontend bundle not found at ${candidate}; expecting Vite dev server (npm run dev:client)`,
      );
    }
  });
}

void main();
