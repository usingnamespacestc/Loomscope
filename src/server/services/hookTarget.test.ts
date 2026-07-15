// Hermetic unit tests for the CC hook target resolver + auto-aligner.
// Everything is pinned to a throwaway HOME under the OS tmp dir so
// nothing touches a real ~/.loomscope/hook-port. os.homedir() honours
// $HOME on POSIX, so overriding process.env.HOME reroutes
// hookPortFilePath() cleanly (same trick as hookScript.test.ts).

import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  DEFAULT_HOOK_PORT,
  alignHookPort,
  hookPortFilePath,
  readHookPortTarget,
  writeHookPortTarget,
} from "@/server/services/hookTarget";

let tmpHome: string;
let savedHome: string | undefined;
let savedUserProfile: string | undefined;

beforeEach(async () => {
  tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), "loomscope-hooktarget-"));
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

describe("readHookPortTarget / writeHookPortTarget", () => {
  it("round-trips a written port", async () => {
    await writeHookPortTarget(5199);
    expect(await readHookPortTarget()).toBe(5199);
    // Persisted under the (overridden) home dir at .loomscope/hook-port.
    expect(hookPortFilePath()).toBe(
      path.join(tmpHome, ".loomscope", "hook-port"),
    );
  });

  it("returns null when the file is absent", async () => {
    expect(await readHookPortTarget()).toBeNull();
  });

  it("returns null on garbage / out-of-range contents", async () => {
    const p = hookPortFilePath();
    await fs.mkdir(path.dirname(p), { recursive: true });
    for (const bad of ["not-a-number", "", "0", "70000", "-5", "12.5"]) {
      await fs.writeFile(p, bad);
      expect(await readHookPortTarget()).toBeNull();
    }
  });
});

describe("alignHookPort", () => {
  const read = () => readHookPortTarget();

  it("(a) target === myPort → file unchanged", async () => {
    await writeHookPortTarget(5180);
    // isLive should never be consulted, but assert file stays put.
    await alignHookPort(5180, { isLive: async () => true });
    expect(await read()).toBe(5180);
  });

  it("(b) target is another LIVE port → left as-is (respects live)", async () => {
    await writeHookPortTarget(5180);
    await alignHookPort(5181, { isLive: async () => true });
    expect(await read()).toBe(5180);
  });

  it("(c) target is another STALE (dead) port → claims myPort", async () => {
    await writeHookPortTarget(5180);
    await alignHookPort(5181, { isLive: async () => false });
    expect(await read()).toBe(5181);
  });

  it("(d) target unset → claims myPort", async () => {
    // No file written; isLive never consulted for a null target.
    await alignHookPort(5181, {
      isLive: async () => {
        throw new Error("should not probe for an unset target");
      },
    });
    expect(await read()).toBe(5181);
  });

  it("only probes the CURRENT target, and DEFAULT_HOOK_PORT is 5180", async () => {
    expect(DEFAULT_HOOK_PORT).toBe(5180);
    await writeHookPortTarget(6000);
    const probed: number[] = [];
    await alignHookPort(5181, {
      isLive: async (p) => {
        probed.push(p);
        return false;
      },
    });
    expect(probed).toEqual([6000]);
    expect(await read()).toBe(5181);
  });
});
