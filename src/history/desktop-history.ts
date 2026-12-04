import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { TranscriptActivity, TranscriptIndex } from './conversation-transcript.js';
import { wellFormedText } from '../unicode.js';
import { isTextLogTool } from './tool-result-preview.js';

const cursorKey = randomBytes(32);
function mac(scope: string, value: string) { return createHmac('sha256', cursorKey).update(scope + ':' + value).digest().subarray(0, 16); }
function sign(index: TranscriptIndex, id: string, offset?: number): string {
  const value = offset === undefined ? id : `${id}.${offset}`;
  return `${value}.${mac(index.scope, value).toString('base64url')}`;
}
function authentic(index: TranscriptIndex, token: string, signature: string) {
  const expected = mac(index.scope, token.slice(0, token.lastIndexOf('.')));
  const supplied = Buffer.from(signature, 'base64url');
  return /^[\w-]{21}[AQgw]$/.test(signature) && supplied.length === expected.length && timingSafeEqual(supplied, expected);
}
function verify(index: TranscriptIndex, token: string, detail: boolean) {
  const m = /^([a-f0-9]{8})(?:\.(\d{1,15}))?\.([\w-]{22})$/.exec(token);
  if (!m || detail !== (m[2] !== undefined) || !authentic(index, token, m[3]!)) return;
  return { id: m[1]!, offset: Number(m[2] ?? 0) };
}

