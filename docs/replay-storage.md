# Replay persistence and flow control

The authoritative conversation tree, capture rules and branch identifiers remain
unchanged. Replay files remain the existing SSE text format. The host now owns one
replay writer per live session, with one active write and one latest pending
snapshot. Superseded pending snapshots share the later write's completion;
serialization happens only when admitted to disk work.

An unchanged frame prefix is appended as a delta. A query tag edit, rewind,
compaction, branch replacement or externally changed file uses an atomic full
replacement. ACP keeps the atomic replacement path. A replay checkpoint records
its existing `leaf` plus committed UTF-8 byte length and SHA-256. Startup ignores
uncommitted appended bytes; a mismatched snapshot/checkpoint preserves recovery
copies and rebuilds the current branch from the conversation tree. Legacy
leaf-only checkpoints remain readable. Write failures retain the in-memory source
and retry a complete snapshot; they do not blindly repeat a possibly partial
append. Archive still refuses to discard unsaved history. These are application
crash guarantees, not filesystem/power-loss guarantees.

Each SSE connection has one ordered writer. Historical sources are consumed in
bounded batches; socket backpressure pauses them until `drain`. Live frames are
admitted behind the captured historical batch and replay-end marker before the
request yields, so a slow replay cannot lose events or reorder the stream. Slow
consumers have bounded live backlog and a drain deadline; closing them does not
block another client or conversation. Branch rebuilds use the same writer.

### Desktop and remote conversation window

Model compaction appends a presentation marker to the existing replay; it does
not replace the rendered conversation or expire an older-message cursor. A real
rewind, fork, or context drop still replaces the branch and invalidates cursors.
Native agent tabs initially show the latest 24 visible user/assistant messages
from the current branch, including image-only user messages. Live messages can
append normally. Reconnects refresh the latest window without discarding
already-read earlier pages when the refreshed window overlaps the loaded range.
A bounded diagnostic replay is independent of this window: it takes up to 320
frames and 256 KiB of recent activity, with small nearby checkpoint markers and
still-pending permission requests retained separately. Original text is never
reconstructed from the model's compacted prompt.

Each `View earlier messages` request prepends at most 16 messages. The reader
can load more of a long message or view its stored images via signed chunk
cursors scoped to the current branch and host process. The in-memory predecessor
index is built when the existing journal is hydrated and updated on append;
paging does not scan past tool results or start a model. Saved tool results
are indexed on the same branch, independently of recent SSE and compaction.
Open a collapsed activity section to fetch up to 12 records with short text
previews, then read arguments or output in chunks. Unpersisted starts, SSE-only
activity, and tool images are not reconstructed from journal text. Only proved
closed text-log overlaps are removed from recent replay, including successful
calls completed before a turn was stopped. Unfinished, differing or richer
SSE activity keeps its existing presentation. On stop, the host flushes partial
reply text before the cancellation event. While a direct stop is still settling,
a new submit returns a retryable conflict without creating a query or queue entry:
bridge events without a turn ID cannot then stop the next reply. Historical replies retain Markdown
headings and labels: workspace file and image references open their own
conversation’s normal preview on demand; replay itself does not fetch images
or activate external links. Cold disk restore is unchanged.
The remote web client opts in and uses the existing shared conversation grant.
Old publishers and clients keep their legacy transport modes; archived history
remains a separate read-only view.

Verification: `tests/replay-writer.cjs`, `tests/replay-recovery.cjs`,
`tests/sse-writer.cjs`, `tests/http-replay-flow.cjs`, and the existing history,
rewind, archive, queue and compaction suites. The long-history fixture measures
bytes written rather than assuming a production latency improvement.
