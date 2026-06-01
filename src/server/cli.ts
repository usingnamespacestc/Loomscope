// Entry binary — boots the listener. Wired into `npm run dev:server` and
// (eventually) the published `loomscope-server` bin.

import * as crypto from "node:crypto";
import { existsSync } from "node:fs";
import * as path from "node:path";

import { serve } from "@hono/node-server";

import type { ServerType } from "@hono/node-server";

import { createApp, parseArgs, resolveBindHosts } from "@/server/index";
import {
  getCurrentSecret,
  getOrCreateSecret,
} from "@/server/services/loomscopeSecret";

async function main(): Promise<void> {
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
  });

  // Open one listener per resolved host. Loopback expands to IPv4 + IPv6 so
  // hook delivery doesn't depend on how `localhost` happens to resolve; each
  // bind may fail independently (e.g. no IPv6 stack) and we degrade as long
  // as at least one comes up. See `resolveBindHosts` for the rationale.
  const hosts = resolveBindHosts(cli.bind);
  const results = await Promise.all(
    hosts.map(
      (hostname) =>
        new Promise<{ hostname: string; server?: ServerType; error?: Error }>(
          (resolve) => {
            const server = serve(
              { fetch: app.fetch, port: cli.port, hostname },
              (info) => {
                console.log(
                  `[loomscope] backend listening at http://${info.address}:${info.port}  (rootDir=${cli.rootDir})`,
                );
                resolve({ hostname, server });
              },
            );
            server.once("error", (error: Error) => {
              resolve({ hostname, error });
            });
          },
        ),
    ),
  );

  const bound = results.filter((r) => r.server);
  if (bound.length === 0) {
    // Every family failed — nothing is listening. Surface the first error
    // and exit non-zero rather than pretend we booted.
    const first = results.find((r) => r.error)?.error;
    console.error(
      `[loomscope] failed to bind on any of ${hosts.join(", ")}:${cli.port} — ${first?.message ?? "unknown error"}`,
    );
    process.exitCode = 1;
    return;
  }
  for (const r of results) {
    if (r.error) {
      // Partial degradation: one family is down but we're still serving on
      // the other. Warn so the operator knows reachability is single-stack.
      console.warn(
        `[loomscope] could not bind ${r.hostname}:${cli.port} (${r.error.message}); continuing on ${bound
          .map((b) => b.hostname)
          .join(", ")}`,
      );
    }
  }

  if (staticDir) {
    console.log(`[loomscope] serving frontend bundle from ${staticDir}`);
  } else {
    console.log(
      `[loomscope] frontend bundle not found at ${candidate}; expecting Vite dev server (npm run dev:client)`,
    );
  }
}

void main();
