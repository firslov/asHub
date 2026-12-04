import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import * as crypto from "node:crypto";
import { summarizeMessage } from "./summarize.js";
import { ConversationTranscript, type TranscriptIndex } from "./conversation-transcript.js";
export type { TranscriptIndex, TranscriptEntry } from "./conversation-transcript.js";
import { projectToolCalls } from "./tool-call-projection.js";
import { messageEntries, renderMemory, validateCheckpointMemory, fallbackMemory, type ContextCheckpoint } from "./context-memory.js";

export interface ToolCall {
  id?: string;
  function?: { name: string; arguments?: string };
  googleThoughtSignature?: string;
}

export interface AgentMessage {
  role: "system" | "user" | "assistant" | "tool";
  content?: unknown;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
  name?: string;
  meta?: Record<string, unknown>;
}

export interface SessionHeaderEntry {
  type: "session";
  id: string;
  parentId: null;
  timestamp: number;
  cwd: string;
  version: 1;
}

export interface MessageEntry {
  type: "message";
  id: string;
  parentId: string;
  timestamp: number;
  message: AgentMessage;
}

export interface CompactionEntry {
  type: "compaction";
  id: string;
  parentId: string;
  timestamp: number;
  firstKeptId: string;
  tokensBefore: number;
  checkpoint?: ContextCheckpoint;
}

export type SessionEntry = SessionHeaderEntry | MessageEntry | CompactionEntry;

export interface SessionMeta {
  createdAt: number;
  name?: string;
  title?: string;
  cwd?: string;
  model?: string;
  provider?: string;
  startedAt?: number;
  firstQuery?: string;
  userTitle?: string;
  lastModified?: number;
}

export function newEntryId(): string {
  return crypto.randomBytes(4).toString("hex");
}

// Cap the compaction summary: an unbounded per-message line list turns into
// tens of KB (≈10k+ tokens) that every subsequent LLM request carries.
// Within the budget, lock in the earliest lines first — they carry the
// original task definition and are unrecoverable once elided — then fill the
// remainder with the lines closest to the cut point; the middle collapses
// into a count line.  The header format is load-bearing — hub's
// parseEvictedCount regex reads the total from it.
const EVICTED_SUMMARY_MAX_CHARS = 6000;
const EVICTED_SUMMARY_HEAD_CHARS = Math.floor(EVICTED_SUMMARY_MAX_CHARS / 2);

function renderEvictedSummary(branch: SessionEntry[], firstKeptIdx: number): string {
  const lines: string[] = [];
  for (let i = 0; i < firstKeptIdx; i++) {
    const e = branch[i]!;
    if (e.type === "message") lines.push(`- ${summarizeMessage(e.message)}`);
  }
  const header = `[Compacted conversation — ${lines.length} message(s) elided]`;
  if (lines.length === 0) return header;

  // The head gets at most half the budget so the lines closest to the cut
  // point always fit in the other half; any head slack flows to the tail.
  const head: string[] = [];
  let used = 0;
  let hi = 0;
  for (; hi < lines.length; hi++) {
    const len = lines[hi]!.length + 1;
    // Always keep at least the first line (the original task), even if it
    // alone exceeds the budget.
    if (head.length > 0 && used + len > EVICTED_SUMMARY_HEAD_CHARS) break;
    used += len;
    head.push(lines[hi]!);
  }
  const tail: string[] = [];
  for (let ti = lines.length - 1; ti >= hi; ti--) {
    const len = lines[ti]!.length + 1;
    if (used + len > EVICTED_SUMMARY_MAX_CHARS) break;
    used += len;
    tail.unshift(lines[ti]!);
  }
  const omitted = lines.length - head.length - tail.length;
  const kept = [...head];
  if (omitted > 0) kept.push(`- … (${omitted} message(s) in between omitted)`);
  kept.push(...tail);
  return `${header}\n${kept.join("\n")}`;
}

export interface HistoryWriterLifecycle {
  onRecoveryRequired?: () => void;
  onOperationPending?: (operation: Promise<unknown>) => void;
  onWritePending?: (write: Promise<unknown>) => void;
  onCaptureResult?: (failure?: { error: unknown }) => void;
  shutdownSignal?: AbortSignal;
}

export interface SessionStoreOpts extends HistoryWriterLifecycle {
  create?: { cwd: string; sessionId: string };
  metaPath?: string;
  /** Inspect saved records without repairing or modifying any files. */
  readOnly?: boolean;
}

