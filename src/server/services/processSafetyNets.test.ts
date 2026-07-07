// Global process safety nets — unit tests.
//
// We install onto an injected EventEmitter (never the real `process`)
// so the test runner's own rejection handling is untouched and no
// listeners leak across the suite.

import { EventEmitter } from "node:events";

import { describe, expect, it, vi } from "vitest";

import { installProcessSafetyNets } from "@/server/services/processSafetyNets";

describe("installProcessSafetyNets", () => {
  it("logs and stays alive on unhandledRejection (never re-throws)", () => {
    const target = new EventEmitter();
    const log = vi.fn();
    installProcessSafetyNets({ target, log });

    const reason = new Error("stray rejection");
    expect(() => target.emit("unhandledRejection", reason)).not.toThrow();
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0][0]).toContain("unhandledRejection");
    expect(log.mock.calls[0][1]).toBe(reason);
  });

  it("logs and stays alive on uncaughtException (never re-throws)", () => {
    const target = new EventEmitter();
    const log = vi.fn();
    installProcessSafetyNets({ target, log });

    const err = new Error("boom");
    expect(() => target.emit("uncaughtException", err)).not.toThrow();
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0][0]).toContain("uncaughtException");
    expect(log.mock.calls[0][1]).toBe(err);
  });

  it("registers exactly one listener per event on the target", () => {
    const target = new EventEmitter();
    installProcessSafetyNets({ target, log: () => {} });
    expect(target.listenerCount("unhandledRejection")).toBe(1);
    expect(target.listenerCount("uncaughtException")).toBe(1);
  });
});
