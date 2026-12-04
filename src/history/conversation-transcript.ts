import type { AgentMessage, SessionEntry, ToolCall } from "./session-store.js";
import { isSystemNoteMessage, stripContextWrappers } from "./summarize.js";

const imageData = /^data:(image\/(?:png|jpeg|jpg|gif|webp));base64,([A-Za-z0-9+/]+={0,2})$/i;
function transcriptImages(content: unknown) {
  if (!Array.isArray(content)) return [];
  return content.flatMap(part => {
    const url = part?.type === 'image_url' ? part.image_url?.url : undefined;
    const match = typeof url === 'string' && url.length <= 8 * 1024 * 1024 + 40 ? imageData.exec(url) : null;
    return match ? [{mimeType: match[1]!, data: match[2]!}] : [];
  }).slice(0, 8);
}

export interface TranscriptEntry {
  readonly id: string;
  readonly role: "user" | "assistant";
  readonly content: unknown;
}

/** A view of one leaf. Pass only IDs known to be visible in this view (e.g.
 * from navigation or a verified cursor bound to this store and scope).
 * These methods are not branch membership checks. */
export interface TranscriptIndex {
  readonly latest: string | undefined;
  readonly latestUser: string | undefined;
  readonly latestAssistant: string | undefined;
  readonly scope: string;
  before(id: string): string | undefined;
  entry(id: string): TranscriptEntry | undefined;
  textEntry(id: string): { id: string; role: TranscriptEntry['role']; text: string; timestamp: number; imageCount: number; activity?: TranscriptActivity } | undefined;
  readonly trailingActivity?: TranscriptActivity;
  activityBefore(id: string): TranscriptActivity | undefined;
  /** IDs come from activity anchors or verified, scope-bound cursors. */
  toolResult(id: string): TranscriptToolResult | undefined;
  toolLink(id: string): (TranscriptActivity & { before?: string; callId?: string; userId?: string }) | undefined;
  image(id: string, index: number): { mimeType: string; data: string } | undefined;
}

export interface TranscriptActivity { id: string; count: number }
export interface TranscriptToolResult {
  id: string;
  before?: string;
  name: string;
  timestamp: number;
  input: string;
  output: string;
  imagesOmitted: number;
}

export function transcriptText(role: TranscriptEntry['role'], content: unknown): string {
  const text = typeof content === "string" ? content : Array.isArray(content) ? content.map(part => {
    if (typeof part === "string") return part;
    // Untyped text parts occur in old journals. Do not count typed thought,
    // tool, or media blocks as text even when they have a text property.
    if (!part || (part.type !== undefined && part.type !== "text" && part.type !== "input_text" && part.type !== "output_text")) return "";
    if (part.thought === true) return "";
    return typeof part.text === "string" ? part.text : typeof part.content === "string" ? part.content : "";
  }).join(" ") : "";
  return role === 'user' ? stripContextWrappers(text) : text;
}

function visibleRole(message: AgentMessage): TranscriptEntry['role'] | undefined {
  const { role, content, meta } = message;
  if ((role !== 'user' && role !== 'assistant') || isSystemNoteMessage(message) ||
      meta?.hubPlaceholder === true || typeof meta?.ashubCheckpoint === 'string') return;
  if (transcriptText(role, content).trim() || (role === 'user' && transcriptImages(content).length)) return role;
}

interface ToolRecord extends TranscriptActivity {
  readonly before?: string;
  readonly call?: ToolCall;
  readonly userId?: string;
  readonly timestamp: number;
  readonly message: AgentMessage;
}

interface Position {
  readonly latest?: string;
  /** Results since the last visible message. Each node belongs to exactly one journal path. */
  readonly activity?: ToolRecord;
  readonly batch?: { calls: ReadonlyMap<string, ToolCall | null>; userId?: string };
  readonly latestUser?: string;
  readonly latestAssistant?: string;
  /** Only used for non-leading legacy checkpoint markers, where imported
   * rows can have different predecessors than on their original branch. */
  readonly predecessors?: ReadonlyMap<string, string | undefined>;
}
const EMPTY: Position = {};

/** Append-only journal projection. Text navigation and tool detail use
 * separate links; a page of text never has to walk or serialize tool results. */
export class ConversationTranscript {
  private readonly positions = new Map<string, Position>();
  private readonly rows = new Map<string, { entry: TranscriptEntry; before: string | undefined; timestamp: number; activity?: ToolRecord }>();
  private readonly tools = new Map<string, ToolRecord>();
  private readonly checkpointPrefixes = new Map<string, Position | undefined>();

  constructor(private readonly entries: ReadonlyMap<string, SessionEntry>) {}

