// Top-level parser: JSONL bytes → ChatFlow.
//
// Two entry points:
//   parseJsonlText(text, paths) — sync, suitable for fixtures and small files
//   parseJsonlFile(path)        — async, streams the file via readline
//
// Algorithm (docs/design-data-model.md "解析算法"):
//   pass 1: index records (uuid → light summary; pair compact_boundary with
//           its isCompactSummary user record; collect ScheduleWakeup tool_use
//           ids by uuid for trigger source lookup).
//   pass 2: bucket records by promptId; skip records w/o promptId into orphans
//           or flowEvents according to type.
//   pass 3: per bucket, build a ChatNode (pick rootUserUuid + WorkFlow).
//   pass 4: link parentChatNodeId by walking parentUuid back across non-prompt
//           records; attach awaySummary / scheduledFire metadata.

import * as fs from "node:fs";
import * as path from "node:path";
import * as readline from "node:readline";

import type {
  AttachmentNode,
  ChatFlow,
  ChatNode,
  ChatNodeMeta,
  ChatNodeUserMessage,
  FileHistorySnapshot,
  FlowEvent,
  OrphanRecord,
  SlashCommandInfo,
  SystemEventInfo,
} from "@/data/types";
import {
  blocksOf,
  extractToolResultBlock,
  isToolResultRecord,
  parseLine,
  type RawRecord,
} from "@/parse/raw-record";
import { computeWorkflowSummary } from "@/parse/workflow-summary";
import { buildWorkflow } from "@/parse/workflow-builder";
import { detectGitCommits } from "@/parse/gitCommits";

// Records flagged with these are dropped from the canvas data model entirely.
const SKIP_TYPES = new Set([
  "last-prompt", // metadata snapshot
  "messages_changed",
  "system_changed",
  "queue-operation", // timing detail; not on v0 canvas
  // v0.8: hoisted to chatFlow.customTitle in the first-pass scan above;
  // skip the bucketing step so it doesn't end up as an orphan.
  "custom-title",
  // v∞.1 (SDK probe): SDK-spawned sessions emit `ai-title` records
  // with auto-generated titles. Hoisted to customTitle in the same
  // first-pass scan when no explicit title exists.
  "ai-title",
]);

interface IndexedRecord {
  uuid: string;
  parentUuid: string | null;
  logicalParentUuid?: string | null;
  type: string;
  subtype?: string;
  promptId?: string;
  isCompactSummary?: boolean;
  timestamp?: string;
}

interface PromptBucket {
  promptId: string;
  records: RawRecord[];
}

export interface ParseResult {
  chatFlow: ChatFlow;
  // Per-line parse failures, kept for debugging.
  parseFailures: number;
}

export interface ParseOptions {
  // Strip the trailing `.jsonl` from `mainJsonlPath` to derive the sidecar
  // dir. Override only if you have a non-standard layout.
  sidecarDir?: string;
}

// ─── Public API ──────────────────────────────────────────────────────────────

export function parseJsonlText(
  text: string,
  mainJsonlPath: string,
  options: ParseOptions = {},
): ParseResult {
  const records: RawRecord[] = [];
  let parseFailures = 0;
  // Split on \n preserves blank trailing line; parseLine guards.
  for (const line of text.split(/\r?\n/)) {
    if (!line) continue;
    const r = parseLine(line);
    if (r) records.push(r);
    else parseFailures += 1;
  }
  const chatFlow = buildChatFlow(records, mainJsonlPath, options);
  return { chatFlow, parseFailures };
}

export async function parseJsonlFile(
  jsonlPath: string,
  options: ParseOptions = {},
): Promise<ParseResult> {
  const { records, parseFailures } = await readRecordsFromFile(jsonlPath);
  const chatFlow = buildChatFlow(records, jsonlPath, options);
  return { chatFlow, parseFailures };
}

/**
 * EN (v2.1 PR D4 stretch): per-member incremental record-read state.
 * Same shape as `IncrementalParseState` but without the chatFlow
 * payload — multi-jsonl fork closure callers only want records[]
 * for the merge step; they run buildChatFlow once on the dedup'd
 * stream, not per-member.
 *
 * 中: fork closure 多 jsonl 增量读时每个成员的状态。和
 * IncrementalParseState 同形但不带 chatFlow（merge 路径里 buildChatFlow
 * 在合并后只跑一次，per-member 不需要 chatflow 结果）。
 */
export interface RecordsOnlyIncrementalState {
  records: RawRecord[];
  parseFailures: number;
  byteSize: number;
  mtimeMs: number;
  /** #4b: trailing partial line as RAW BYTES (no `\n` yet). Kept as a
   * Buffer — not a string — because the tear can land mid-multibyte
   * UTF-8 character; decoding happens only on complete lines.
   * 中: 尾部残行按原始字节存(撕裂点可能在多字节字符中间,不能过
   * string);只有完整行才解码。 */
  pendingBytes: Buffer;
}

/**
 * EN (v2.1 PR D4 stretch): tail-read a jsonl using a previous state
 * snapshot. Identical semantics to `parseJsonlFileIncremental`'s
 * incremental branch but returns only records (no chatFlow build).
 * Falls back to full read on shrunk/missing-state cases.
 *
 * 中: 增量只读 records，不 build chatFlow。多 jsonl merge 路径用。
 */
export async function readRecordsIncremental(
  jsonlPath: string,
  prevState: RecordsOnlyIncrementalState | undefined,
): Promise<{
  records: RawRecord[];
  state: RecordsOnlyIncrementalState;
  usedIncremental: boolean;
}> {
  const stat = await fs.promises.stat(jsonlPath);
  const curSize = stat.size;
  const curMtime = stat.mtimeMs;
  const canIncremental =
    !!prevState &&
    prevState.byteSize <= curSize &&
    // #4a: same byteSize but changed mtime = an in-place rewrite to the
    // SAME length. The append path would find no new bytes and hand back
    // the stale cached records — force a full reparse instead.
    !(prevState.byteSize === curSize && prevState.mtimeMs !== curMtime);

  if (!canIncremental) {
    // #4b: full read goes through the byte-accurate streamer too, so a
    // torn tail (no trailing `\n` at snapshot time) lands in
    // pendingBytes instead of being consumed as one corrupt "line" —
    // readline would emit the fragment as complete, fail the parse,
    // and the record would be lost forever once byteSize moved past it.
    // 中: 全量路径也走字节切行,撕裂尾行进 pendingBytes 而不是被当成
    // 坏行吞掉。
    const full = await readAllByteAccurate(jsonlPath, curSize);
    return {
      records: full.records,
      state: {
        records: full.records,
        parseFailures: full.parseFailures,
        byteSize: curSize,
        mtimeMs: curMtime,
        pendingBytes: full.pendingBytes,
      },
      usedIncremental: false,
    };
  }
  const records = prevState!.records.slice();
  let parseFailures = prevState!.parseFailures;
  let pendingBytes = prevState!.pendingBytes;
  if (prevState!.byteSize < curSize) {
    try {
      pendingBytes = await streamLinesByteAccurate(
        jsonlPath,
        prevState!.byteSize,
        curSize,
        pendingBytes,
        (line) => {
          const r = parseLine(line);
          if (r) records.push(r);
          else parseFailures += 1;
        },
      );
    } catch {
      // Read race / permission flap — full reparse rather than poison.
      // 中: 读取过程中失败 → 退回全量，不污染 state。
      const full = await readAllByteAccurate(jsonlPath, curSize);
      return {
        records: full.records,
        state: {
          records: full.records,
          parseFailures: full.parseFailures,
          byteSize: curSize,
          mtimeMs: curMtime,
          pendingBytes: full.pendingBytes,
        },
        usedIncremental: false,
      };
    }
  }
  return {
    records,
    state: {
      records,
      parseFailures,
      byteSize: curSize,
      mtimeMs: curMtime,
      pendingBytes,
    },
    usedIncremental: true,
  };
}

