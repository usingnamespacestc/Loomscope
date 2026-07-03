// Unit tests for the WorkFlow builder primitives (previously only
// covered indirectly through jsonl.test.ts end-to-end fixtures).
import { describe, expect, it } from "vitest";

import type { RawRecord } from "@/parse/raw-record";
import {
  buildMergedLlmCall,
  buildWorkflow,
  groupAssistantsByMessageId,
} from "@/parse/workflow-builder";

function asst(uuid: string, messageId: string | null, text: string): RawRecord {
  return {
    type: "assistant",
    uuid,
    message: {
      role: "assistant",
      ...(messageId ? { id: messageId } : {}),
      content: [{ type: "text", text }],
    } as RawRecord["message"],
  };
}

describe("groupAssistantsByMessageId", () => {
  it("coalesces consecutive assistant records sharing a message.id", () => {
    const groups = groupAssistantsByMessageId([
      asst("a1", "m1", "part 1"),
      asst("a2", "m1", "part 2"),
      asst("a3", "m2", "other"),
    ]);
    expect(groups).toHaveLength(2);
    expect(groups[0].group.map((r) => r.uuid)).toEqual(["a1", "a2"]);
    expect(groups[1].group.map((r) => r.uuid)).toEqual(["a3"]);
  });

  it("treats records without a message.id as singleton groups", () => {
    const groups = groupAssistantsByMessageId([
      asst("a1", null, "x"),
      asst("a2", null, "y"),
    ]);
    expect(groups).toHaveLength(2);
    expect(groups.every((g) => g.messageId === null)).toBe(true);
  });

  it("skips non-assistant records", () => {
    const groups = groupAssistantsByMessageId([
      { type: "user", uuid: "u1" },
      asst("a1", "m1", "hi"),
    ]);
    expect(groups).toHaveLength(1);
    expect(groups[0].group[0].uuid).toBe("a1");
  });
});

describe("buildMergedLlmCall", () => {
  it("throws on empty input", () => {
    expect(() => buildMergedLlmCall([])).toThrow();
  });

  it("merges text from every record in the group into one llm_call", () => {
    const node = buildMergedLlmCall([
      asst("a1", "m1", "hello "),
      asst("a2", "m1", "world"),
    ]);
    expect(node.kind).toBe("llm_call");
    expect(node.text).toBe("hello world");
  });
});

describe("buildWorkflow", () => {
  it("returns an empty workflow for no records", () => {
    const wf = buildWorkflow([]);
    expect(wf.nodes).toEqual([]);
    expect(wf.edges).toEqual([]);
  });

  it("emits a single llm_call node for one assistant turn", () => {
    const wf = buildWorkflow([asst("a1", "m1", "answer")]);
    const llms = wf.nodes.filter((n) => n.kind === "llm_call");
    expect(llms).toHaveLength(1);
  });

  // v2.7 regression: llm → tool → next-llm must stay connected. The
  // follow-up round's parentUuid points at the TOOL_RESULT user record,
  // which is not a WorkNode; without remapping to the tool_call node the
  // continuation edge dangled and the next round rendered orphaned
  // (reported as two sub-agent rounds looking "parallel / unconnected").
  // 中: llm→工具→下一轮 llm 必须连着;continuation 边起点从 tool_result
  // 记录 remap 到 tool_call 节点,否则下一轮孤立。
  it("connects a follow-up round via the tool_call node (not a dangling tool_result uuid)", () => {
    const round1 = {
      type: "assistant",
      uuid: "a1",
      message: {
        role: "assistant",
        id: "m1",
        content: [
          { type: "text", text: "let me check" },
          { type: "tool_use", id: "tu1", name: "Bash", input: { command: "ls" } },
        ],
      },
    } as unknown as RawRecord;
    const toolResult = {
      type: "user",
      uuid: "r1",
      parentUuid: "a1",
      message: {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "tu1", content: "ok" }],
      },
    } as unknown as RawRecord;
    const round2 = {
      type: "assistant",
      uuid: "a2",
      parentUuid: "r1", // ← points at the tool_result user record
      message: { role: "assistant", id: "m2", content: [{ type: "text", text: "done" }] },
    } as unknown as RawRecord;

    const wf = buildWorkflow([round1, toolResult, round2]);
    // spawn edge a1 → tu1, continuation edge tu1 → a2.
    const cont = wf.edges.find((e) => e.kind === "continuation" && e.to === "a2");
    expect(cont).toBeDefined();
    // The critical assertion: source is the tool_call node id, NOT the
    // tool_result record uuid "r1" (which would dangle).
    expect(cont!.from).toBe("tu1");
    expect(cont!.from).not.toBe("r1");
    // And tu1 is a real node.
    expect(wf.nodes.some((n) => n.id === "tu1")).toBe(true);
  });
});