export class SessionStore {
  private entriesPath: string;
  private leafPath: string;
  private metaPath: string;
  private entries = new Map<string, SessionEntry>();
  private readonly transcript = new ConversationTranscript(this.entries);
  private transcriptScope = crypto.randomUUID();

  private indexEntry(entry: SessionEntry): void {
    this.entries.set(entry.id, entry);
    this.transcript.add(entry);
  }
  private rootId = "";
  private activeLeaf = "";
  private meta: SessionMeta;
  private pendingHeader: SessionHeaderEntry | null = null;
  private externalMeta = false;
  private sealed = false;
  private writes = new Set<Promise<unknown>>();
  private appendQueue: Promise<unknown> = Promise.resolve();
  private writeFailed = false;
  private readonly onRecoveryRequired?: () => void;
  private readonly onWritePending?: (write: Promise<unknown>) => void;
  private readonly shutdownSignal?: AbortSignal;
  private revision = 0;

  /** Refuse new writes immediately, then drain already-started appends. */
  async seal(): Promise<void> {
    this.sealed = true;
    await Promise.allSettled([...this.writes]);
  }
  private track<T>(write: Promise<T>): Promise<T> {
    this.writes.add(write);
    this.onWritePending?.(write);
    void write.finally(() => this.writes.delete(write)).catch(() => {});
    return write;
  }
  private assertWritable(): void {
    this.shutdownSignal?.throwIfAborted();
    if (this.sealed || this.writeFailed) throw new Error("session store closed or requires recovery");
  }
  private requireRecovery(): void {
    this.writeFailed = true;
    this.onRecoveryRequired?.();
  }
  readonly id: string;

  constructor(filePath: string, opts?: SessionStoreOpts) {
    this.entriesPath = filePath;
    this.leafPath = filePath + ".leaf";
    this.metaPath = opts?.metaPath ?? filePath + ".meta";
    this.externalMeta = !!opts?.metaPath;
    this.onRecoveryRequired = opts?.onRecoveryRequired;
    this.onWritePending = opts?.onWritePending;
    this.shutdownSignal = opts?.shutdownSignal;
    this.meta = { createdAt: 0 };
    this.sealed = opts?.readOnly === true;
    if (this.sealed && opts?.create) throw new Error("Cannot create a read-only session store");
    if (!this.sealed) fs.mkdirSync(path.dirname(filePath), { recursive: true });

    if (opts?.create) {
      this.id = opts.create.sessionId;
      const header: SessionHeaderEntry = {
        type: "session",
        id: opts.create.sessionId,
        parentId: null,
        timestamp: Date.now(),
        cwd: opts.create.cwd,
        version: 1,
      };
      this.indexEntry(header);
      this.rootId = header.id;
      this.activeLeaf = header.id;
      this.meta = { createdAt: header.timestamp, cwd: opts.create.cwd };
      this.pendingHeader = header;
    } else {
      this.id = "";
      this.load();
      if (!this.rootId) throw new Error(`session file lacks a session header: ${filePath}`);
      this.id = this.rootId;
    }
  }

  private flushHeader(): void {
    if (!this.pendingHeader) return;
    const headerLine = JSON.stringify(this.pendingHeader) + "\n";
    fs.writeFileSync(this.entriesPath, headerLine);
    this.pendingHeader = null;
    this.persistMeta();
    this.persistLeaf();
  }