function chunk(text: string, offset: number, limit: number) {
  let end = Math.min(text.length, offset + limit);
  const next = text.charCodeAt(end);
  if (next >= 0xdc00 && next <= 0xdfff && text.charCodeAt(end - 1) >= 0xd800 && text.charCodeAt(end - 1) <= 0xdbff) end--;
  return { text: wellFormedText(text.slice(offset, end)), end };
}
const PREVIEW_LIMIT = 2048;
function previewLimit(text: string) {
  if (text.length <= PREVIEW_LIMIT) return PREVIEW_LIMIT;
  // Prefer a nearby complete paragraph, without picking a blank line inside
  // a fenced block. Scan only the fixed-size preview; unbroken text still
  // uses the hard limit and the exact same continuation protocol.
  const preview = text.slice(0, PREVIEW_LIMIT);
  let boundary = PREVIEW_LIMIT;
  let fence = '';
  for (const m of preview.matchAll(/^( {0,3})(`{3,}|~{3,})([^\r\n]*)\r?\n|^[ \t]*\r?\n/gm)) {
    const run = m[2];
    if (run) {
      if (!fence && (run[0] !== '`' || !m[3]!.includes('`'))) fence = run;
      else if (fence && run[0] === fence[0] && run.length >= fence.length && !m[3]!.trim()) fence = '';
    } else if (!fence) {
      const end = m.index + m[0].length;
      if (end >= PREVIEW_LIMIT / 2) boundary = end;
    }
  }
  return boundary;
}
function activityInfo(index: TranscriptIndex, activity?: TranscriptActivity) {
  return activity && { count: activity.count, cursor: sign(index, `${activity.id}.t`) };
}
const TOOL_PAGE = 12, TOOL_PREVIEW = 512;
function activityPage(index: TranscriptIndex, token: string) {
  const match = /^([a-f0-9]{8})\.(t|a|o)(?:\.(\d{1,15}))?\.([\w-]{22})$/.exec(token);
  if (!match || (match[2] === 't') !== (match[3] === undefined) || !authentic(index, token, match[4]!)) return;
  let id = match[1]!;
  if (match[2] !== 't') {
    const record = index.toolResult(id);
    const raw = match[2] === 'a' ? record?.input : record?.output;
    const offset = Number(match[3]);
    if (!raw || offset >= raw.length) return;
    const { text, end } = chunk(raw, offset, 8192);
    return { text, more: end < raw.length ? sign(index, `${id}.${match[2]}.${end}`) : null };
  }
  const records = [];
  for (let i = 0; id && i < TOOL_PAGE; i++) {
    const record = index.toolResult(id);
    if (!record) return;
    const preview = (raw: string, kind: 'a' | 'o') => {
      const { text, end } = chunk(raw, 0, TOOL_PREVIEW);
      return { text, more: end < raw.length ? sign(index, `${id}.${kind}.${end}`) : null };
    };
    records.push({ id, name: chunk(record.name, 0, 128).text, ts: record.timestamp,
      input: preview(record.input, 'a'), output: preview(record.output, 'o'), imagesOmitted: record.imagesOmitted });
    id = record.before ?? '';
  }
  return { records: records.reverse(), more: id ? sign(index, `${id}.t`) : null };
}

function row(index: TranscriptIndex, id: string) {
  const m = index.textEntry(id);
  if (!m) return undefined;
  const raw = m.text;
  const { text, end } = chunk(raw, 0, m.role === 'assistant' ? previewLimit(raw) : PREVIEW_LIMIT);
  const images = Array.from({length:m.imageCount}, (_, i) => sign(index, `${id}.i.${i}.0`));
  const activity = activityInfo(index, m.activity);
  return { id, role: m.role, text, ts: m.timestamp, ...(images.length ? {images} : {}), ...(activity ? {activity} : {}),
    ...(end < raw.length ? { more: sign(index, id, end) } : {}) };
}
export function historyPage(index: TranscriptIndex, token: string, detail: boolean) {
  const image = detail && /^([a-f0-9]{8})\.i\.([0-7])\.(\d{1,7})\.([\w-]{22})$/.exec(token);
  if (image) {
    if (!authentic(index, token, image[4]!)) return;
    const value = index.image(image[1]!, Number(image[2]));
    const offset = Number(image[3]);
    if (!value || offset >= value.data.length) return;
    const end = Math.min(value.data.length, offset + 128 * 1024);
    return { image: {mimeType:value.mimeType, data:value.data.slice(offset,end)},
      more: end < value.data.length ? sign(index, `${image[1]}.i.${image[2]}.${end}`) : null };
  }
  if (detail && /^[a-f0-9]{8}\.[tao]\./.test(token)) return activityPage(index, token);
  const cursor = verify(index, token, detail);
  if (!cursor) return undefined;
  if (detail) {
    const m = index.textEntry(cursor.id);
    if (!m) return undefined;
    const raw = m.text;
    if (cursor.offset >= raw.length) return undefined;
    const {text, end} = chunk(raw, cursor.offset, 8192);
    return { text, more: end < raw.length ? sign(index, cursor.id, end) : null };
  }
  const messages = [];
  let id: string | undefined = cursor.id;
  for (let i = 0; id && i < 16; i++, id = index.before(id)) {
    const message = row(index, id);
    if (message) messages.push(message);
  }
  return { messages: messages.reverse(), before: id ? sign(index, id) : null };
}

// The bounded diagnostic replay is independent of the original message window.
// Neither reads the model's compacted prompt as a visible message.
const FIRST_PAGE_MESSAGES = 24;
const MAX_FRAMES = 320;
const MAX_BYTES = 256 * 1024;
const MAX_FRAME = 48 * 1024;
// Small checkpoint markers should not compete with large tool payloads for the
// same replay budget. Only recover within the cut's current prose/turn gap.
const CHECKPOINT_LOOKBACK = 2048;
const MAX_RECOVERED_CHECKPOINTS = 8;
const MAX_RECOVERED_FRAME = 2048;
const compactionBoundaries = new Set(['agent:query', 'agent:processing-start', 'agent:processing-started', 'agent:processing-done',
  'agent:cancelled', 'agent:error', 'hub:branch-switched']);
function data(frame: string) {
  const start = frame.startsWith('data: ') ? 6 : frame.indexOf('\ndata: ') + 7;
  try { return JSON.parse(frame.slice(start).trimEnd()); } catch { return undefined; }
}
function compactionBoundary({frame, name}: {frame: string; name: string}) {
  if (compactionBoundaries.has(name)) return true;
  if (name !== 'agent:response-segment' && name !== 'agent:response-done') return false;
  const payload = data(frame)?.payload;
  const text = name === 'agent:response-segment' ? payload?.text : payload?.response;
  return typeof text === 'string' && text.trim().length > 0;
}
function compactionGap(frame: string) {
  // Keep ordering/cursor identity without replaying prose already in the
  // transcript or creating false starts/terminals for the reconstructed UI.
  const meta = data(frame)?.meta;
  return `${frame.slice(0, frame.indexOf('\ndata: '))}\ndata: ${JSON.stringify({meta: {...meta, name: 'hub:compaction-gap'}, payload: {}})}\n\n`;
}
const ownsTerminal = new Set(['agent:processing-done', 'agent:cancelled', 'agent:error']);
type ReplayItem = { frame: string; name: string };
const recordKey = (userId: string, callId: string) => JSON.stringify([userId, callId]);

function recentToolRecords(index: TranscriptIndex, anchors: (TranscriptActivity | undefined)[]) {
  const result = new Map<string, string | null>();
  let remaining = MAX_FRAMES;
  const seen = new Set<string>();
  for (const anchor of anchors) {
    for (let id = anchor?.id; id && remaining-- > 0 && !seen.has(id);) {
      seen.add(id);
      const link = index.toolLink(id);
      if (!link) break;
      if (link.userId && link.callId) {
        const key = recordKey(link.userId, link.callId);
        result.set(key, result.has(key) ? null : id);
      }
      id = link.before;
    }
    if (remaining <= 0) break;
  }
  return result;
}

/** Only exact overlaps of successful text logs in a closed, identified turn.
 * Keep active, specialized, failed and ambiguous activity in the SSE path. */
function coverToolLogs(index: TranscriptIndex, tools: ReplayItem[], userId: string,
  durableCalls: Map<string, string | null>, covered: Set<ReplayItem>) {
  if (!durableCalls.size) return;
  const calls = new Map<string, ReplayItem[]>();
  for (const item of tools) {
    const id = data(item.frame)?.payload?.toolCallId;
    if (typeof id !== 'string') continue;
    let list = calls.get(id);
    if (!list) calls.set(id, list = []);
    list.push(item);
  }
  for (const [call, items] of calls) {
    const id = durableCalls.get(recordKey(userId, call));
    if (!id || items[0]?.name !== 'agent:tool-started' || items.at(-1)?.name !== 'agent:tool-completed' ||
        items.slice(1, -1).some(item => item.name !== 'agent:tool-output' && item.name !== 'agent:tool-output-chunk')) continue;
    const start = data(items[0].frame)?.payload, end = data(items.at(-1)!.frame)?.payload;
    if (!isTextLogTool(start?.name) || end?.exitCode !== 0 || end.isError || end.cancelled || end.subagentOutcome ||
        typeof end.rawOutput !== 'string') continue;
    const record = index.toolResult(id);
    if (record && record.name === start.name && !record.imagesOmitted && record.output === end.rawOutput) {
      for (const item of items) covered.add(item);
    }
  }
}

/** Join legacy SSE to journal rows only inside a turn with a verified user
 * ID, by checking the entire ordered reply, never by searching for matching
 * snippets elsewhere. Preserve unmatched/unfinished tails. */
function projectTranscript(items: ReplayItem[], index: TranscriptIndex,
  ownerBeforeCut: (tags: Map<string, string>) => string | undefined,
  durableCalls: Map<string, string | null>) {
  const tags = new Map<string, string>();
  for (const item of items) if (item.name === 'agent:query-tagged') {
    const p = data(item.frame)?.payload;
    if (typeof p?.queryId === 'string' && typeof p.entryId === 'string') tags.set(p.queryId, p.entryId);
  }
  const expected = new Map<string, string>();
  const indexed = [];
  for (let id = index.latest, i = 0; id && i < MAX_FRAMES + FIRST_PAGE_MESSAGES; i++, id = index.before(id)) indexed.push(id);
  let reply: string[] = [];
  for (const id of indexed) {
    const row = index.textEntry(id);
    if (!row) continue;
    if (row.role === 'assistant') { reply.push(row.text); continue; }
    expected.set(id, reply.reverse().join(''));
    reply = [];
  }
  const covered = new Set<ReplayItem>();
  let userId: string | undefined, segments: ReplayItem[] = [], final: ReplayItem[] = [], tools: ReplayItem[] = [];
  let mayContinueCutTurn = true;
  const finish = (closed = false) => {
    if (closed && userId && expected.has(userId)) coverToolLogs(index, tools, userId, durableCalls, covered);
    // A mid-turn durable capture can cover a prefix, not the live tail.
    // Require alignment from the verified user boundary and cover only
    // whole segments; a similar answer in another turn never qualifies.
    const stored = userId && expected.get(userId);
    if (stored) {
      let offset = 0;
      for (const [i, segment] of segments.entries()) {
        const text = data(segment.frame)?.payload?.text;
        if (typeof text !== 'string' || !stored.startsWith(text, offset)) break;
        offset += text.length;
        if (offset === stored.length) {
          for (const row of segments.slice(0, i + 1)) covered.add(row);
          for (const row of final) if (data(row.frame)?.payload?.response === stored) covered.add(row);
          break;
        }
      }
    }
    userId = undefined; segments = []; final = []; tools = [];
  };
  for (const item of items) {
    if (item.name === 'agent:query') {
      mayContinueCutTurn = false;
      const p = data(item.frame)?.payload;
      if (p?.command) continue;
      finish();
      userId = p?.entryId ?? tags.get(p?.queryId);
      if (userId && index.textEntry(userId)?.role === 'user') covered.add(item);
      else userId = undefined;
    } else if (item.name === 'agent:response-segment') {
      if (mayContinueCutTurn) {
        userId = ownerBeforeCut(tags);
        mayContinueCutTurn = false;
      }
      const p = data(item.frame)?.payload;
      const row = typeof p?.entryId === 'string' && index.textEntry(p.entryId);
      if (row && row.role === 'assistant') covered.add(item);
      segments.push(item);
    } else if (item.name === 'agent:response-done') {
      mayContinueCutTurn = false;
      final.push(item);
    } else if (ownsTerminal.has(item.name) || item.name === 'hub:branch-switched') {
      mayContinueCutTurn = false;
      // A stop closes the turn before its cleanup processing-done arrives.
      // coverToolLogs still requires an individually successful, exact match;
      // pending, cancelled, failed and richer diagnostics stay in the replay.
      finish(item.name === 'agent:processing-done' || item.name === 'agent:cancelled');
    } else if (item.name === 'agent:tool-started' || item.name === 'agent:tool-completed' ||
        item.name === 'agent:tool-output' || item.name === 'agent:tool-output-chunk') {
      tools.push(item);
    }
  }
  finish();
  return items.flatMap(item => {
    if (!covered.has(item)) return [item];
    // Preserve a hidden boundary for the grouping reducer, not a false turn
    // or reply. Original text and controls come from the durable row.
    return compactionBoundary(item) ? [{frame: compactionGap(item.frame), name:'hub:compaction-gap'}] : [];
  });
}
export function desktopHistory(frames: readonly string[], nameOf: (frame: string) => string, index?: TranscriptIndex,
  active = false) {
  const selected: Array<{ frame: string; name: string }> = [];
  let bytes = 0, intact = true, scan = frames.length - 1;
  for (; scan >= 0 && frames.length - scan <= MAX_FRAMES; scan--) {
    const frame = frames[scan]!;
    const name = nameOf(frame);
    if (frame.length > MAX_FRAME || Buffer.byteLength(frame) > MAX_FRAME) { intact = false; break; }
    bytes += Buffer.byteLength(frame);
    if (bytes > MAX_BYTES) break;
    selected.push({frame, name});
    // Only diagnostics use this byte/frame budget. Conversation rows come
    // from the branch transcript even when none of its SSE frames fit.
  }
  // Walk only the omitted tool-only gap at the physical cut. A newer
  // retained query doesn't change whether this older gap has boundaries.
  const first = selected.at(-1);
  if (scan >= 0 && (!first || !compactionBoundary(first))) {
    const marker = 'hub:compaction-marker';
    const seen = new Set(selected.filter(item => item.name === marker).map(item => data(item.frame)?.payload?.checkpointId).filter(Boolean));
    const recovered: Array<{ frame: string; name: string; index: number }> = [];
    const byId = new Map<string, typeof recovered[number]>();
    for (let i = scan; i >= 0 && scan - i < CHECKPOINT_LOOKBACK; i--) {
      const frame = frames[i]!;
      const name = nameOf(frame);
      if (compactionBoundary({frame, name})) break;
      if (name !== marker || frame.length > MAX_RECOVERED_FRAME || Buffer.byteLength(frame) > MAX_RECOVERED_FRAME) continue;
      const id = data(frame)?.payload?.checkpointId;
      const existing = id && byId.get(id);
      if (existing) { existing.frame = frame; existing.index = i; continue; }
      if (recovered.length >= MAX_RECOVERED_CHECKPOINTS || (id && seen.has(id))) continue;
      const item = {frame, name, index:i};
      if (id) byId.set(id, item);
      recovered.push(item);
    }
    selected.push(...recovered.sort((a,b) => b.index - a.index));
  }
  const context = [];
  let older = index?.latest;
  if (index) for (let i = 0; older && i < FIRST_PAGE_MESSAGES; i++, older = index.before(older)) {
    const message = row(index, older);
    if (message) context.push(message);
  }
  context.reverse();
  // Inspect the original frames for a terminal even when their prose has
  // already been materialized by the independent transcript snapshot.
  const latestActivity = selected.find(({name}) => ownsTerminal.has(name) || name === 'agent:tool-started' || name === 'agent:response-segment');
  const timeline = selected.reverse();
  const ownerBeforeCut = (tags: Map<string, string>) => {
    // Read only a bounded amount of metadata behind the cut. If there was
    // omitted prose or a prior terminal, the surviving segments are not a
    // provable prefix. Leave them intact instead of matching by text alone.
    for (let i = scan; i >= 0 && scan - i < CHECKPOINT_LOOKBACK; i--) {
      const frame = frames[i]!;
      const name = nameOf(frame);
      if (name === 'agent:query' || name === 'agent:query-tagged') {
        if (frame.length > MAX_FRAME) return undefined;
        const p = data(frame)?.payload;
        if (name === 'agent:query') return p?.command ? undefined : p?.entryId ?? tags.get(p?.queryId);
        if (typeof p?.queryId === 'string' && typeof p.entryId === 'string' && !tags.has(p.queryId)) tags.set(p.queryId, p.entryId);
      } else if (ownsTerminal.has(name) || name === 'agent:response-segment' || name === 'agent:response-done' || name === 'hub:branch-switched') {
        return undefined;
      }
    }
  };
  const durableCalls = index && !active && timeline.some(item => item.name === 'agent:tool-started')
    ? recentToolRecords(index, [index.trailingActivity, ...context.map(row => index.activityBefore(row.id)).reverse()]) : new Map();
  return {
    frames: (index?.latest ? projectTranscript(timeline, index, ownerBeforeCut, durableCalls) : timeline).map(item => item.frame),
    seal: !active && !!latestActivity && !ownsTerminal.has(latestActivity.name),
    metadata: {
      boundary: index?.scope,
      canonical: !!index,
      before: index && older ? sign(index, older) : null,
      context,
      activity: index && activityInfo(index, index.trailingActivity),
      limited: !intact || scan >= 0,
    },
  };
}
