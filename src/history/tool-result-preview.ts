import { createHash } from 'node:crypto';
import type { AgentMessage } from './session-store.js';
import { clipHeadTail } from '../unicode.js';

// Structured receipts, edits, permissions, images and provider-specific
// tool protocols keep their own semantics. Only bound large plaintext logs.
const logTools = new Set(['bash', 'read_file', 'grep', 'glob', 'ls']);
const threshold = 12_000;
interface Evidence { text: string; ref: string; preview?: string }
const cache = new WeakMap<object, Evidence>();
export const isTextLogTool = (name: unknown) => typeof name === 'string' && logTools.has(name);

function evidence(message: AgentMessage): Evidence | undefined {
  const text = message.content;
  if (message.role !== 'tool' || typeof text !== 'string' || text.length <= threshold) return;
  const existing = cache.get(message);
  if (existing?.text === text) return existing;
  // Content identity survives compaction/restore and reused provider call IDs.
  const item = { text, ref: createHash('sha256').update(JSON.stringify(text)).digest('hex') };
  cache.set(message, item);
  return item;
}

export function recallToolResult(messages: Iterable<AgentMessage>, ref: string): string | undefined {
  for (const message of messages) {
    const item = evidence(message);
    if (item?.ref === ref) return item.text;
  }
}

/** Only the assembled model request is projected; the live message list and
 * captures are unchanged. Stable per-result previews keep the cache prefix
 * stable, even when the kernel moves its dynamic envelope to another message. */
export function previewToolResults(messages: AgentMessage[]): AgentMessage[] {
  const names = new Map<string, string | undefined>();
  let result: AgentMessage[] | undefined;
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i]!;
    if (message.role === 'assistant') {
      names.clear();
      for (const call of message.tool_calls ?? []) {
        if (call?.id) names.set(call.id, names.has(call.id) ? undefined : call.function?.name);
      }
    }
    if (message.role !== 'tool' || !message.tool_call_id || !isTextLogTool(names.get(message.tool_call_id))) continue;
    const item = evidence(message);
    if (!item) continue;
    item.preview ??= `${clipHeadTail(item.text, 4400, 1400)}\n[asHub: output preview. Read the saved tool result with conversation_history({"toolResult":"${item.ref}"}); use nextOffset for later text.]`;
    result ??= messages.slice();
    result[i] = { ...message, content: item.preview };
  }
  return result ?? messages;
}