  getRevision(): number { return this.revision; }
  get needsRecovery(): boolean { return this.writeFailed; }
  getActiveLeaf(): string { return this.activeLeaf; }
  getTranscript(): TranscriptIndex { return this.transcript.view(this.activeLeaf, this.transcriptScope); }
  setActiveLeaf(id: string): void {
    this.assertWritable();
    if (this.writes.size) throw new Error("session store append in progress");
    if (!this.entries.has(id)) throw new Error(`unknown entry: ${id}`);
    this.flushHeader();
    const size = fs.statSync(this.entriesPath).size;
    try { fs.appendFileSync(this.entriesPath, JSON.stringify({ type: "leaf", leafId: id }) + "\n"); }
    catch (err) {
      try { fs.truncateSync(this.entriesPath, size); }
      catch { this.requireRecovery(); }
      throw err;
    }
    if (id !== this.activeLeaf) this.transcriptScope = crypto.randomUUID();
    this.activeLeaf = id;
    this.revision++;
    this.persistLeaf();
  }
  getRootId(): string { return this.rootId; }
  getEntry(id: string): SessionEntry | undefined { return this.entries.get(id); }
  getAllEntries(): SessionEntry[] {
    return [...this.entries.values()];
  }
  getMeta(): SessionMeta { return { ...this.meta }; }
  setName(name: string): void {
    this.assertWritable();
    this.meta.name = name;
    this.persistMeta();
  }
  setMeta(patch: Partial<SessionMeta>): void {
    this.assertWritable();
    this.meta = { ...this.meta, ...patch };
    this.persistMeta();
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    this.assertWritable();
    const write = this.appendQueue.catch(() => {}).then(() => {
      this.shutdownSignal?.throwIfAborted();
      if (this.writeFailed) throw new Error("session store requires recovery");
      return operation();
    });
    this.appendQueue = write;
    return this.track(write);
  }
  private async appendDurably(data: string): Promise<void> {
    const size = fs.statSync(this.entriesPath).size;
    try { await fsp.appendFile(this.entriesPath, data); }
    catch (err) {
      try { await fsp.truncate(this.entriesPath, size); }
      catch { this.requireRecovery(); }
      throw err;
    }
  }
  appendMessages(messages: AgentMessage[], parentId?: string): Promise<string[]> {
    return this.enqueue(() => this.appendMessagesImpl(messages, parentId ?? this.activeLeaf));
  }
  private async appendMessagesImpl(messages: AgentMessage[], parentId: string): Promise<string[]> {
    if (messages.length === 0) return [];
    this.flushHeader();
    if (!this.entries.has(parentId)) throw new Error("unknown branch parent");
    let parent = parentId;
    const lines: string[] = [];
    const staged: MessageEntry[] = [];
    const newIds: string[] = [];
    const stagedIds = new Set<string>();
    for (const m of messages) {
      // 8-hex ids can collide; re-roll rather than silently overwrite an
      // existing entry (which would corrupt the parentId chain).
      let id = newEntryId();
      while (this.entries.has(id) || stagedIds.has(id)) id = newEntryId();
      stagedIds.add(id);
      const e: MessageEntry = {
        type: "message",
        id,
        parentId: parent,
        timestamp: Date.now(),
        message: m,
      };
      const line = JSON.stringify(e);
      // The in-memory index must match the journal even if the kernel later
      // mutates a message object (or one of its nested tool calls).
      staged.push(JSON.parse(line) as MessageEntry);
      lines.push(line);
      newIds.push(e.id);
      parent = e.id;
    }
    // Persist first: commit to memory only after the lines are on disk, so a
    // failed append can't advance activeLeaf past entries the file lacks.
    lines.push(JSON.stringify({ type: "leaf", leafId: parent }));
    await this.appendDurably(lines.join("\n") + "\n");
    for (const e of staged) this.indexEntry(e);
    if (parentId !== this.activeLeaf) this.transcriptScope = crypto.randomUUID();
    this.activeLeaf = parent;
    this.revision++;
    this.persistLeaf();
    return newIds;
  }

  appendCompaction(firstKeptId: string, tokensBefore: number = 0, checkpoint?: ContextCheckpoint, expectedRevision?: number): Promise<string> {
    return this.enqueue(() => {
      if (expectedRevision !== undefined && this.revision !== expectedRevision) throw new Error("stale compaction snapshot");
      return this.appendCompactionImpl(firstKeptId, tokensBefore, checkpoint);
    });
  }
  private async appendCompactionImpl(firstKeptId: string, tokensBefore: number, checkpoint?: ContextCheckpoint): Promise<string> {
    const branch = this.getBranch();
    if (!branch.some(e => e.type === "message" && e.id === firstKeptId)) throw new Error(`firstKeptId not in active branch: ${firstKeptId}`);
    if (checkpoint && checkpoint.sourceLeaf !== this.activeLeaf) throw new Error("stale checkpoint source");
    this.flushHeader();
    let id = newEntryId();
    while (this.entries.has(id)) id = newEntryId();
    const e: CompactionEntry = {
      type: "compaction",
      id,
      parentId: this.activeLeaf,
      timestamp: Date.now(),
      firstKeptId,
      tokensBefore,
      ...(checkpoint ? { checkpoint: JSON.parse(JSON.stringify(checkpoint)) as ContextCheckpoint } : {}),
    };
    // Persist first; commit to memory only after the write succeeds.
    await this.appendDurably(JSON.stringify(e) + "\n" + JSON.stringify({ type: "leaf", leafId: e.id }) + "\n");
    this.indexEntry(e);
    this.activeLeaf = e.id;
    this.revision++;
    this.persistLeaf();
    return e.id;
  }