// Internal helper: stream a jsonl and parse each line. Used by both
// `parseJsonlFile` (full read) and `parseJsonlFileIncremental` (full
// fallback path). Memory-friendly via readline — never buffers the
// whole file as a single string.
async function readRecordsFromFile(
  jsonlPath: string,
): Promise<{ records: RawRecord[]; parseFailures: number }> {
  const records: RawRecord[] = [];
  let parseFailures = 0;
  const stream = fs.createReadStream(jsonlPath, { encoding: "utf8" });
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line) continue;
    const r = parseLine(line);
    if (r) records.push(r);
    else parseFailures += 1;
  }
  return { records, parseFailures };
}

const EMPTY_PENDING = Buffer.alloc(0);

// #4b: byte-accurate line streamer shared by every read path that
// carries continuation state. Reads `[start, endExclusive)` as RAW
// BYTES, splits on the newline byte (0x0A) and only THEN decodes each
// complete line as UTF-8 — a complete jsonl line is always a complete
// UTF-8 byte sequence, so per-line decoding can never tear a
// character.
//
// Why not `createReadStream({ encoding: "utf8", start })`: resuming a
// DECODED stream at a byte offset loses data whenever the previous
// read ended mid-multibyte-character. Node's StringDecoder buffers the
// incomplete trailing bytes and never emits them as string output, but
// they ARE counted in the byte offset we persist — so the next read
// starts past them, the character is gone, and the whole JSON line is
// silently corrupted (one `parseFailures++`, record lost forever).
//
// The explicit `endExclusive` bound (from the caller's `fs.stat`)
// also closes a stat/read race: without it, a write landing between
// the stat and the read-to-EOF would be consumed now AND re-read on
// the next incremental call → duplicate records.
//
// Returns the trailing partial line (bytes after the last `\n`) to be
// re-prepended verbatim on the next call.
//
// 中(#4b): 续读必须按字节切行、整行再解码。utf8 流在多字节字符中间
// 断点续读时,StringDecoder 吞掉的半个字符已计入 byteSize 却从未输出,
// 下次从它之后开始读 → 整行 JSON 永久损坏。残行以原始字节保存,下次
// 原样拼回;endExclusive 精确限界消掉 stat 与读取之间的增长竞态。
async function streamLinesByteAccurate(
  jsonlPath: string,
  start: number,
  endExclusive: number,
  prevPending: Buffer,
  onLine: (line: string) => void,
): Promise<Buffer> {
  let pending = prevPending;
  if (endExclusive > start) {
    const stream = fs.createReadStream(jsonlPath, {
      start,
      end: endExclusive - 1, // createReadStream's `end` is inclusive
    });
    for await (const chunk of stream) {
      const buf = chunk as Buffer;
      pending = pending.length > 0 ? Buffer.concat([pending, buf]) : buf;
      let nl = pending.indexOf(0x0a);
      while (nl >= 0) {
        let end = nl;
        // Tolerate CRLF the same way readline's crlfDelay does.
        // 中: 兼容 CRLF,对齐 readline crlfDelay 的行为。
        if (end > 0 && pending[end - 1] === 0x0d) end -= 1;
        if (end > 0) onLine(pending.subarray(0, end).toString("utf8"));
        pending = pending.subarray(nl + 1);
        nl = pending.indexOf(0x0a);
      }
    }
  }
  // Copy the leftover out of the last (chunk-sized) buffer so callers
  // stashing it long-term don't pin the whole 64KB chunk in memory.
  // 中: 把残行从大 chunk buffer 里拷出来,避免 stash 长期钉住整块内存。
  return pending.length > 0 ? Buffer.from(pending) : EMPTY_PENDING;
}

// #4b: full byte-accurate read shared by the stateful entry points'
// full-parse branches (first visit / shrink / #4a rewrite / error
// fallback). A torn tail at snapshot time lands in pendingBytes
// instead of being consumed as one corrupt "line".
// 中: 有状态入口的全量分支共用;撕裂尾行落进 pendingBytes。
async function readAllByteAccurate(
  jsonlPath: string,
  endExclusive: number,
): Promise<{
  records: RawRecord[];
  parseFailures: number;
  pendingBytes: Buffer;
}> {
  const records: RawRecord[] = [];
  let parseFailures = 0;
  const pendingBytes = await streamLinesByteAccurate(
    jsonlPath,
    0,
    endExclusive,
    EMPTY_PENDING,
    (line) => {
      const r = parseLine(line);
      if (r) records.push(r);
      else parseFailures += 1;
    },
  );
  return { records, parseFailures, pendingBytes };
}

// ─── Incremental parse (v0.10 收尾 / v0.11 prep) ──────────────────────
//
// Live-tail SSE invalidates currently force a full reparse on every
// jsonl change — fine at 25 MB / ~340 ms but painful past 200 MB. The
// incremental entry lets a caller hand back the previous parse state
// (records[] + last byteSize + mtime) so we only read [byteSize, EOF)
// and append the new records before re-running buildChatFlow. ChatFlow
// build is byte-equivalent to a full reparse: buildChatFlow is a pure
// function of records[].
//
// Fallbacks (caller transparent — `usedIncremental` flag reports which
// path ran):
//   - prevState undefined → full parse (first visit / cache eviction)
//   - file shrunk (curSize < prevState.byteSize) → full parse
//     (truncation / rewrite — incremental would diverge from truth)
//   - any read error inside the tail stream → full parse
//
// Fork closure changes (a new fork sibling appears, an ancestor jsonl
// gets a record) are NOT handled here — the caller (chatFlowCache /
// sessions.ts) gates incremental on closure.length ≤ 1. Multi-jsonl
// merge with uuid-dedup is a different beast and stays full-reparse
// until the v∞.3 fork composer ships and we revisit.
//
// Partial-line tail: chokidar's `awaitWriteFinish: 80 ms` makes mid-
// flush reads rare, but the format isn't bounded. If the trailing
// bytes don't end with `\n`, we save them — as RAW BYTES, see #4b in
// `streamLinesByteAccurate` — in `pendingBytes` and re-prepend on the
// next incremental call. A torn write that completes mid-record (even
// mid-multibyte-character) between snapshots survives intact.
//
// 中: 增量 parse 入口。state 含 records[] / byteSize / mtimeMs /
// pendingBytes（尾部不带 \n 的残片,原始字节 — #4b 撕裂点可能落在
// 多字节字符中间,不能存成 string）。文件长大 → 只读尾部新 bytes
// 拼老 records 再 build；文件缩短 / 首次访问 / fork closure>1 → fallback
// 全量。chokidar 80ms awaitWriteFinish 已大幅降低撕裂写入概率，
// pendingBytes 兜底其余情况。

export interface IncrementalParseState {
  /** Records seen so far across all parse passes. */
  records: RawRecord[];
  /** Cumulative parseLine failures. */
  parseFailures: number;
  /** File size in bytes when this state was last written. The next
   * incremental call reads `[byteSize, fs.stat.size)`. */
  byteSize: number;
  /** mtime when state was written — debug/sanity only; we trigger on
   * size growth, not mtime delta (writes that don't grow size aren't
   * meaningful for an append-only jsonl). */
  mtimeMs: number;
  /** Partial-line tail from a previous read (no `\n` yet), as RAW
   * BYTES — the tear can land mid-multibyte UTF-8 character, so this
   * must not round-trip through a string (#4b). Empty Buffer when the
   * file ended on a clean `\n`. */
  pendingBytes: Buffer;
  /** v0.10 收尾 / M2: most recent ChatFlow snapshot. Threaded back
   * to `buildChatFlow` as the `reuse` hint so unchanged buckets
   * skip the per-bucket WorkFlow build + summary recompute. Null
   * on the very first state (full parse path); always non-null on
   * subsequent incremental states. */
  chatFlow: ChatFlow | null;
}

export interface IncrementalParseResult {
  chatFlow: ChatFlow;
  parseFailures: number;
  /** Snapshot to feed back into the next call. */
  state: IncrementalParseState;
  /** True if we read [prevState.byteSize, curSize) only; false on full
   * reparse (no prevState / file shrunk / read error). Useful for
   * benchmarks + tests; not consumed by production callers. */
  usedIncremental: boolean;
}

