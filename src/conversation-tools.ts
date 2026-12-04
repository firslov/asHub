import type { ConversationAccess } from "./bridges/types.js";
import { MAX_TASK_WAIT_MS, MODEL_WAIT_MS, type TaskWaitUntil } from './collaboration.js';
import type { ToolDefinition } from "agent-sh";
import { unicodeSlice } from "./unicode.js";

function taskPageContent(page: unknown) {
  // The access layer already pages text at 8,000 UTF-16 units. With a bounded
  // error preview, even worst-case JSON escaping leaves the page readable
  // under the kernel's 100 KB cap without changing offsets or stored data.
  if (page && typeof page === "object" && "error" in page &&
      typeof page.error === "string" && page.error.length > 1000) {
    return JSON.stringify({ ...page, error: unicodeSlice(page.error, 0, 1000), errorTruncated: true });
  }
  return JSON.stringify(page);
}

export function conversationTools(access: ConversationAccess): ToolDefinition[] {
  const tools: ToolDefinition[] = ["list", "read", "send"].map(action => ({
    name: `conversation_${action}`,
    description: action === "list" ? "List available conversations in this conversation's project. Contexts remain independent."
      : action === "read" ? "Read recent user/assistant text from another conversation in the same project. Tool logs and attachments are omitted; long messages are truncated."
      : "Send a message to another conversation in the same project within the user's authorized task. Starts or queues a turn. If a requestKey was supplied, reuse the exact key, recipient and message on retry. A receipt is not the result. Never automatically reply to received messages.",
    readOnly: action !== "send",
    input_schema: {
      type: "object", properties: action === "list" ? {} : {
        id: { type: "string", description: "Exact conversation ID from conversation_list" },
        ...(action === "read" ? { limit: { type: "integer", minimum: 1, maximum: 40, description: "Recent messages; default 10" } } : {
          message: { type: "string", maxLength: 8000 },
          requestKey: { type: "string", pattern: "^[A-Za-z0-9_-]{8,100}$", description: "Optional stable identifier for one dispatch. Reuse only for the same attempt." },
        }),
      }, required: action === "list" ? [] : action === "read" ? ["id"] : ["id", "message"],
    },
    async execute(args, _onChunk, ctx) {
      try {
        if (ctx?.signal?.aborted) throw new Error("Cancelled");
        const a = args as { id: string; limit?: number; message: string; requestKey?: string };
        const result = action === "list" ? access.list() : action === "read" ? await access.read(a.id, a.limit ?? 10, ctx?.signal) : await access.send(a.id, a.message, ctx?.signal, a.requestKey);
        return { content: JSON.stringify(result), exitCode: 0, isError: false };
      } catch (e) { return { content: String(e), exitCode: 1, isError: true }; }
    },
  }));
  tools.push({
    name: "conversation_task", readOnly: true,
    description: "Read the full user-visible transcript of a collaboration task returned by conversation_send. Prefer conversation_wait for concise delivery results. Optionally wait up to 30 seconds for completion. Read all output using nextOffset while hasMore is true; contexts and tool logs are not copied. Completed means the recipient turn ended, not that its claims have been verified.",
    input_schema: { type: "object", properties: {
      id: { type: "string", description: "Task ID from conversation_send" },
      offset: { type: "integer", minimum: 0, description: "Result character offset; use returned nextOffset" },
      waitMs: { type: "integer", minimum: 0, maximum: 30000, description: "Wait for completion; default 0" },
    }, required: ["id"] },
    async execute(args, _onChunk, ctx) {
      try {
        const a = args as { id: string; offset?: number; waitMs?: number };
        ctx?.signal?.throwIfAborted();
        return { content: taskPageContent(await access.task(a.id, a.offset ?? 0, a.waitMs ?? 0, ctx?.signal)), exitCode: 0, isError: false };
      } catch (e) { return { content: String(e), exitCode: 1, isError: true }; }
    },
  });
  tools.push({
    name: "conversation_wait", readOnly: true, showOutput: true, maxResultBytes: 128000,
    description: "Wait for any of 1–16 tasks, a blocking notification, steering input, or a deadline (default 10 min, max 20 min). Do not poll on a short timer. Use until:all only when no successful individual delivery can unlock work before the whole group finishes; failures, missing deliveries, unresolved issues and urgent events still return early. No intermediate model calls while waiting. Pass all returned cursors to avoid repeats; use waitMs:0 only for a snapshot or to drain hasMore pages. attention/input is not completion; handle the event before waiting again. deadlineReached may accompany partial deliveries in all mode. delivery:null means no explicit delivery; use conversation_task for the original transcript. Completion is not verification.",
    input_schema: { type: "object", properties: {
      targets: { type: "array", minItems: 1, maxItems: 16, items: { type: "object", properties: {
        id: { type: "string", description: "Task ID from conversation_send" },
        afterRevision: { type: "integer", minimum: 0, description: "Use the cursor returned for this task" },
        afterState: { type: "string", enum: ["queued", "running", "completed", "failed", "cancelled", "interrupted"], description: "Preserve the returned state cursor across restarts" },
      }, required: ["id"], additionalProperties: false } },
      until: { type: "string", enum: ["any", "all"], description: "Default any. Select all only for a group with no useful partial-success handoff." },
      waitMs: { type: "integer", minimum: 0, maximum: MAX_TASK_WAIT_MS, description: "Total wait deadline in ms; default 600000. 0 returns immediately." },
    }, required: ["targets"], additionalProperties: false },
    async execute(args, _onChunk, ctx) {
      try {
        ctx?.signal?.throwIfAborted();
        const a = args as { targets: import("./collaboration.js").TaskWatch[]; waitMs?: number; until?: TaskWaitUntil };
        return { content: JSON.stringify(await access.waitTasks(a.targets, a.waitMs ?? MODEL_WAIT_MS, ctx?.signal, undefined, a.until)), exitCode: 0, isError: false };
      } catch (e) { return { content: String(e), exitCode: 1, isError: true }; }
    },
  }, {
    name: "conversation_deliver", readOnly: false, showOutput: true,
    description: "Submit a concise explicit delivery for the collaboration task currently executing in THIS recipient conversation. Use its Task ID from the incoming message. Records the result without sending a new message, waking another model, or marking the turn complete. Include conclusions, artifact references and unresolved issues; references are not fetched or verified. May replace the delivery during this same running task; cannot modify another task or a finished task.",
    input_schema: { type: "object", properties: {
      id: { type: "string", description: "Task ID of the incoming collaboration message" },
      summary: { type: "string", minLength: 1, maxLength: 2000 },
      artifacts: { type: "array", maxItems: 8, items: { type: "object", properties: {
        label: { type: "string", minLength: 1, maxLength: 120 }, path: { type: "string", minLength: 1, maxLength: 1000 },
      }, required: ["label", "path"], additionalProperties: false } },
      unresolved: { type: "array", maxItems: 8, items: { type: "string", minLength: 1, maxLength: 300 } },
    }, required: ["id", "summary", "artifacts", "unresolved"], additionalProperties: false },
    async execute(args, _onChunk, ctx) {
      try {
        ctx?.signal?.throwIfAborted();
        const a = args as unknown as import("./collaboration.js").TaskDelivery & { id: string };
        return { content: JSON.stringify(await access.deliver(a.id, { summary: a.summary, artifacts: a.artifacts, unresolved: a.unresolved }, ctx?.signal)), exitCode: 0, isError: false };
      } catch (e) { return { content: String(e), exitCode: 1, isError: true }; }
    },
  });
  return tools;
}
