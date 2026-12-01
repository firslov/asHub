import { createHash } from 'node:crypto';

type Release = () => void;
type Lane = 'foreground' | 'child';
type Waiter = { signal?: AbortSignal; grant: (release: Release) => void; cancel: () => void };
type Queue = Map<string, Set<Waiter>>;
type Bucket = { used: number; children: number; streak: number; foreground: Queue; child: Queue };

/** Process-local concurrency slots, scoped to one endpoint/account. Reserve
 * capacity for foreground and rotate queued conversations within each lane. */
export class ModelAdmission {
  #buckets = new Map<string, Bucket>();
  constructor(private readonly limit = 12, private readonly maxChildren = 10) {}

  acquire(key: string, conversation: string, lane: Lane, signal?: AbortSignal): Promise<Release> {
    if (signal?.aborted) return Promise.reject(signal.reason);
    let bucket = this.#buckets.get(key);
    if (!bucket) {
      bucket = { used: 0, children: 0, streak: 0, foreground: new Map(), child: new Map() };
      this.#buckets.set(key, bucket);
    }
    const current = bucket;
    return new Promise((resolve, reject) => {
      const queue = current[lane];
      const entries = queue.get(conversation) ?? new Set<Waiter>();
      const remove = () => {
        entries.delete(waiter);
        if (!entries.size && queue.get(conversation) === entries) queue.delete(conversation);
        signal?.removeEventListener('abort', waiter.cancel);
      };
      const waiter: Waiter = {
        signal,
        grant: release => { remove(); resolve(release); },
        cancel: () => { remove(); reject(signal?.reason); this.drain(key, current); },
      };
      queue.set(conversation, entries);
      entries.add(waiter);
      signal?.addEventListener('abort', waiter.cancel, { once: true });
      this.drain(key, current);
    });
  }

  private drain(key: string, bucket: Bucket) {
    while (bucket.used < this.limit) {
      const child = bucket.child.size > 0 && bucket.children < this.maxChildren;
      const foreground = bucket.foreground.size > 0;
      if (!child && !foreground) break;
      // Prefer foreground but let a waiting child through after three
      // foreground grants when both lanes have capacity.
      const lane = child && (!foreground || bucket.streak >= 3) ? 'child' : 'foreground';
      const queue = bucket[lane];
      const [owner, entries] = queue.entries().next().value!;
      const waiter = entries.values().next().value!;
      queue.delete(owner);
      if (entries.size > 1) queue.set(owner, entries);
      bucket.used++;
      if (lane === 'child') { bucket.children++; bucket.streak = 0; }
      else bucket.streak = child ? bucket.streak + 1 : 0;
      let released = false;
      waiter.grant(() => {
        if (released) return;
        released = true;
        bucket.used--;
        if (lane === 'child') bucket.children--;
        this.drain(key, bucket);
      });
    }
    if (!bucket.used && !bucket.foreground.size && !bucket.child.size && this.#buckets.get(key) === bucket)
      this.#buckets.delete(key);
  }
}

/** No secret, model name, dynamic request body or proxy preference is used
 * as a queue label. Different credentials for the same origin may have
 * independent quota; Codex loopback ports instead share its account quota. */
export function modelCapacityKey(config?: { baseURL?: string; apiKey?: string }, codex?: { account?: string }): string {
  let origin = 'https://api.openai.com';
  if (config?.baseURL) {
    try { origin = new URL(config.baseURL).origin; }
    catch { origin = config.baseURL; }
  }
  return createHash('sha256').update(JSON.stringify(codex ? ['codex', codex.account || 'unknown'] : ['sdk', origin, config?.apiKey || ''])).digest('hex');
}

export const modelAdmission = new ModelAdmission();

/** Hold a slot only while opening/consuming one stream, not during the retry
 * owner's backoff or while a completed tool call is executed. */
export async function* withModelSlot<T>(key: string, conversation: string, lane: Lane,
  signal: AbortSignal | undefined, open: () => Promise<AsyncIterable<T>>): AsyncGenerator<T> {
  const release = await modelAdmission.acquire(key, conversation, lane, signal);
  try {
    signal?.throwIfAborted();
    yield* await open();
  } finally { release(); }
}