export async function parseJsonlFileIncremental(
  jsonlPath: string,
  prevState: IncrementalParseState | undefined,
  options: ParseOptions = {},
): Promise<IncrementalParseResult> {
  const stat = await fs.promises.stat(jsonlPath);
  const curSize = stat.size;
  const curMtime = stat.mtimeMs;

  // Decide path: incremental requires a prevState whose recorded size
  // is no greater than current. Equal size means "no growth" — we
  // still re-build ChatFlow (cheap relative to file IO) so callers get
  // a fresh ChatFlow object even when nothing appended; the records
  // array reuses the prevState slice without re-reading the file.
  // #4a: but an equal byteSize with a CHANGED mtime is an in-place
  // rewrite (truncate + rewrite to the same length) — reusing the
  // cached records would be stale, so force a full reparse.
  const canIncremental =
    !!prevState &&
    prevState.byteSize <= curSize &&
    !(prevState.byteSize === curSize && prevState.mtimeMs !== curMtime);

  if (!canIncremental) {
    // #4b: byte-accurate full read — a torn tail lands in pendingBytes
    // instead of being consumed as one corrupt "line" (see
    // readAllByteAccurate).
    const full = await readAllByteAccurate(jsonlPath, curSize);
    const chatFlow = buildChatFlow(full.records, jsonlPath, options);
    return {
      chatFlow,
      parseFailures: full.parseFailures,
      state: {
        records: full.records,
        parseFailures: full.parseFailures,
        byteSize: curSize,
        mtimeMs: curMtime,
        pendingBytes: full.pendingBytes,
        chatFlow,
      },
      usedIncremental: false,
    };
  }

  // Incremental path. Copy records so we don't mutate the cached
  // state's array — callers keep stale snapshots around.
  const records = prevState!.records.slice();
  let parseFailures = prevState!.parseFailures;
  let pendingBytes = prevState!.pendingBytes;

  if (prevState!.byteSize < curSize) {
    try {
      pendingBytes = await streamLinesByteAccurate(
        jsonlPath,
        prevState!.byteSize,
        curSize,
        pendingBytes,
        (line) => {
          const r = parseLine(line);
          if (r) records.push(r);
          else parseFailures += 1;
        },
      );
    } catch {
      // File races (deletion mid-read, permission flap, etc.) — fall
      // back to a full parse rather than poisoning the cache.
      const full = await readAllByteAccurate(jsonlPath, curSize);
      const chatFlow = buildChatFlow(full.records, jsonlPath, options);
      return {
        chatFlow,
        parseFailures: full.parseFailures,
        state: {
          records: full.records,
          parseFailures: full.parseFailures,
          byteSize: curSize,
          mtimeMs: curMtime,
          pendingBytes: full.pendingBytes,
          chatFlow,
        },
        usedIncremental: false,
      };
    }
  }

  // M2: thread prev ChatFlow + the record-count it was built against
  // into buildChatFlow so unchanged buckets skip rebuild. The slice
  // index is the prev state's `records.length` BEFORE we appended new
  // tail records — call it `prevRecordCount`.
  const prevRecordCount = prevState!.records.length;
  const reuseHint =
    prevState!.chatFlow != null
      ? { prevChatFlow: prevState!.chatFlow, prevRecordCount }
      : undefined;
  const chatFlow = buildChatFlow(records, jsonlPath, options, reuseHint);
  return {
    chatFlow,
    parseFailures,
    state: {
      records,
      parseFailures,
      byteSize: curSize,
      mtimeMs: curMtime,
      pendingBytes,
      chatFlow,
    },
    usedIncremental: true,
  };
}

// ─── Core builder ────────────────────────────────────────────────────────────

// EN (v0.10 收尾 / M2): optional reuse hint for incremental rebuilds.
// `prevChatFlow` carries the most recent ChatFlow snapshot from a
// successful build; `prevRecordCount` is the number of records that
// went into that snapshot. A buckets's `buildChatNode` (the
// expensive per-bucket call: WorkFlow construction + summary
// computation) is skipped iff:
//   1. Its promptId already has a cached ChatNode in `prevChatFlow`,
//      AND
//   2. None of `records.slice(prevRecordCount)` resolved to that
//      promptId — i.e. the bucket got no new records this round.
//
// Pass 1 (indexRecords), Pass 2 (bucketing), Pass 4
// (linkChatNodeParents), and post-process all still walk the full
// list — they're O(N) and cheap (~50 ms on 100 MB). The dominant
// cost (per-bucket WorkFlow build + summary) becomes O(dirty), and
// dirty is typically 1-2 buckets per SSE-driven append.
//
// 中: 给 buildChatFlow 提供"复用旧 ChatNode"的开关。pass1/2/4 仍然
// 全表扫（每条 ~50 ms 不痛）；省的是逐 bucket 的 WorkFlow 构建 +
// summary，N=1500 砍到 N=1-2，对应大 session 的 live refresh 从
// ~500 ms 降到 ~100 ms 量级。
export interface BuildChatFlowReuseHint {
  prevChatFlow: ChatFlow;
  /** EN: total record count of the prev build, used to identify the
   *  new-records tail via `records.slice(prevRecordCount)`. Valid
   *  when records are append-only (closure ≤ 1 path).
   *  中: 上次构建用的 records 总数；当 records 是纯追加序列（closure
   *  ≤ 1）时，切片就是 dirty bucket detection 所需的新记录。 */
  prevRecordCount: number;
  /** EN (v2.2 PR E3): explicit new-records list. When provided, dirty-
   *  bucket detection uses THIS instead of `records.slice(prevRecordCount)`.
   *  Required for the closure>1 path because the merged record stream
   *  isn't strictly append-only — new records from a non-last member
   *  land in the middle of the merged sequence, so slice(prevCount)
   *  misses them. The fork-closure loader collects per-member
   *  newRecords from `readRecordsIncremental` and passes them here
   *  directly.
   *
   *  中: PR E3 显式 newRecords。closure>1 合并流不严格追加（非末尾
   *  member 的新记录夹在中段），slice(prevCount) 抓不到，必须 caller
   *  把 newRecords 列表直接传进来。 */
  newRecords?: RawRecord[];
}

/**
 * v2.8: mark ChatNodes off the main conversation spine. The spine is
 * the ancestor chain (via parentChatNodeId) of the chronologically-last
 * ChatNode — chatNodes are appended in jsonl order, so the tail is the
 * newest. Every ChatNode NOT on that chain is a non-active branch: a
 * background-task continuation, an abandoned speculative fork, or a
 * non-active rewrite sibling. CC's parentUuid graph faithfully records
 * these as peer child-ChatNodes, so without marking them the canvas
 * renders them as sibling branches that "pop in" on the next full
 * relayout (classically when the user sends a message, whose new turn
 * becomes the second child of a turn a background task already
 * branched). Rule confirmed with the user 2026-07-08: non-active
 * branches ALL demote (incl. abandoned rewrite siblings).
 *
 * Mutates in place; authoritative overwrite (M2 may hand back reused
 * cached ChatNode objects carrying a stale flag — same reasoning as the
 * awaySummary reattach pass). The `!spine.has` guard also makes it
 * cycle-safe against a malformed parentChatNodeId loop.
 * 中: 标记非主线 ChatNode;主线=最新 ChatNode 的祖先链。见 ChatNode.offSpine。
 */
export function markOffSpineBranches(chatNodes: ChatNode[]): void {
  if (chatNodes.length === 0) return;
  const byId = new Map(chatNodes.map((c) => [c.id, c]));
  const spine = new Set<string>();
  let cursor: string | null = chatNodes[chatNodes.length - 1].id;
  while (cursor && !spine.has(cursor)) {
    spine.add(cursor);
    cursor = byId.get(cursor)?.parentChatNodeId ?? null;
  }
  for (const cn of chatNodes) {
    cn.offSpine = !spine.has(cn.id);
  }
}

