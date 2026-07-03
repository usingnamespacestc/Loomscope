// Raw record types as seen on disk. Open schema: unknown fields pass through
// unchanged (see docs/design-data-model.md "开放式 schema").

export interface InnerThinkingBlock {
  type: "thinking";
  thinking: string;
  signature?: string;
}

export interface InnerTextBlock {
  type: "text";
  text: string;
}

export interface InnerToolUseBlock {
  type: "tool_use";
  id: string;
  name: string;
  input?: unknown;
  caller?: { type?: string };
}

export interface InnerToolResultBlock {
  type: "tool_result";
  tool_use_id: string;
  content?: unknown;
  is_error?: boolean;
}

export interface InnerImageBlock {
  type: "image";
  [key: string]: unknown;
}

export interface InnerToolReferenceBlock {
  type: "tool_reference";
  [key: string]: unknown;
}

export type InnerBlock =
  | InnerThinkingBlock
  | InnerTextBlock
  | InnerToolUseBlock
  | InnerToolResultBlock
  | InnerImageBlock
  | InnerToolReferenceBlock
  | { type: string; [key: string]: unknown };

export interface RawMessage {
  role?: "user" | "assistant" | "system";
  content?: string | InnerBlock[];
  model?: string;
  id?: string;
  type?: string;
  stop_reason?: string;
  stop_sequence?: string | null;
  usage?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface RawRecord {
  type: string;
  uuid?: string;
  parentUuid?: string | null;
  logicalParentUuid?: string | null;
  promptId?: string;
  requestId?: string;
  sessionId?: string;
  cwd?: string;
  gitBranch?: string;
  timestamp?: string;
  isMeta?: boolean;
  isVisibleInTranscriptOnly?: boolean;
  isSidechain?: boolean;
  isCompactSummary?: boolean;
  compactMetadata?: {
    trigger?: "auto" | "manual" | string;
    preTokens?: number;
    preCompactDiscoveredTools?: unknown;
    [key: string]: unknown;
  };
  message?: RawMessage;
  toolUseResult?: unknown;
  sourceToolUseID?: string;
  sourceToolAssistantUUID?: string;
  // system records
  subtype?: string;
  content?: unknown;
  // attachment records
  attachment?: { type?: string; [key: string]: unknown };
  // permission-mode records
  permissionMode?: string;
  // file-history-snapshot
  snapshot?: unknown;
  durationMs?: number;
  // v0.8 fork tracking — CC `/branch` writes this on every record
  // copied into the new fork session (sessionId + messageUuid identify
  // the source record across the original session). CC itself never
  // reads the field; Loomscope uses it to merge the fork session jsonl
  // back into the original ChatFlow.
  forkedFrom?: { sessionId: string; messageUuid: string };
  // v0.8 custom title — emitted as a top-level record by CC `/branch`
  // (single record per fork session, type === "custom-title").
  customTitle?: string;
  // Kitchen sink — open schema.
  [key: string]: unknown;
}

// Parse one JSONL line. Returns null on parse failure (caller decides to log).
export function parseLine(line: string): RawRecord | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed) as RawRecord;
    if (!parsed || typeof parsed !== "object" || typeof parsed.type !== "string") {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

// True if this record carries a tool_result (record-level signal).
export function isToolResultRecord(r: RawRecord): boolean {
  if (r.type !== "user") return false;
  // Legacy CC wrote a structured top-level `toolUseResult`; NEWER CC
  // records carry ONLY the inner tool_result content block, with no
  // top-level field (confirmed 2026-07 on sub-agent traces: 31/31
  // tool_results had no `toolUseResult`). Accept either shape.
  //
  // Missing the newer form silently treated tool_results as ordinary
  // user turns, which:
  //   • orphaned continuation edges — llm → tool → next-llm broke, so a
  //     follow-up round rendered disconnected (looked "parallel");
  //   • made applyRawRecord optimistically render tool_results as chat
  //     bubbles that flash then vanish (the "delta doesn't converge /
  //     final reply never shows" report);
  //   • let a tool_result be picked as a bucket's root user record.
  // 中: 老版有顶层 toolUseResult,新版只有 content 里的 tool_result
  // block(实测 31/31 无顶层字段)。两种都认;漏认会导致边悬空、
  // tool_result 被乐观渲染成闪现气泡、以及被误选为 bucket 根记录。
  if (r.toolUseResult != null) return true;
  return extractToolResultBlock(r) != null;
}

// Extract the inner tool_result block from a user record's message.content.
export function extractToolResultBlock(r: RawRecord): InnerToolResultBlock | null {
  const content = r.message?.content;
  if (!Array.isArray(content)) return null;
  for (const b of content) {
    if (b && (b as { type?: string }).type === "tool_result") {
      return b as InnerToolResultBlock;
    }
  }
  return null;
}

export function blocksOf(r: RawRecord): InnerBlock[] {
  const c = r.message?.content;
  return Array.isArray(c) ? c : [];
}
