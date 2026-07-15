// Hermetic unit tests for the CC hook shim installer. Everything is
// pinned to a throwaway HOME under the OS tmp dir so nothing touches a
// real ~/.loomscope. os.homedir() honours $HOME on POSIX (verified),
// so overriding process.env.HOME reroutes hookScriptPath() cleanly.

import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  HOOK_SCRIPT_BODY,
  HOOK_SCRIPT_MARKER,
  hookScriptPath,
  installHookScript,
} from "@/server/services/hookScript";

let tmpHome: string;
let savedHome: string | undefined;
let savedUserProfile: string | undefined;

beforeEach(async () => {
  tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), "loomscope-hookscript-"));
  savedHome = process.env.HOME;
  savedUserProfile = process.env.USERPROFILE;
  process.env.HOME = tmpHome;
  // Some platforms (Windows) resolve homedir from USERPROFILE.
  process.env.USERPROFILE = tmpHome;
});

afterEach(async () => {
  if (savedHome === undefined) delete process.env.HOME;
  else process.env.HOME = savedHome;
  if (savedUserProfile === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = savedUserProfile;
  await fs.rm(tmpHome, { recursive: true, force: true });
});

describe("HOOK_SCRIPT_BODY", () => {
  it("is a POSIX-sh script with the expected structure", () => {
    expect(HOOK_SCRIPT_BODY.startsWith("#!/bin/sh")).toBe(true);
    expect(HOOK_SCRIPT_BODY).toContain("LOOMSCOPE_HOOK_PORT");
    // PreToolUse blocking-relay branch.
    expect(HOOK_SCRIPT_BODY).toContain('if [ "$EVENT" = "PreToolUse" ]');
    // Always exits 0 so a down Loomscope never surfaces a hook error.
    expect(HOOK_SCRIPT_BODY.trimEnd().endsWith("exit 0")).toBe(true);
  });
});

describe("hookScriptPath", () => {
  it("resolves under the (overridden) home dir at .loomscope/hook.sh", () => {
    const p = hookScriptPath();
    expect(p).toContain(HOOK_SCRIPT_MARKER);
    expect(p).toBe(path.join(tmpHome, ".loomscope", "hook.sh"));
  });
});

describe("installHookScript", () => {
  it("writes an executable file whose contents === HOOK_SCRIPT_BODY", async () => {
    const written = await installHookScript();
    expect(written).toBe(hookScriptPath());

    const contents = await fs.readFile(written, "utf8");
    expect(contents).toBe(HOOK_SCRIPT_BODY);

    const st = await fs.stat(written);
    // Executable by at least one class (owner/group/other).
    expect(st.mode & 0o111).not.toBe(0);
  });

  it("is idempotent — two calls leave a single valid executable file", async () => {
    const first = await installHookScript();
    const second = await installHookScript();
    expect(second).toBe(first);

    const contents = await fs.readFile(second, "utf8");
    expect(contents).toBe(HOOK_SCRIPT_BODY);
    const st = await fs.stat(second);
    expect(st.mode & 0o111).not.toBe(0);

    // Only the one hook.sh exists in the dir.
    const dir = path.dirname(second);
    const entries = await fs.readdir(dir);
    expect(entries).toEqual(["hook.sh"]);
  });
});