export function buildChatFlow(
  records: RawRecord[],
  mainJsonlPath: string,
  options: ParseOptions = {},
  reuse?: BuildChatFlowReuseHint,
): ChatFlow {
  const sidecarDir =
    options.sidecarDir ??
    (mainJsonlPath.endsWith(".jsonl")
      ? mainJsonlPath.slice(0, -".jsonl".length)
      : path.join(path.dirname(mainJsonlPath), path.basename(mainJsonlPath, ".jsonl")));

  const indexByUuid = new Map<string, IndexedRecord>();
  // For pairing: compact_boundary uuid → boundary record; isCompactSummary
  // user records track via their parentUuid (= boundary uuid).
  const boundariesByUuid = new Map<string, RawRecord>();
  const awaySummaryByUuid = new Map<string, RawRecord>();
  const scheduledFireByUuid = new Map<string, RawRecord>();
  // ScheduleWakeup tool_use id → toolu_… (for triggerSource lookup later).
  const scheduleWakeupToolUseIds = new Set<string>();

  // First, gather session-level metadata + uuid index.
  let sessionId: string | undefined;
  let cwd: string | undefined;
  let gitBranch: string | undefined;
  let createdAt: string | undefined;
  let lastUpdatedAt: string | undefined;
  // v0.8: customTitle from `{type: "custom-title"}` records (CC `/branch`
  // appends one per fork session). First-write wins — multiple in one
  // file is malformed but we don't crash.
  let customTitle: string | undefined;

  for (const r of records) {
    if (r.uuid) {
      indexByUuid.set(r.uuid, {
        uuid: r.uuid,
        parentUuid: r.parentUuid ?? null,
        logicalParentUuid: r.logicalParentUuid ?? null,
        type: r.type,
        subtype: r.subtype,
        promptId: r.promptId,
        isCompactSummary: r.isCompactSummary,
        timestamp: r.timestamp,
      });
    }
    if (r.sessionId && !sessionId) sessionId = r.sessionId;
    if (r.cwd && !cwd) cwd = r.cwd;
    if (r.gitBranch && !gitBranch) gitBranch = r.gitBranch;
    if (r.timestamp) {
      if (!createdAt || r.timestamp < createdAt) createdAt = r.timestamp;
      if (!lastUpdatedAt || r.timestamp > lastUpdatedAt) lastUpdatedAt = r.timestamp;
    }
    if (r.type === "system") {
      if (r.subtype === "compact_boundary" && r.uuid) boundariesByUuid.set(r.uuid, r);
      else if (r.subtype === "away_summary" && r.uuid) awaySummaryByUuid.set(r.uuid, r);
      else if (r.subtype === "scheduled_task_fire" && r.uuid) scheduledFireByUuid.set(r.uuid, r);
    }
    if (r.type === "custom-title" && customTitle === undefined) {
      // CC `/branch` appends one custom-title record per fork session.
      // The field name is `customTitle` per design-data-model.md "Fork
      // 机制" §1 step 4. First-write wins; we don't crash on duplicates.
      const title = (r as { customTitle?: unknown }).customTitle;
      if (typeof title === "string" && title.length > 0) customTitle = title;
    }
    if (r.type === "ai-title" && customTitle === undefined) {
      // SDK-spawned (and CC's auto-naming) sessions emit `ai-title`
      // records with field `aiTitle` — auto-generated session title
      // distilled by CC after the first turn. We hoist it as
      // customTitle when no user-set title exists; fork-set
      // `custom-title` still wins because it's explicit.
      const title = (r as { aiTitle?: unknown }).aiTitle;
      if (typeof title === "string" && title.length > 0) customTitle = title;
    }
    if (r.type === "assistant") {
      for (const b of blocksOf(r)) {
        if (b.type === "tool_use" && (b as { name?: string }).name === "ScheduleWakeup") {
          const id = (b as { id?: string }).id;
          if (id) scheduleWakeupToolUseIds.add(id);
        }
      }
    }
  }

  // Bucket by promptId; collect orphans / flow events for the rest.
  const bucketsByPid = new Map<string, PromptBucket>();
  const orphans: OrphanRecord[] = [];
  const flowEvents: FlowEvent[] = [];
  // file-history-snapshot 通过 messageId → resolvePromptId 绑到 ChatNode；
  // 这里暂存，buildChatNode 时按 promptId 取出。
  const snapshotsByPid = new Map<string, FileHistorySnapshot[]>();

  // ⚠ Reality check: in real CC sessions only `type=user` records carry a
  // `promptId`. Everything else (assistant / attachment / file-history-snapshot
  // / system) inherits a promptId by walking parentUuid back to the nearest
  // user record. (Memoized for O(1) amortized lookup.)
  const inheritedPromptId = new Map<string, string | null>(); // uuid → pid or null
  const resolvePromptId = (uuid: string | null | undefined): string | null => {
    if (!uuid) return null;
    if (inheritedPromptId.has(uuid)) return inheritedPromptId.get(uuid) ?? null;
    // Defend against cycles.
    inheritedPromptId.set(uuid, null);
    const node = indexByUuid.get(uuid);
    if (!node) return null;
    let resolved: string | null = node.promptId ?? null;
    if (!resolved) {
      // Hop across compact_boundary via logicalParentUuid (its parentUuid is null).
      const next =
        node.type === "system" &&
        node.subtype === "compact_boundary" &&
        !node.parentUuid &&
        node.logicalParentUuid
          ? node.logicalParentUuid
          : node.parentUuid;
      resolved = resolvePromptId(next);
    }
    inheritedPromptId.set(uuid, resolved);
    return resolved;
  };

  const promptIdOf = (r: RawRecord): string | null => {
    if (r.promptId) return r.promptId;
    if (r.type === "user") return null; // a user record without promptId is data-poor; treat as orphan
    return resolvePromptId(r.parentUuid ?? null);
  };

  for (const r of records) {
    if (r.isMeta && !r.isCompactSummary && r.type !== "user") {
      // skip pure meta records (UI-only)
      continue;
    }
    if (SKIP_TYPES.has(r.type)) continue;

    // Carve out ChatFlow-layer system events *before* trying to bucket them.
    // These records sit between ChatNodes; assigning them to a bucket would
    // pollute the WorkFlow with cross-node noise.
    if (r.type === "system") {
      if (r.subtype === "scheduled_task_fire") {
        flowEvents.push({
          type: "scheduled_task_fire",
          uuid: r.uuid,
          timestamp: r.timestamp,
          data: { content: r.content, parentUuid: r.parentUuid },
        });
        continue;
      }
      if (r.subtype === "compact_boundary") {
        // Boundary alone has no promptId; the paired isCompactSummary user
        // *does*. We attach it via boundariesByUuid in buildChatNode.
        continue;
      }
      if (r.subtype === "away_summary") {
        // Attached as the next ChatNode's brief via awaySummaryByUuid.
        continue;
      }
      if (r.subtype === "bridge_status" || r.subtype === "informational") continue;
      if (r.subtype === "local_command") {
        flowEvents.push({
          type: "local_command",
          uuid: r.uuid,
          timestamp: r.timestamp,
          data: r.content,
        });
        continue;
      }
      // turn_duration / api_error / etc fall through and get bucketed via
      // parentUuid inheritance below.
    }

    const pid = promptIdOf(r);
    if (pid) {
      let bucket = bucketsByPid.get(pid);
      if (!bucket) {
        bucket = { promptId: pid, records: [] };
        bucketsByPid.set(pid, bucket);
      }
      bucket.records.push(r);
      continue;
    }

    // No promptId reachable: orphan classification.
    if (r.type === "system") {
      orphans.push({
        uuid: r.uuid,
        type: r.subtype ? `system/${r.subtype}` : "system",
        reason: "no promptId reachable",
      });
      continue;
    }

    if (r.type === "permission-mode") {
      flowEvents.push({
        type: "permission_mode",
        uuid: r.uuid,
        timestamp: r.timestamp,
        data: { permissionMode: r.permissionMode },
      });
      continue;
    }

    if (r.type === "file-history-snapshot") {
      // v0.7 binding via messageId direct lookup. Prior v0.1 doc claimed
      // these were unbinding orphans (parentUuid:null + no promptId), but
      // every snapshot carries `messageId` (top-level or nested under
      // `snapshot.messageId`) that resolves to a user/assistant record by
      // uuid — and that record resolves to a promptId via the existing
      // resolvePromptId() chain (parentUuid hop for assistant records).
      // Cross-user real-data sample (3059 snapshots): 100% have messageId,
      // 99.97% resolve to a record, 67% directly carry promptId, the rest
      // need parentUuid hop. Falls back to orphan only when both lookups
      // fail. See design-data-model.md "file-history-snapshot binding".
      const sn = (r.snapshot ?? {}) as {
        messageId?: string;
        trackedFileBackups?: Record<string, unknown>;
        timestamp?: string;
      };
      const messageId =
        (typeof (r as { messageId?: unknown }).messageId === "string"
          ? ((r as { messageId?: string }).messageId as string)
          : undefined) ?? sn.messageId;
      const isUpdate = (r as { isSnapshotUpdate?: unknown }).isSnapshotUpdate === true;
      const trackedFiles = sn.trackedFileBackups ? Object.keys(sn.trackedFileBackups) : [];
      const snapshotPid = messageId ? resolvePromptId(messageId) : null;
      if (snapshotPid) {
        const list = snapshotsByPid.get(snapshotPid) ?? [];
        list.push({
          uuid: r.uuid ?? "",
          timestamp: sn.timestamp ?? r.timestamp,
          trackedFiles,
          isUpdate,
        });
        snapshotsByPid.set(snapshotPid, list);
        continue;
      }
      orphans.push({
        uuid: r.uuid,
        type: "file-history-snapshot",
        reason: messageId
          ? `messageId ${messageId} did not resolve to a promptId`
          : "no messageId on snapshot record",
      });
      continue;
    }

    orphans.push({
      uuid: r.uuid,
      type: r.type + (r.subtype ? `/${r.subtype}` : ""),
      reason: "no promptId",
    });
  }

  // Build ChatNodes. M2: when a `reuse` hint is provided, skip the
  // per-bucket buildChatNode call for buckets that didn't accumulate
  // any new records since the prev snapshot. Otherwise this is the
  // expensive part (WorkFlow build + summary per bucket).
  //
  // Dirty-bucket detection: walk only the new records (= those after
  // `reuse.prevRecordCount`), resolve each one's promptId via the
  // existing memoised `resolvePromptId` chain (which sees the FULL
  // indexByUuid built from full records, so cross-bucket parentUuid
  // resolution still works). The set of resolved promptIds = the
  // buckets that got new content.
  const dirtyPromptIds = new Set<string>();
  let reusable: Map<string, ChatNode> | null = null;
  if (reuse) {
    // PR E3: prefer the explicit newRecords list (closure>1 path);
    // fall back to slice(prevRecordCount) for closure≤1 (append-only).
    // 中: 优先用 caller 显式 newRecords，否则按 append-only 切片。
    const newRecords = reuse.newRecords ?? records.slice(reuse.prevRecordCount);
    for (const r of newRecords) {
      const pid = promptIdOf(r);
      if (pid) dirtyPromptIds.add(pid);
    }
    reusable = new Map(reuse.prevChatFlow.chatNodes.map((cn) => [cn.id, cn]));
  }
  // chain-participant uuid → parentUuid map (CC isChainParticipant).
  // Built ONCE here from the full index and shared across all buckets —
  // it's purely a function of `indexByUuid`, identical for every
  // ChatNode. Building it inside buildChatNode (per ChatNode) made parse
  // O(N²): each of N ChatNodes re-scanned all N records.
  const chainParentByUuid = new Map<string, string>();
  for (const [uuid, ir] of indexByUuid) {
    if (ir.type === "progress") continue;
    if (ir.parentUuid) chainParentByUuid.set(uuid, ir.parentUuid);
  }
  const chatNodes: ChatNode[] = [];
  for (const bucket of bucketsByPid.values()) {
    if (reusable && !dirtyPromptIds.has(bucket.promptId)) {
      const prev = reusable.get(bucket.promptId);
      if (prev) {
        chatNodes.push(prev);
        continue;
      }
    }
    const cn = buildChatNode(
      bucket,
      indexByUuid,
      boundariesByUuid,
      awaySummaryByUuid,
      scheduledFireByUuid,
      chainParentByUuid,
      snapshotsByPid.get(bucket.promptId),
    );
    if (cn) chatNodes.push(cn);
  }

  // Sort ChatNodes by their root user record timestamp for stable ordering.
  chatNodes.sort((a, b) => {
    const ta = a.userMessage.timestamp ?? "";
    const tb = b.userMessage.timestamp ?? "";
    if (ta === tb) return a.id.localeCompare(b.id);
    return ta < tb ? -1 : 1;
  });

  // Link parentChatNodeId + scheduled trigger.
  linkChatNodeParents(chatNodes, indexByUuid, scheduledFireByUuid);

  // Backfill compactMetadata.logicalParentChatNodeId. The raw
  // CompactNode (built in workflow-builder) only has the record-level
  // logicalParentUuid; resolving it to a ChatNode id requires the
  // indexByUuid + resolvePromptId chain, which only lives here in
  // buildChatFlow. Pre-compute so the fold projection
  // (computeCompactRange) can walk parentChatNodeId from a known
  // ChatNode without any uuid chain walk at runtime.
  for (const cn of chatNodes) {
    // PR 2.4-B: backfill for both pure compact and hybrid ChatNodes
    // so the field stays populated for completeness. Hybrid's
    // logicalParentUuid resolves back to the same promptId
    // (self-reference — the pre-compact tail is in this bucket), so
    // the backfilled value is self.id; computeCompactRange uses
    // parentChatNodeId for hybrid so the self-reference is harmless.
    if (
      (!cn.isCompactSummary && !cn.hasInnerCompact) ||
      !cn.compactMetadata
    ) {
      continue;
    }
    const lpu = cn.compactMetadata.logicalParentUuid;
    if (!lpu) {
      cn.compactMetadata.logicalParentChatNodeId = null;
      continue;
    }
    cn.compactMetadata.logicalParentChatNodeId = resolvePromptId(lpu);
  }

  // Attach scheduled triggerSource (workNodeId = the ScheduleWakeup tool_use
  // block id of the most-recent ScheduleWakeup before the fire).
  // Precompute the (small) list of ScheduleWakeup tool_uses ONCE so the
  // per-fire lookup scans it instead of re-scanning ALL records each time
  // (was O(fires × records)).
  const scheduleWakeups: Array<{ ts: string; id: string }> = [];
  for (const r of records) {
    if (r.type !== "assistant" || !r.timestamp) continue;
    for (const b of blocksOf(r)) {
      if (b.type !== "tool_use") continue;
      const tu = b as { id?: string; name?: string };
      if (tu.name !== "ScheduleWakeup" || !tu.id) continue;
      if (!scheduleWakeupToolUseIds.has(tu.id)) continue;
      scheduleWakeups.push({ ts: r.timestamp, id: tu.id });
    }
  }
  for (const cn of chatNodes) {
    if (cn.trigger !== "scheduled" || !cn.meta.scheduledFireUuid) continue;
    const wid = findScheduleWakeupAncestor(
      cn.meta.scheduledFireUuid,
      indexByUuid,
      scheduleWakeups,
    );
    if (wid) cn.triggerSource = { workNodeId: wid };
  }

  // EN (2026-05-13 revised): re-anchor `meta.awaySummary` to the
  // ChatNode that PRECEDED the gap (= "this turn's closing summary
  // generated on resumption"), not the new turn after the gap.
  //
  // Reason: visually the recap belongs to the turn whose context it
  // summarises, not the turn that consumes it. Mirrors Agentloom's
  // chatBrief stacking pattern (each node "owns" its outgoing brief).
  //
  // Implementation note (idempotency): we recompute the target
  // mapping fresh from `records` on every buildChatFlow call rather
  // than reading the just-built chatNodes' meta. This is critical
  // for the M2 bucket-reuse path — reused chatNode objects retain
  // mutations from prior calls, so iterating `chatNodes` to figure
  // out who "currently has" the awaySummary would compound across
  // rebuilds (each rebuild would move the awaySummary up another
  // generation). Scanning records once is O(records) and always
  // produces the same mapping given the same input.
  //
  // 中: 重新挂 meta.awaySummary 到 gap 前的节点。idempotency 关键：
  // 从 records 重新扫描计算目标映射，避免 M2 reuse 复用对象时反复
  // mutate 累积偏移。
  const awayByTargetId = new Map<string, ChatNodeMeta["awaySummary"]>();
  for (const r of records) {
    if (
      r.type !== "system" ||
      r.subtype !== "away_summary" ||
      !r.uuid ||
      !r.parentUuid
    ) {
      continue;
    }
    // The away_summary record's parentUuid points at the last record
    // of the PREVIOUS ChatNode (= the turn that ran before the gap).
    // resolvePromptId resolves any record uuid → ChatNode id.
    // 中: away_summary 的 parent record 属于 gap 前那个 ChatNode；
    // resolvePromptId 解析任意 uuid → ChatNode id。
    const targetChatNodeId = resolvePromptId(r.parentUuid);
    if (!targetChatNodeId) continue;
    awayByTargetId.set(targetChatNodeId, {
      uuid: r.uuid,
      content: typeof r.content === "string" ? r.content : "",
      timestamp: r.timestamp,
    });
  }
  for (const cn of chatNodes) {
    const next = awayByTargetId.get(cn.id);
    // Always overwrite — fresh map is authoritative. Reused objects
    // from M2 cache may have stale awaySummary; we replace it with
    // the correct value (or undefined if no longer applicable).
    // 中: 永远以 fresh map 为准，覆盖 reused 对象的旧值。
    if (cn.meta.awaySummary !== next) {
      cn.meta = { ...cn.meta, awaySummary: next };
    }
  }

  // Off-spine demotion (v2.8): mark non-active branches so the canvas
  // folds them subordinately instead of rendering spurious peer
  // branches. See markOffSpineBranches.
  markOffSpineBranches(chatNodes);

  return {
    id: sessionId ?? "",
    mainJsonlPath,
    sidecarDir,
    cwd,
    gitBranch,
    createdAt,
    lastUpdatedAt,
    trigger: "user", // cron-fired needs cross-session metadata; v0 default
    customTitle, // v0.8: from `{type: "custom-title"}` record (CC `/branch`)
    // v0.8: linkedSessions stays undefined for non-merged ChatFlows.
    // The server (M2) will set this when forming a merge闭包 from
    // multiple jsonl files; standalone parseJsonlFile / parseJsonlText
    // never sets it.
    chatNodes,
    orphans,
    flowEvents,
  };
}