  getBranch(leafId: string = this.activeLeaf): SessionEntry[] {
    const out: SessionEntry[] = [];
    const seen = new Set<string>();
    let cur: string | null = leafId;
    while (cur && !seen.has(cur)) {
      seen.add(cur);
      const e = this.entries.get(cur);
      if (!e) break;
      out.push(e);
      cur = e.parentId;
    }
    return out.reverse();
  }

  /** Source visibility follows the active branch. A retained synthetic checkpoint
   * may carry its evicted sources across a context-drop branch rewrite; it never
   * admits the dropped recent tail or unrelated branches. */
  getHistoryEntries(leafId: string = this.activeLeaf): MessageEntry[] {
    return this.expandHistorySources(this.getBranch(leafId));
  }
  private expandHistorySources(branch: SessionEntry[]): MessageEntry[] {
    const out: MessageEntry[] = [], seenMessages = new Set<string>(), seenCheckpoints = new Set<string>();
    const stack = [...branch].reverse();
    while (stack.length) {
      const e = stack.pop()!;
      if (e.type !== "message") continue;
      const checkpointId = e.message.meta?.ashubCheckpoint;
      const checkpoint = typeof checkpointId === "string" ? this.entries.get(checkpointId) : undefined;
      if (checkpoint?.type === "compaction") {
        if (seenCheckpoints.has(checkpoint.id)) continue;
        seenCheckpoints.add(checkpoint.id);
        const source = this.getBranch(checkpoint.parentId);
        const end = source.findIndex(entry => entry.id === checkpoint.firstKeptId);
        if (end >= 0) { stack.push(...source.slice(0, end).reverse()); continue; }
      }
      if (!seenMessages.has(e.id)) { seenMessages.add(e.id); out.push(e); }
    }
    return messageEntries(out);
  }

  buildMessages(leafId: string = this.activeLeaf): AgentMessage[] {
    return this.buildBranchWithIds(leafId).messages;
  }

  buildBranchWithIds(leafId: string = this.activeLeaf): { messages: AgentMessage[]; entryIds: (string | null)[] } {
    const { messages, entryIds } = this.readBranchContext(leafId);
    // The kernel owns the restored messages. It must not be able to mutate
    // nested tool arguments, content parts or metadata in the journal index.
    return { messages: JSON.parse(JSON.stringify(projectToolCalls(messages).messages)) as AgentMessage[], entryIds };
  }

  /** Unprojected comparison view. Callers must not mutate journal messages. */
  readBranchContext(leafId: string = this.activeLeaf): { messages: AgentMessage[]; entryIds: (string | null)[] } {
    const branch = this.getBranch(leafId);
    let compactionIdx = -1;
    for (let i = branch.length - 1; i >= 0; i--) {
      if (branch[i]!.type === "compaction") { compactionIdx = i; break; }
    }
    const messages: AgentMessage[] = [];
    const entryIds: (string | null)[] = [];
    let startIdx = 0;
    if (compactionIdx >= 0) {
      const c = branch[compactionIdx] as CompactionEntry;
      const firstKeptIdx = branch.findIndex((e) => e.id === c.firstKeptId);
      startIdx = firstKeptIdx >= 0 ? firstKeptIdx : 0;
      const sources = this.expandHistorySources(branch.slice(0, startIdx));
      const checkpoint = c.checkpoint;
      // Old journals stay readable. Invalid generated notes never become input.
      const memory = validateCheckpointMemory(checkpoint, new Set(sources.map(e => e.id)));
      const summary = memory ? renderMemory(sources, memory, checkpoint!.mode)
        : checkpoint ? renderMemory(sources, fallbackMemory(sources), "fallback") : renderEvictedSummary(branch, startIdx);
      messages.push({ role: "user", content: summary, ...(checkpoint ? { meta: { ashubCheckpoint: c.id } } : {}) });
      entryIds.push(null);
    }
    for (let i = startIdx; i < branch.length; i++) {
      const e = branch[i]!;
      if (e.type === "message") {
        messages.push(e.message);
        entryIds.push(e.id);
      }
    }

    return { messages, entryIds };
  }

  getPreview(): string {
    for (const e of this.entries.values()) {
      if (e.type === "message" && e.message.role === "user") {
        const txt = typeof e.message.content === "string" ? e.message.content : "";
        if (txt) return txt.slice(0, 80);
      }
    }
    return "(empty)";
  }

