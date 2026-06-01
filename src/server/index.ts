// Loomscope backend module surface.
//
// `cli.ts` is the actual entry binary (boots `serve()`). This file just
// exports the building blocks — `createApp`, `parseArgs` — so tests and the
// CLI both pull from a single source.

import * as os from "node:os";
import * as path from "node:path";

import { Command } from "commander";

export { createApp } from "@/server/app";

export interface CliOptions {
  port: number;
  bind: string;
  rootDir: string;
}

// Map a `--bind` value to the concrete hostnames we should open listeners
// on. The default loopback bind (`127.0.0.1`) is expanded to BOTH loopback
// families so that whichever address `localhost` resolves to — IPv4
// `127.0.0.1` or IPv6 `::1` — reaches us. This matters because the Vite dev
// server binds `::1` while CC's cc-hook client may resolve `localhost`
// either way; a single-family bind makes hook delivery a coin flip.
//
// There is no single-socket loopback dual-stack: `::1` does not accept
// IPv4-mapped connections, and `::` would expose us beyond loopback (that's
// Mode B, opt-in via `--bind 0.0.0.0`/`::`). So we return two hosts and let
// the caller open one listener each, degrading gracefully when a family is
// absent (e.g. IPv6-disabled box → `::1` bind fails, `127.0.0.1` still up).
//
// Any explicit non-loopback bind (`0.0.0.0`, `::`, a specific NIC address)
// is passed through unchanged — the operator asked for exactly that.
export function resolveBindHosts(bind: string): string[] {
  const b = bind.trim();
  const loopbackAliases = new Set(["127.0.0.1", "::1", "localhost"]);
  if (loopbackAliases.has(b)) {
    return ["127.0.0.1", "::1"];
  }
  return [b];
}

export function parseArgs(argv: string[]): CliOptions {
  const program = new Command();
  program
    .name("loomscope-server")
    .description("Loomscope backend (Hono)")
    .option("-p, --port <port>", "port to listen on", "5174")
    .option("--bind <addr>", "bind address (127.0.0.1 by default; 0.0.0.0 = Mode B)", "127.0.0.1")
    .option(
      "--root <dir>",
      "override CC projects dir",
      path.join(os.homedir(), ".claude", "projects"),
    )
    .exitOverride();
  program.parse(argv, { from: "user" });
  const opts = program.opts();
  return {
    port: Number(opts.port),
    bind: String(opts.bind),
    rootDir: String(opts.rootDir ?? opts.root),
  };
}