function buildChatNode(
  bucket: PromptBucket,
  index: Map<string, IndexedRecord>,
  boundariesByUuid: Map<string, RawRecord>,
  _awaySummaryByUuid: Map<string, RawRecord>,
  scheduledFireByUuid: Map<string, RawRecord>,
  chainParentByUuid: Map<string, string>,
  fileHistorySnapshots?: FileHistorySnapshot[],
): ChatNode | null {
  // Root user record preference (highest → lowest):
  //   1. Non-meta user record (the actual user prompt or slash-command body)
  //   2. isMeta user record (sentinel like <<autonomous-loop-dynamic>> for
  //      ScheduleWakeup fires; or <local-command-caveat> for slash commands
  //      when there's nothing better. Picked when no non-meta exists.)
  //   3. compactSummary user record (compact ChatNodes — fallback only)
  //
  // Why: slash command invocations (e.g. /model) bucket as 3 user records:
  //   #1 isMeta=true: <local-command-caveat>… (system-injected warning)
  //   #2 isMeta=undef: <command-name>/model</command-name>…
  //   #3 isMeta=undef: <local-command-stdout>Set model to …
  // Without preferring non-meta, #1 wins and the card shows the caveat
  // text instead of the actual command. Same hazard for any future CC
  // feature that injects an isMeta prefix at the head of a turn.
  let nonMetaUser: RawRecord | undefined;
  let metaUser: RawRecord | undefined;
  let compactUser: RawRecord | undefined;
  for (const r of bucket.records) {
    if (r.type !== "user") continue;
    if (isToolResultRecord(r)) continue;
    if (r.isCompactSummary) {
      compactUser ??= r;
      continue;
    }
    if (r.isMeta) {
      metaUser ??= r;
      continue;
    }
    nonMetaUser ??= r;
  }
  const rootUser = nonMetaUser ?? metaUser ?? compactUser;
  if (!rootUser) {
    // No usable root — bucket is data-only (e.g. tool_result-only). Skip.
    return null;
  }

  // Attachments referencing this prompt's user message.
  const attachments: AttachmentNode[] = [];
  const permissionModeChanges: Array<{ uuid: string; permissionMode: string }> = [];
  for (const r of bucket.records) {
    if (r.type === "attachment") {
      const a = r.attachment;
      if (a && typeof a.type === "string") {
        // Don't double-emit attachment WorkNodes here; that happens inside
        // buildWorkflow. We *do* surface file/edited_text_file/queued_command
        // on the ChatNode user message for quick badging.
        if (a.type === "file" || a.type === "edited_text_file" || a.type === "queued_command") {
          attachments.push({
            id: r.uuid ?? "",
            kind: "attachment",
            parentUuid: r.parentUuid ?? null,
            attachmentType: a.type,
            raw: r.attachment,
            timestamp: r.timestamp,
          });
        }
      }
    } else if (r.type === "permission-mode" && r.uuid && typeof r.permissionMode === "string") {
      permissionModeChanges.push({ uuid: r.uuid, permissionMode: r.permissionMode });
    }
    // file-history-snapshot is bound separately via snapshotsByPid (see
    // buildChatFlow); the records never enter a bucket because their
    // promptId is resolved from messageId, not by promptId field.
  }

  const userMessage: ChatNodeUserMessage = {
    uuid: rootUser.uuid ?? "",
    content: rootUser.message?.content ?? rootUser.content ?? "",
    timestamp: rootUser.timestamp,
    attachments,
  };

  // Compact pairing. Two distinct shapes:
  //   - Pure compact ChatNode: bucket carries an isCompactSummary user
  //     record but NO real (non-meta, non-compactSummary) user prompt.
  //     This is the canonical compact "boundary ChatNode" — the
  //     synthetic resume-from-summary node CC inserts when compact
  //     fully closes the previous chain.
  //   - Hybrid ChatNode: bucket carries a real user prompt AND a
  //     compactSummary record. CC fired auto-compact mid-turn (the
  //     same promptId hosts pre-compact assistant work, the compact
  //     boundary, the synthetic resume marker, and post-compact
  //     assistant work). Real-data scan: 96% of compacts in observed
  //     sessions land in the hybrid shape.
  // We only set isCompactSummary when there's NO real prompt, keeping
  // ChatNodeCard's compact chrome reserved for the pure shape; hybrid
  // ChatNodes display as normal turns plus an inner-compact chip.
  // hasInnerCompact tracks "this turn has an inline compact" for
  // either shape — surfaces in compactMetadata-driven UI without
  // requiring the chrome flip.
  let isCompact = false;
  let boundaryRec: RawRecord | undefined;
  if (compactUser) {
    if (!nonMetaUser) isCompact = true;
    const pUuid = compactUser.parentUuid ?? "";
    boundaryRec = boundariesByUuid.get(pUuid);
  }
  const hasInnerCompact = !!compactUser;

  const workflow = buildWorkflow(bucket.records, {
    compactRecord: compactUser,
    boundaryRecord: boundaryRec,
  });
  // `chainParentByUuid` (chain-participant uuid → parentUuid, drawn
  // from the FULL record index) is built ONCE in buildChatFlow and
  // passed in — it's identical for every ChatNode, so building it here
  // per-call was the parse O(N²). Mirrors CC's isChainParticipant.
  // v0.10 polish (lazy ChatFlow B1): pre-compute summary stats so the
  // lite ChatFlow endpoint can ship them inline. ~100-200B per
  // ChatNode — negligible against the workflow.nodes payload.
  workflow.summary = computeWorkflowSummary(
    workflow.nodes,
    workflow.edges,
    chainParentByUuid,
  );

  // Determine trigger by walking the user record's parentUuid back across
  // system records (away_summary, scheduled_task_fire). The away_summary
  // attachment itself moved to a records-scan in the post-process below
  // (see "re-anchor meta.awaySummary" comment in buildChatFlow). This
  // walk only contributes the trigger flip + scheduledFireUuid.
  // 中: 用回溯 parentUuid 探测 scheduled 触发。away_summary 的归属
  // 改由 buildChatFlow 末尾的 records-scan 处理。
  let trigger: ChatNode["trigger"] = "user";
  let scheduledFireUuid: string | undefined;

  let cursor: string | null = rootUser.parentUuid ?? null;
  let hops = 0;
  while (cursor && hops < 20) {
    const ancestor = index.get(cursor);
    if (!ancestor) break;
    if (ancestor.type === "system" && ancestor.subtype === "scheduled_task_fire") {
      trigger = "scheduled";
      scheduledFireUuid = ancestor.uuid;
      cursor = ancestor.parentUuid;
    } else if (ancestor.type === "system" && ancestor.subtype === "away_summary") {
      // Continue walking past — only relevant for the trigger flip
      // (in case a scheduled_task_fire sits behind the away_summary).
      // 中: 越过 away_summary 继续找 scheduled_task_fire。
      cursor = ancestor.parentUuid;
    } else {
      break;
    }
    hops += 1;
  }

  // Sanity: if the user record _is_ a fire, capture it directly.
  if (rootUser.parentUuid && scheduledFireByUuid.has(rootUser.parentUuid)) {
    scheduledFireUuid = rootUser.parentUuid;
    trigger = "scheduled";
  }

  // v0.11: build tool_use uuid → cwd map for git commit detection.
  // Each tool_use block inherits the assistant record's `cwd` (CC
  // records cwd per-record). detectGitCommits uses this when neither
  // `-C` flag nor `cd path &&` chain in the command pinned a repo.
  const cwdByToolUseUuid = new Map<string, string>();
  for (const r of bucket.records) {
    if (r.type !== "assistant") continue;
    const cwd = (r as { cwd?: unknown }).cwd;
    if (typeof cwd !== "string" || !cwd) continue;
    const blocks = (r.message as { content?: unknown } | undefined)?.content;
    if (!Array.isArray(blocks)) continue;
    for (const b of blocks) {
      if (!b || typeof b !== "object") continue;
      const blk = b as { type?: unknown; id?: unknown };
      if (blk.type === "tool_use" && typeof blk.id === "string") {
        cwdByToolUseUuid.set(blk.id, cwd);
      }
    }
  }
  const commits = detectGitCommits({ workflow, cwdByToolUseUuid });

  const meta: ChatNodeMeta = {
    // awaySummary gets populated by the records-scan post-process in
    // buildChatFlow (see "re-anchor meta.awaySummary" block). Left
    // undefined here.
    // 中: awaySummary 在 buildChatFlow 末尾通过 records-scan 写入。
    awaySummary: undefined,
    scheduledFireUuid,
    fileHistorySnapshots:
      fileHistorySnapshots && fileHistorySnapshots.length
        ? fileHistorySnapshots
        : undefined,
    permissionModeChanges: permissionModeChanges.length ? permissionModeChanges : undefined,
    commits: commits.length ? commits : undefined,
  };

  const compactWorkNode = workflow.nodes.find((n) => n.kind === "compact");
  const slashCommand = detectSlashCommand(bucket.records);
  // v2.7: mark turns whose user message is purely a harness-injected
  // system event (task-notification / system-reminder / caveat) so the
  // card + bubble render semantic chrome instead of raw XML. Mutually
  // exclusive with slashCommand (passed so it can bail early).
  // 中: 标记纯系统事件 turn,卡片/气泡走语义样式而非原始 XML。
  const systemEvent = detectSystemEvent(rootUser, slashCommand);
  // v0.8: hoist forkedFrom onto the ChatNode. CC `/branch` writes
  // forkedFrom on every record copied into the new fork session, but
  // `messageUuid` is the COPIED RECORD'S OWN uuid (different per
  // record). Only `sessionId` is uniform across the bucket. Hoist:
  //   - sessionId  : from rootUser.forkedFrom (sanity-checked equal
  //                  across bucket; warn on mismatch)
  //   - messageUuid: from rootUser.forkedFrom — points at the source
  //                  bucket's rootUser, the canonical "source ChatNode
  //                  identifier" in the original session
  // Non-fork buckets (no forkedFrom on rootUser) → undefined.
  const forkedFrom = detectForkedFrom(rootUser, bucket);
  // Set of distinct sessionIds across the bucket's records. After a
  // closure merge, a shared-prefix bucket has records from MULTIPLE
  // sessions (entry + sibling forks); post-fork buckets are exclusive
  // to one. Empty when no record carries sessionId (legacy fixtures /
  // hand-built rawRecords) — treated as "unknown provenance" upstream.
  const sessionSet = new Set<string>();
  for (const r of bucket.records) {
    if (r.sessionId) sessionSet.add(r.sessionId);
  }
  const contributingSessions = sessionSet.size > 0 ? [...sessionSet] : undefined;
  return {
    kind: "chat",
    id: bucket.promptId,
    timestamp: rootUser.timestamp,
    parentChatNodeId: null, // filled in linkChatNodeParents
    rootUserUuid: rootUser.uuid ?? "",
    userMessage,
    workflow,
    trigger,
    isCompactSummary: isCompact,
    hasInnerCompact,
    compactMetadata:
      compactWorkNode && compactWorkNode.kind === "compact" ? compactWorkNode : undefined,
    slashCommand,
    systemEvent,
    forkedFrom,
    contributingSessions,
    meta,
  };
}

