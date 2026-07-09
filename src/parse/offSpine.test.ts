// Off-spine branch marking (v2.8) — unit tests.
//
// markOffSpineBranches only reads `id` + `parentChatNodeId` and writes
// `offSpine`, so minimal partials cast to ChatNode suffice. The spine =
// ancestor chain of the LAST array element (chatNodes are appended in
// jsonl order → tail is newest).

import { describe, expect, it } from "vitest";

import type { ChatNode } from "@/data/types";
import { markOffSpineBranches } from "@/parse/jsonl";

const cn = (id: string, parent: string | null): ChatNode =>
  ({ id, parentChatNodeId: parent }) as unknown as ChatNode;

const offMap = (nodes: ChatNode[]): Record<string, boolean | undefined> =>
  Object.fromEntries(nodes.map((n) => [n.id, n.offSpine]));

describe("markOffSpineBranches", () => {
  it("marks nothing off-spine on a linear conversation", () => {
    const nodes = [cn("a", null), cn("b", "a"), cn("c", "b")];
    markOffSpineBranches(nodes);
    expect(nodes.every((n) => n.offSpine === false)).toBe(true);
  });

  it("folds a background-task branch that isn't the active tail", () => {
    // a → b ; b forks into { bg (background-task continuation), c } ;
    // the active tail is d (off c). bg is off-spine.
    const nodes = [
      cn("a", null),
      cn("b", "a"),
      cn("bg", "b"),
      cn("c", "b"),
      cn("d", "c"), // newest — defines the spine
    ];
    markOffSpineBranches(nodes);
    expect(offMap(nodes)).toEqual({
      a: false,
      b: false,
      bg: true,
      c: false,
      d: false,
    });
  });

  it("folds the WHOLE off-spine subtree, not just its head", () => {
    const nodes = [
      cn("a", null),
      cn("b", "a"),
      cn("x1", "b"), // abandoned branch head
      cn("x2", "x1"), // its child — also off-spine
      cn("c", "b"),
      cn("d", "c"), // newest
    ];
    markOffSpineBranches(nodes);
    expect(offMap(nodes)).toEqual({
      a: false,
      b: false,
      x1: true,
      x2: true,
      c: false,
      d: false,
    });
  });

  it("demotes the non-active sibling of a rewrite/edit fork", () => {
    // b has two children: c1 (abandoned) and c2 (active = newest tail).
    // Per the confirmed rule, the non-active branch demotes too.
    const nodes = [cn("a", null), cn("b", "a"), cn("c1", "b"), cn("c2", "b")];
    markOffSpineBranches(nodes);
    expect(offMap(nodes)).toEqual({
      a: false,
      b: false,
      c1: true,
      c2: false,
    });
  });

  it("is authoritative — clears a stale offSpine=true on a now-on-spine node", () => {
    const nodes = [cn("a", null), cn("b", "a")];
    nodes[1].offSpine = true; // stale (e.g. reused cached object)
    markOffSpineBranches(nodes);
    expect(nodes[1].offSpine).toBe(false);
  });

  it("no-ops on empty input", () => {
    const nodes: ChatNode[] = [];
    expect(() => markOffSpineBranches(nodes)).not.toThrow();
  });

  it("is cycle-safe against a malformed parentChatNodeId loop", () => {
    const nodes = [cn("a", "b"), cn("b", "a")];
    expect(() => markOffSpineBranches(nodes)).not.toThrow();
  });
});
