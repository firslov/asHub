import { SubagentBudgetError, type ChildUsage, type SubagentUsage } from './subagent-usage.js';

const tokenCount = (value: unknown) =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;

/** One model attempt on an already-admitted transport slot. Preserve the
 * kernel's per-child max_tokens; reject before dispatch when the shared budget
 * cannot cover it. The raw terminal usage is independent of the kernel's
 * eventual decision to commit or discard the assistant message. */
export async function* runSubagentModelAttempt<T>(usage: SubagentUsage, maximum: number | undefined,
  signal: AbortSignal | undefined, open: () => Promise<AsyncIterable<T>>,
  onBudgetStop: (error: SubagentBudgetError) => void): AsyncGenerator<T> {
  signal?.throwIfAborted();
  const limit = maximum === undefined ? 65_536 : maximum;
  let settle: () => void;
  let reported: Partial<ChildUsage> | undefined;
  try {
    if (!Number.isSafeInteger(limit) || limit <= 0) throw new SubagentBudgetError('no valid completion allowance');
    settle = usage.reserveAttempt(limit, signal, () => reported);
  } catch (error) {
    if (error instanceof SubagentBudgetError) onBudgetStop(error);
    throw error;
  }
  try {
    usage.recordClientAttempt();
    for await (const chunk of await open()) {
      signal?.throwIfAborted();
      const raw = (chunk as { usage?: { prompt_tokens?: unknown; completion_tokens?: unknown;
        prompt_tokens_details?: { cached_tokens?: unknown } } } | null)?.usage;
      if (raw) {
        const input = tokenCount(raw.prompt_tokens);
        const output = tokenCount(raw.completion_tokens);
        // Match the kernel subagent endpoint's OpenAI-shaped cache decoder;
        // don't infer cache hits from provider-specific fields.
        const cached = tokenCount(raw.prompt_tokens_details?.cached_tokens);
        if (input !== undefined || output !== undefined || cached !== undefined) {
          reported ??= {};
          if (input !== undefined) reported.prompt_tokens = input;
          if (output !== undefined) reported.completion_tokens = Math.max(reported.completion_tokens ?? 0, output);
          if (cached !== undefined) reported.cached_tokens = cached;
        }
      }
      yield chunk;
    }
  } finally { settle(); }
}