function detectForkedFrom(
  rootUser: RawRecord,
  bucket: PromptBucket,
): { sessionId: string; messageUuid: string } | undefined {
  // The root user record's forkedFrom is the canonical hoist source:
  // its messageUuid (= the record's own preserved uuid) uniquely
  // identifies the source bucket's root in the original session.
  const root = rootUser.forkedFrom;
  if (
    !root ||
    typeof root !== "object" ||
    typeof root.sessionId !== "string" ||
    typeof root.messageUuid !== "string"
  ) {
    return undefined;
  }
  // Sanity-check sessionId consistency across the bucket. CC `/branch`
  // copies all records from one source session, so every record in a
  // copied bucket should share forkedFrom.sessionId. (messageUuid
  // legitimately differs per record — that's the per-record uuid.)
  for (const r of bucket.records) {
    const ff = r.forkedFrom;
    if (
      ff &&
      typeof ff === "object" &&
      typeof ff.sessionId === "string" &&
      ff.sessionId !== root.sessionId
    ) {
       
      console.warn(
        `[parser] inconsistent forkedFrom.sessionId inside bucket ${bucket.promptId}: ` +
          `root=${root.sessionId} vs record=${ff.sessionId} — keeping rootUser's`,
      );
      break;
    }
  }
  return { sessionId: root.sessionId, messageUuid: root.messageUuid };
}

