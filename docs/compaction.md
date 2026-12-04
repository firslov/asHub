# Context compaction

asHub owns the compaction policy through the kernel's existing
`conversation:request-budget` hook and `conversation:compact` advisor.
The kernel applies the budget before sending native Ash requests and still
owns turn execution and termination. This change does not add goals, automatic continuation,
background wakeups, cross-conversation memory or permission changes.

## Context retained

- Historical user text is preserved in chronological order with original source
  IDs, excluding runtime query-context wrappers. It is quoted as historical data,
  not elevated to new instructions. Later user corrections take precedence;
  task-specific requests do not become permanent rules. This conservative first
  version does not let a summarizer silently decide which user requirements to
  delete. Quoted documents and cross-conversation messages retain their original
  authority.
- Structured working notes separate goal, open work, next steps and blockers
  from historical findings, decisions and failed attempts. They remain fallible
  notes, not completion evidence or authorization.
- Recent complete tool interactions stay intact in the live context and journal.
  A cut cannot separate a parallel tool batch from its results, even with an
  interleaved user message. For model requests with the native history reader
  visible, a large plaintext file/search/shell result gets the same head/tail
  preview and content reference on every request. The original saved text can
  be read in bounded pages, including before turn-end capture. Images, structured
  receipts and other tools keep their existing behavior.
- Original messages and attachments remain in the append-only session tree.
  `conversation_history` can browse/search the active branch, expand source text
  and tool arguments, and recall a selected persisted inline image on a vision
  model. It cannot read unrelated branches or other sessions.

## Planning and generation

Native Ash budgets use the assembled input: system prompt, dynamic context,
model messages and visible tool schemas. Message metadata is excluded and images
count as estimated image tokens rather than Base64 text. For the managed Codex
transport, the native encrypted reasoning field is counted separately in bytes,
not as plain prompt text; it stays intact on the wire. This does not assume its
underlying reasoning costs zero tokens. Recent provider-reported usage for the
same model and endpoint can raise the estimate (bounded to 2×), and the provider's
actual overflow response remains authoritative. Request-byte diagnostics stay
separate from estimated and reported token counts.
The outbound completion ceiling is the smallest of the model cap, the remaining
turn allowance, and one quarter of the context window. Automatic compaction is
triggered above 85% of the resulting prompt allowance by default, targeting 60%;
explicit thresholds and the automatic enable/disable setting are respected.
Manual compaction uses the same budget, with an optional explicit target capped
at the prompt allowance. A pre-stream overflow may trigger one emergency retry
per turn, only if the rebuilt request fits the estimated prompt allowance and
frees at least 5% and 128 estimated tokens. It is not retried again if that
request fails. Unmanaged kernel clients keep their existing policy.

The planner includes fixed request overhead, protected user text, notes and a
recent tail. Preserving user input and complete tool exchanges can prevent
reaching the requested target.

Only an eligible compaction makes a tool-free summary request on the current
model and provider. It uses low reasoning effort when the model's known profile
supports it; otherwise it leaves the provider default. The request preserves
the session's network policy and uses a separate provider session header where
available. Summary text is not emitted as an assistant reply.

The input is incremental: previous validated notes plus a bounded recent window
of newly evicted records. Earlier omitted records remain recoverable. Input is
limited to 32,000 estimated tokens and the remaining window after the summary
output cap and a small safety margin. Summary output is capped separately at
8,192 tokens, the active model's output cap, and one quarter of its window. The
stream also has a 24,000-character cap and a 90-second deadline.
The prompt and validator share limits: 1–24 items total, at most 12 per array,
1–6 supplied source IDs per item, at most 900 UTF-16 code units per item's text
before trimming and 8,000 across all item texts after trimming. Individual
arrays may be empty. Cancellation
and bridge closure abort the request. Existing transport retries remain bounded
by this deadline; no new agent retry/continuation loop is introduced.

Invalid, oversized, incomplete or unavailable summaries use deterministic,
source-backed fallback notes. Earlier open work remains explicitly unverified
rather than being treated as finished. Unchanged unproductive contexts do not
repeat paid summary calls. Structured validation checks shape, size and source
membership; it cannot prove semantic correctness.

## Persistence and isolation

A versioned checkpoint is stored in the existing compaction journal entry. Raw
history is not rewritten. Startup rebuilds the same notes without calling a
model. Legacy compaction entries retain their original rendering behavior.

Generation runs outside the context lock. Commit verifies the source leaf,
monotonic revision, model identity, live message fingerprint and durable
alignment. A second check after journal I/O catches cancellation or messages
arriving while writing. Failed context replacement rolls back the leaf and live
view; unrecoverable rollback closes the bridge instead of continuing with a
mixed state. Managed-tree failures do not fall through to the kernel's separate
rolling-history compactor.

Rewind/fork use their own branch checkpoint. When context deletion rewrites a
branch while retaining its synthetic summary, an internal source marker preserves
access to that summary's evicted evidence only, not the deleted recent tail.
Removing the summary removes that source access. Desktop and remote use the same
backend checkpoint and existing replay/compaction-marker protocol. Duplicate
checkpoint IDs display once. Checkpoints in the same turn without intervening
visible prose share one expandable card, with individual timestamps and stats.
The recent replay can restore up to eight small markers from an omitted tool-only
gap, without crossing another turn, prose, or branch boundary. This does not
change the model projection or add markers to older text-only pages.

`$AGENT_SH_HOME/logs/compaction.jsonl` (normally `~/.agent-sh/logs/compaction.jsonl`)
records outcome, reason code, mode, leaf/revision, token estimates and elapsed
time. `summary-invalid` also reports an allowlisted `summaryValidation` category
(e.g. `invalid-json`, `unknown-source` or `token-limit` for a provider-reported
truncation); it does not include the rejected content or source IDs from the
response. The log rotates at 2 MiB and
never contains prompts, summaries, exception text, URLs or credentials. Input
token counts here are estimates, not billing usage.

## Limits

Very large user inputs can exhaust the protected budget. In that case compaction
may be skipped rather than silently removing requirements; the kernel's existing
overflow handling still applies. Semantic summarization adds cost and delay at
compaction boundaries, and changing context can reduce cache reuse on the next
request. This does not guarantee that a model follows every retained instruction
or completes a task before ending its turn.

## Verification

`npm run test:compaction` builds and runs deterministic source/persistence tests
and an actual AshBridge/kernel integration against a local mock model server.
Coverage includes repeated compaction, instruction tails and corrections, images,
tool boundaries, invalid summaries, source isolation, restart, context deletion,
rewind, cancellation, disk failure and concurrent writes. The fixture explicitly
blocks nonlocal model traffic. These tests establish mechanical behavior; real
long-task quality and total cost still require observation with actual models.
