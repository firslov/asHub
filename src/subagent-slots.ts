type Release = () => void;

/** A source-conversation's FIFO queue. A released slot is transferred before
 * resolving its waiter, so a fresh launch cannot steal it during revalidation. */
export class SubagentSlots {
  #used = 0;
  #waiting = new Set<() => void>();
  constructor(private readonly limit: number) {}

  tryAcquire(): Release | undefined {
    if (this.#used >= this.limit || this.#waiting.size) return;
    this.#used++;
    return this.release();
  }

  acquire(signal: AbortSignal): Promise<Release | undefined> {
    if (signal.aborted) return Promise.resolve(undefined);
    const immediate = this.tryAcquire();
    if (immediate) return Promise.resolve(immediate);
    return new Promise(resolve => {
      const cleanup = () => {
        this.#waiting.delete(grant);
        signal.removeEventListener('abort', cancel);
      };
      const grant = () => { cleanup(); resolve(this.release()); };
      const cancel = () => { cleanup(); resolve(undefined); };
      this.#waiting.add(grant);
      signal.addEventListener('abort', cancel, { once: true });
    });
  }

  private release(): Release {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = this.#waiting.values().next().value;
      if (next) next(); else this.#used--;
    };
  }
}