// Detect a slash-command invocation by scanning the bucket's user records
// for <command-name>...</command-name>. Extract args and stdout when
// present; strip ANSI escape codes from stdout.
function detectSlashCommand(records: RawRecord[]) {
  let name: string | undefined;
  let args: string | undefined;
  let stdout: string | undefined;
  for (const r of records) {
    if (r.type !== "user") continue;
    const c = r.message?.content;
    if (typeof c !== "string") continue;
    if (!name) {
      const m = c.match(/<command-name>([^<]*)<\/command-name>/);
      if (m) {
        name = m[1].trim();
        const a = c.match(/<command-args>([^<]*)<\/command-args>/);
        if (a) args = a[1].trim();
      }
    }
    if (!stdout) {
      const so = c.match(/<local-command-stdout>([\s\S]*?)<\/local-command-stdout>/);
      if (so) stdout = stripAnsi(so[1]).trim();
    }
  }
  if (!name) return undefined;
  return { name, args: args || undefined, stdout: stdout || undefined };
}

// Strip CSI / SGR escape sequences (e.g. [1m, [22m, etc.).
// CC's local-command-stdout often embeds these for terminal styling.
function stripAnsi(s: string): string {
  // eslint-disable-next-line no-control-regex
  return s.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, "");
}

// ─── v2.7: system-event turn detection ───────────────────────────────
//
// A ChatNode whose user record is ENTIRELY a harness-injected system
// event (not a human prompt). See SystemEventInfo in data/types.ts for
// the design + why "entirely" matters (a real turn that merely carries
// a <system-reminder> prefix is NOT one of these).
//
// 中: 整条 user 记录纯是 harness 注入的系统事件(非人类输入)。见
// data/types.ts 的 SystemEventInfo。"整条" 是关键——带 <system-reminder>
// 前缀的正常人类 turn 不算。
const SYSTEM_EVENT_TAGS = [
  "task-notification",
  "system-reminder",
  "local-command-caveat",
] as const;