  add(e: SessionEntry): void {
    const parent = e.parentId === null ? EMPTY : this.positions.get(e.parentId) ?? EMPTY;
    let position = parent;
    if (e.type === "message" && e.message) {
      const marker = e.message.meta?.ashubCheckpoint;
      if (typeof marker === "string") {
        const prefix = this.checkpointPrefix(marker);
        if (prefix) {
          position = this.entries.get(e.parentId)?.type === "session"
            ? prefix : this.merge(parent, prefix);
        }
      } else {
        const role = visibleRole(e.message);
        if (role) {
          this.rows.set(e.id, { entry: { id: e.id, role, content: e.message.content }, before: parent.latest,
            timestamp: e.timestamp, activity: parent.activity });
          position = this.extend(parent, e.id, role);
        }
        if (e.message.role === 'assistant') {
          const batch = new Map<string, ToolCall | null>();
          for (const call of e.message.tool_calls ?? []) {
            if (typeof call?.id === 'string' && call.id) batch.set(call.id, batch.has(call.id) ? null : call);
          }
          if (batch.size || position.batch) position = { ...position, batch: batch.size ? { calls: batch, userId: parent.latestUser } : undefined };
        } else if (e.message.role === 'tool') {
          const activity: ToolRecord = { id: e.id, before: parent.activity?.id, count: (parent.activity?.count ?? 0) + 1,
            call: e.message.tool_call_id ? parent.batch?.calls.get(e.message.tool_call_id) ?? undefined : undefined,
            userId: parent.batch?.userId, timestamp: e.timestamp, message: e.message };
          this.tools.set(e.id, activity);
          position = { ...position, activity };
        }
      }
    }
    this.positions.set(e.id, position);
  }

  private extend(parent: Position, id: string, role: TranscriptEntry["role"]): Position {
    return {
      latest: id,
      latestUser: role === "user" ? id : parent.latestUser,
      latestAssistant: role === "assistant" ? id : parent.latestAssistant,
      batch: parent.batch,
      predecessors: parent.predecessors,
    };
  }

  private checkpointPrefix(id: string): Position | undefined {
    if (this.checkpointPrefixes.has(id)) return this.checkpointPrefixes.get(id);
    const checkpoint = this.entries.get(id);
    // Native journals write the source and checkpoint before a marker. Do
    // not follow forward references in ambiguous legacy checkpoint graphs.
    if (checkpoint?.type !== "compaction" || !this.positions.has(id)) return;
    const seen = new Set<string>();
    let cursor: string | null = checkpoint.parentId;
    while (cursor && !seen.has(cursor)) {
      const entry = this.entries.get(cursor);
      if (!entry) break;
      if (entry.id === checkpoint.firstKeptId) {
        const prefix = entry.parentId === null ? EMPTY : this.positions.get(entry.parentId);
        this.checkpointPrefixes.set(id, prefix);
        return prefix;
      }
      seen.add(cursor);
      cursor = entry.parentId;
    }
    this.checkpointPrefixes.set(id, undefined);
  }

  private previous(position: Position, id: string): string | undefined {
    const links = position.predecessors;
    return links?.has(id) ? links.get(id) : this.rows.get(id)?.before;
  }

  private merge(parent: Position, prefix: Position): Position {
    if (!parent.latest) return prefix;
    if (!prefix.latest) return parent;
    // Non-leading markers can overlap existing sources. Keep first occurrence
    // order, with branch-local links only for the imported rows.
    const seen = new Set<string>();
    for (let id: string | undefined = parent.latest; id !== undefined; id = this.previous(parent, id)) seen.add(id);
    const imported: string[] = [];
    for (let id: string | undefined = prefix.latest; id !== undefined; id = this.previous(prefix, id)) {
      if (!seen.has(id)) imported.push(id);
    }
    if (!imported.length) return parent;
    const predecessors = new Map(parent.predecessors);
    let position: Position = { ...parent, predecessors };
    for (const id of imported.reverse()) {
      predecessors.set(id, position.latest);
      position = this.extend(position, id, this.rows.get(id)!.entry.role);
    }
    return position;
  }

  view(leaf: string, scope: string): TranscriptIndex {
    const { latest, latestUser, latestAssistant, predecessors, activity } = this.positions.get(leaf) ?? EMPTY;
    const anchor = (value?: ToolRecord) => value && { id: value.id, count: value.count };
    return Object.freeze({
      latest, latestUser, latestAssistant, scope, trailingActivity: anchor(activity),
      activityBefore: (id: string) => anchor(this.rows.get(id)?.activity),
      before: (id: string) => predecessors?.has(id) ? predecessors.get(id) : this.rows.get(id)?.before,
      entry: (id: string) => {
        const row = this.rows.get(id)?.entry;
        // Return unprojected content without handing out a mutable journal object.
        return row && { ...row, content: structuredClone(row.content) };
      },
      textEntry: (id: string) => {
        const row = this.rows.get(id);
        return row && { id, role: row.entry.role, text: transcriptText(row.entry.role, row.entry.content), timestamp: row.timestamp,
          imageCount: row.entry.role === 'user' ? transcriptImages(row.entry.content).length : 0, activity: anchor(row.activity) };
      },
      toolLink: (id: string) => {
        const item = this.tools.get(id);
        return item && { id, count: item.count, before: item.before, callId: item.call?.id, userId: item.userId };
      },
      toolResult: (id: string) => {
        const item = this.tools.get(id);
        if (!item) return undefined;
        const { message, call, before, timestamp } = item;
        const content = Array.isArray(message.content) ? message.content.filter(p => p?.type !== 'image_url') : message.content;
        return { id, before, timestamp, name: typeof call?.function?.name === 'string' ? call.function.name
          : typeof message.name === 'string' ? message.name : '',
          input: typeof call?.function?.arguments === 'string' ? call.function.arguments : '',
          output: transcriptText('assistant', content),
          imagesOmitted: Array.isArray(message.content) ? message.content.filter(p => p?.type === 'image_url').length : 0 };
      },
      image: (id: string, imageIndex: number) => {
        const entry = this.rows.get(id)?.entry;
        return entry?.role === 'user' ? transcriptImages(entry.content)[imageIndex] : undefined;
      },
    });
  }
}