  private load(): void {
    try {
      this.meta = JSON.parse(fs.readFileSync(this.metaPath, "utf-8")) as SessionMeta;
    } catch { this.meta = { createdAt: 0 }; }
    let raw: string;
    try { raw = fs.readFileSync(this.entriesPath, "utf-8"); }
    catch (err) { if ((err as NodeJS.ErrnoException).code === "ENOENT") return; throw err; }
    // Detect a torn tail: a process killed mid-append leaves a final line
    // that lacks its trailing newline or fails to parse. Left in place, the
    // next append would glue onto it and the combined line would be skipped
    // as malformed, permanently losing entries. Truncate back to the end of
    // the last complete line.
    if (raw) {
      const lines = raw.split("\n");
      let lastIdx = lines.length - 1;
      if (lines[lastIdx] === "") lastIdx--;
      // Keep a complete final line even when it lacks its trailing newline:
      // a process killed mid-append can leave the buffer cut exactly between
      // the last entry and the "\n", and that entry is fully recoverable.
      // Only truncate when the tail genuinely fails to parse.
      let tailOk = lastIdx < 0;
      if (!tailOk) {
        try { JSON.parse(lines[lastIdx]!); tailOk = true; } catch { /* torn */ }
      }
      if (!tailOk && this.sealed) {
        raw = lines.slice(0, lastIdx).join("\n");
      } else if (!tailOk) {
        let keepBytes = 0;
        for (let i = 0; i < lastIdx; i++) keepBytes += Buffer.byteLength(lines[i]!) + 1;
        try {
          fs.truncateSync(this.entriesPath, keepBytes);
          console.warn(`[session-store] truncated ${Buffer.byteLength(raw) - keepBytes} torn byte(s) from tail of ${this.entriesPath}`);
          raw = lines.slice(0, lastIdx).join("\n");
        } catch (err) { throw new Error(`Cannot repair history tail: ${String(err)}`); }
      } else if (!this.sealed && !raw.endsWith("\n")) {
        // A complete final line that lost its trailing newline (torn between
        // the entry and the "\n") parses fine, but the file is left without a
        // newline.  Restore it so the next append doesn't glue its first line
        // onto this one — otherwise the combined line becomes malformed and
        // both entries are dropped on the next load().
        try { fs.appendFileSync(this.entriesPath, "\n"); }
        catch (err) { throw new Error(`Cannot repair history newline: ${String(err)}`); }
      }
    }
    let journalLeaf: string | undefined;
    for (const line of raw.split("\n")) {
      if (!line) continue;
      try {
        const record = JSON.parse(line);
        if (record.type === "leaf") {
          if (typeof record.leafId === "string") journalLeaf = record.leafId;
          continue;
        }
        const e = record as SessionEntry;
        if (!e.id) continue;
        this.entries.set(e.id, e);
        if (e.type === "session") this.rootId = e.id;
      } catch { /* skip malformed */ }
    }
    for (const entry of this.entries.values()) this.transcript.add(entry);
    try {
      this.activeLeaf = journalLeaf ?? fs.readFileSync(this.leafPath, "utf-8").trim();
      if (!this.entries.has(this.activeLeaf)) {
        // Leaf points at an entry missing from the file (e.g. dropped by the
        // torn-tail truncation above). Falling back to the root would make
        // the whole history invisible, so resume from the last entry instead.
        const fallback = this.lastEntryId();
        console.warn(`[session-store] leaf ${this.activeLeaf} not found in ${this.entriesPath}; falling back to ${fallback}`);
        this.activeLeaf = fallback;
      }
    } catch { this.activeLeaf = this.lastEntryId(); }
  }

  private lastEntryId(): string {
    let lastId = this.rootId;
    for (const e of this.entries.values()) lastId = e.id;
    return lastId;
  }

  private persistLeaf(): void {
    if (this.pendingHeader) return;
    // Cache only: the leaf commit in the JSONL is authoritative, including
    // explicit rewinds. Legacy sessions still use this file until their next write.
    try {
      fs.writeFileSync(this.leafPath, this.activeLeaf);
    } catch (err) {
      console.warn(`[session-store] persistLeaf failed for ${this.leafPath}: ${(err as Error).message}`);
    }
  }
  private persistMeta(): void {
    // The Hub owns its shared meta file and serializes those writes itself.
    if (this.externalMeta || this.pendingHeader) return;
    let existing: Record<string, unknown> = {};
    try { existing = JSON.parse(fs.readFileSync(this.metaPath, "utf-8")); } catch {}
    fs.writeFileSync(this.metaPath, JSON.stringify({ ...existing, ...this.meta }));
  }
}