function contentToPlainText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((b) => {
        if (b && typeof b === "object") {
          const blk = b as { type?: unknown; text?: unknown };
          if (blk.type === "text" && typeof blk.text === "string") {
            return blk.text;
          }
        }
        return "";
      })
      .join("\n");
  }
  return "";
}

function tagRegex(tag: string): RegExp {
  // <tag ...>...</tag>, non-greedy, across newlines.
  return new RegExp(`<${tag}(?:\\s[^>]*)?>[\\s\\S]*?</${tag}>`, "g");
}

function collapseWhitespace(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

/** First non-empty line of `s`, collapsed + capped, for a headline.
 *  中: 取首个非空行,压空白 + 截断,当摘要标题。 */
function firstMeaningfulLine(s: string, cap = 140): string {
  for (const raw of s.split("\n")) {
    const line = collapseWhitespace(raw);
    if (line) return line.length > cap ? line.slice(0, cap - 1) + "…" : line;
  }
  return "";
}

// Detect a pure system-event turn. Returns undefined when the message
// is a slash command (own kind), carries real human text alongside the
// injection, or contains no recognised injection.
// 中: 识别纯系统事件 turn;slash / 混入人类文本 / 无已知注入 → undefined。
function detectSystemEvent(
  rootUser: RawRecord,
  slashCommand: SlashCommandInfo | undefined,
): SystemEventInfo | undefined {
  if (slashCommand) return undefined;
  const text = contentToPlainText(rootUser.message?.content ?? rootUser.content);
  const trimmed = text.trim();
  if (!trimmed) return undefined;

  // Strip every known injection block. Anything non-whitespace left
  // over means real human text is present → NOT a pure system event.
  // 中: 剥掉所有已知注入块;还剩非空白 = 有人类文本,不算纯系统事件。
  let residue = trimmed;
  let sawInjection = false;
  for (const tag of SYSTEM_EVENT_TAGS) {
    if (tagRegex(tag).test(residue)) sawInjection = true;
    residue = residue.replace(tagRegex(tag), "");
  }
  if (!sawInjection) return undefined;
  if (collapseWhitespace(residue) !== "") return undefined;

  // Dominant variant = the injection block that appears FIRST.
  // 中: 主 variant = 最先出现的注入块。
  let firstTag: (typeof SYSTEM_EVENT_TAGS)[number] | null = null;
  let firstIdx = Infinity;
  for (const tag of SYSTEM_EVENT_TAGS) {
    const idx = trimmed.search(new RegExp(`<${tag}(?:\\s[^>]*)?>`));
    if (idx >= 0 && idx < firstIdx) {
      firstIdx = idx;
      firstTag = tag;
    }
  }
  if (!firstTag) return undefined;

  if (firstTag === "task-notification") {
    const sum = trimmed.match(/<summary>([\s\S]*?)<\/summary>/);
    const st = trimmed.match(/<status>([\s\S]*?)<\/status>/);
    const statusRaw = st ? collapseWhitespace(st[1]).toLowerCase() : "";
    const status: SystemEventInfo["status"] =
      statusRaw === "completed"
        ? "completed"
        : statusRaw
          ? "failed"
          : undefined;
    const summary = sum
      ? firstMeaningfulLine(sum[1])
      : status
        ? `Background task ${status}`
        : "Background task update";
    return { variant: "task-notification", summary, status };
  }

  // system-reminder / caveat: no structured summary — use the block's
  // inner first line. 中: 无结构化摘要,取块内首行。
  const inner = trimmed.match(tagRegex(firstTag));
  const innerText = inner
    ? inner[0].replace(new RegExp(`</?${firstTag}(?:\\s[^>]*)?>`, "g"), "")
    : trimmed;
  const variant: SystemEventInfo["variant"] =
    firstTag === "system-reminder" ? "system-reminder" : "caveat";
  return {
    variant,
    summary: firstMeaningfulLine(innerText) || "System notice",
  };
}

function linkChatNodeParents(
  chatNodes: ChatNode[],
  index: Map<string, IndexedRecord>,
  scheduledFireByUuid: Map<string, RawRecord>,
): void {
  // Build uuid → ChatNode id (via root user record) for fast resolution.
  const userUuidToCnId = new Map<string, string>();
  for (const cn of chatNodes) {
    userUuidToCnId.set(cn.rootUserUuid, cn.id);
  }
  // Walk parentUuid backwards from each ChatNode's rootUser.parentUuid until
  // we hit either: (a) a record whose promptId is a different ChatNode id,
  // or (b) null. Bound the walk to defend against malformed chains.
  for (const cn of chatNodes) {
    let cursor: string | null = null;
    const ancestor0 = index.get(cn.rootUserUuid);
    if (!ancestor0) continue;
    cursor = ancestor0.parentUuid;
    let hops = 0;
    while (cursor && hops < 200) {
      const node = index.get(cursor);
      if (!node) break;
      // If we land on a different ChatNode's record, that ChatNode is parent.
      if (node.promptId && node.promptId !== cn.id) {
        cn.parentChatNodeId = node.promptId;
        break;
      }
      // compact_boundary breaks the parentUuid chain (parentUuid=null) but
      // logicalParentUuid points at the pre-compact tail; hop across it so
      // compact ChatNodes resolve a parent.
      if (
        node.type === "system" &&
        node.subtype === "compact_boundary" &&
        !node.parentUuid &&
        node.logicalParentUuid
      ) {
        cursor = node.logicalParentUuid;
        hops += 1;
        continue;
      }
      cursor = node.parentUuid;
      hops += 1;
    }
    // If walk fell off without finding a promptId-bearing ancestor, leave
    // parentChatNodeId=null (root ChatNode of the session).
    void scheduledFireByUuid; // referenced for closure-scope clarity
  }
}

function findScheduleWakeupAncestor(
  fireUuid: string,
  index: Map<string, IndexedRecord>,
  scheduleWakeups: Array<{ ts: string; id: string }>,
): string | undefined {
  // The fire's parentUuid chain hits some prior turn's tail. The
  // ScheduleWakeup tool_use that *caused* the fire is in some earlier
  // assistant record. Heuristic: the most recent ScheduleWakeup tool_use
  // (by timestamp) prior to the fire's timestamp.
  const fire = index.get(fireUuid);
  if (!fire?.timestamp) {
    // No timestamp, fall back to any known ScheduleWakeup id.
    return scheduleWakeups[0]?.id;
  }
  let bestId: string | undefined;
  let bestTs = "";
  for (const sw of scheduleWakeups) {
    if (sw.ts >= fire.timestamp) continue;
    if (sw.ts > bestTs) {
      bestTs = sw.ts;
      bestId = sw.id;
    }
  }
  return bestId;
}

// ─── Convenience: aggregate counts (used by smoke tests / scripts) ───────────

export interface ChatFlowStats {
  chatNodeCount: number;
  delegateCount: number;
  compactCount: number;
  toolCallCount: number;
  llmCallCount: number;
}

export function chatFlowStats(cf: ChatFlow): ChatFlowStats {
  let delegateCount = 0;
  let compactCount = 0;
  let toolCallCount = 0;
  let llmCallCount = 0;
  for (const cn of cf.chatNodes) {
    for (const n of cn.workflow.nodes) {
      switch (n.kind) {
        case "delegate":
          delegateCount += 1;
          break;
        case "compact":
          compactCount += 1;
          break;
        case "tool_call":
          toolCallCount += 1;
          break;
        case "llm_call":
          llmCallCount += 1;
          break;
        default:
          break;
      }
    }
  }
  return {
    chatNodeCount: cf.chatNodes.length,
    delegateCount,
    compactCount,
    toolCallCount,
    llmCallCount,
  };
}

// `extractToolResultBlock` and `isToolResultRecord` referenced by builder via
// re-export for tests' convenience.
export { extractToolResultBlock, isToolResultRecord };
