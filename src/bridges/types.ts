/**
 * A Bridge is the hub's view of a single conversation backend. The hub
 * doesn't care whether the agent runs in-process (AshBridge) or behind a
 * JSON-RPC subprocess (AcpBridge) — it only consumes BusEvents and
 * dispatches submit/cancel/close.
 *
 * New backends (e.g. claude-code) just implement this interface.
 */
import type { SummaryUsage } from "../history/summary-client.js";

export type PermissionOutcome = "approved" | "denied" | "unconfirmed";

export interface BusEvent {
  /** Event name as the web client sees it (e.g. "agent:tool-started"). */
  name: string;
  payload: unknown;
}

export type SessionKind = "agent" | "antigravity" | "terminal" | "ash-terminal";

export interface BackgroundModelSelection { provider: string; model: string }
export interface BackgroundModelEndpoint { identity: string; origin: string }

export interface ConversationDispatchScope {
  taskId: string;
  projectId: string;
  projectRoot?: string;
  memberCwd?: string;
  memberProfile?: string;
  readOnly: boolean;
}

export interface DispatchReceipt {
  taskId: string;
  sourceId: string;
  recipientId: string;
  state: import('../collaboration.js').TaskState;
  requestKey?: string;
  projectId?: string;
  messageDigest: string;
}

export interface ConversationAccess {
  signal?(id: string, requestKey: string, message?: string, signal?: AbortSignal): Promise<unknown>;
  supplement?(id: string, requestKey: string, message?: string, signal?: AbortSignal): Promise<unknown>;
  waitTasks(targets: import("../collaboration.js").TaskWatch[], waitMs?: number, signal?: AbortSignal, inputPending?: AbortSignal,
    until?: import("../collaboration.js").TaskWaitUntil): Promise<unknown>;
  /** A recipient can inspect its own running assignment, not the sender's ledger. */
  assignmentReceipt?(taskId: string, signal?: AbortSignal): DispatchReceipt;
  deliver(id: string, delivery: import("../collaboration.js").TaskDelivery, signal?: AbortSignal): Promise<unknown>;
  task(id: string, offset?: number, waitMs?: number, signal?: AbortSignal): Promise<unknown>;
  list(): unknown;
  read(id: string, limit: number, signal?: AbortSignal): Promise<unknown>;
  send(id: string, message: string, signal?: AbortSignal, requestKey?: string,
    guard?: { admit(scope: ConversationDispatchScope): void; externalSend(scope: ConversationDispatchScope): void }): Promise<unknown>;
  dispatchReceipt?(input: { taskId?: string; requestKey?: string }, signal?: AbortSignal): DispatchReceipt | null;
}

export interface CollaborationTurn {
  readonly signal: AbortSignal;
  read(): { id: string; message: string };
  /** Fail closed if consent captured at dispatch no longer covers the next external send. */
  assertExternalSendAllowed(): void;
  deliver(value: import('../collaboration.js').TaskDelivery): Promise<unknown>;
  blocked(requestKey: string, message: { question: string; evidence: string; recommendation: string }): Promise<unknown>;
}

export interface BridgeOpts {
  projectWorker?: boolean;
  /** Hub-owned identity, stable across lazy restore and application restarts. */
  sessionId?: string;
  conversationAccess?: ConversationAccess;
  /** Host-owned named conversation bindings; missing access denies scoped plugins. */
  pluginConversation?: (pluginId: string, entryKeys: readonly string[]) => boolean;
  bindBrowserPages?: (plugin: string, approve: (preview: import("../host-operations.js").ApprovalPreview, signal?: AbortSignal) => Promise<boolean | "automatic">) => {
    available(): boolean;
    run(request: unknown, signal?: AbortSignal): Promise<unknown>;
    close(): void;
  };
  imageResources?: import("../image-resources.js").ImageResourceAccess;
  hostAccess?: import("../host-operations.js").HostAccess;
  /** Live, session-bound lookup; the bridge cannot supply a different project ID. */
  customSubagents?: () => { projectId: string; profiles: readonly import("../custom-subagents.js").CustomSubagentProfile[] } | undefined;
  saveGeneratedSubagent?: (draft: unknown, approve: import("../host-operations.js").Approve, signal: AbortSignal, writePaths?: unknown) =>
    Promise<import("../custom-subagents.js").CustomSubagentProfile | undefined>;
  /** Live user-approved file authorization; never populated by a task or profile prompt. */
  customSubagentWriteAllowed?: (projectId: string, roleId: string, target: string) => boolean;
  instructions?: string;
  cwd?: string;
  /** What kind of session to spawn. Defaults to "agent". */
  kind?: SessionKind;
  /** Optional model override. Backends free to ignore. */
  model?: string;
  provider?: string;
  /** Backend-specific extras (e.g. spawn command/args for AcpBridge). */
  extra?: Record<string, unknown>;
  /** Messages to seed into the conversation on startup (session restore). */
  initialMessages?: unknown[];
  isRestored?: boolean;
  restoreState?: Record<string, unknown>;
  restoreBackend?: string;
  /** Optional compaction strategy that intercepts conversation:compact. */
  compactionStrategy?: CompactionStrategyHook;
  historyAccess?: import("../history/history-reader.js").HistoryAccess;
}

export type CompactionStrategyHook = (
  helpers: {
    getMessages(): unknown[];
    replaceMessages(msgs: unknown[]): void;
    estimatePromptTokens(): number;
    /** True only at a boundary with no unresolved live tool execution. */
    toolCallsSettled?(): boolean;
    failClosed?(): void;
    diagnostic?(event: import("../history/compaction-diagnostics.js").CompactionDiagnostic): void;
    contextWindow?(): number;
    contextKey?(): string;
    signal?: AbortSignal;
    summarize?(messages: Array<{ role: string; content: string }>, maxTokens: number): Promise<string>;
  },
  opts: unknown,
  next: (opts: unknown) => unknown,
) => Promise<unknown> | unknown;

export type ContextStrategy =
  | { kind: "two-tier-pin"; target: number; keepRecent?: number; force?: boolean }
  | { kind: "rewind"; toIndex: number }
  | { kind: "replace"; messages: unknown[] };

export interface ContextSnapshot {
  messages: unknown[];
  contextWindow: number;
  activeTokens: number;
  readOnly?: boolean;
}

export interface Bridge {
  readonly backendId?: string;
  readonly supportsImages?: boolean;
  /** What kind of session this bridge implements. Defaults to "agent". */
  readonly kind?: SessionKind;
  /** Explicitly supports returning queued and emitting queued-submit/done. */
  readonly supportsQueue?: boolean;
  readonly supportsSteering?: boolean;
  readonly supportsCwdChange?: boolean;
  /** Opt-in restriction; initialized bridges are writable by default. */
  readonly readOnlyContext?: boolean;

  /** Resolves once the underlying agent is initialized and ready for prompts. */
  ready(): Promise<void>;

  uninstallPlugin?(id: string): void;
  getPluginStatus?(): import("../plugins.js").PluginStatus[];
  /** Tool-free, abortable background inference; does not mutate conversation history. */
  backgroundComplete?(messages: Array<{ role: string; content: string }>, signal: AbortSignal, expected: { model?: string; provider?: string }, onUsage?: (usage: SummaryUsage) => void): Promise<string>;
  backgroundModels?(): Promise<BackgroundModelSelection[]>;
  describeBackgroundModel?(selection: BackgroundModelSelection): Promise<BackgroundModelEndpoint | null>;
  backgroundCompleteSpecified?(messages: Array<{ role: string; content: string }>, signal: AbortSignal, selection: BackgroundModelSelection, expectedIdentity?: string, onUsage?: (usage: SummaryUsage) => void): Promise<string>;

  getRestoreState?(): Record<string, unknown> | undefined;

  /** Submit a prompt; resolves at end of turn. */
  submit(text: string, queueId?: string, delivery?: "queue" | "steer"): Promise<{ stopReason: string }>;
  submitTask?(turn: CollaborationTurn): Promise<{ stopReason: string }>;

  /** Strict current-turn steering: never starts or queues a new turn. */
  steer?(text: string, queueId: string): boolean;

  /** Atomically remove a still-pending message; never cancels the running turn. */
  withdrawQueued?(queueId: string): boolean;
  /** Synchronous, identity-preserving mutation before a pending message is consumed. */
  updateQueued?(queueId: string, query?: string, promote?: boolean): "queue" | "steer" | null;

  /** Best-effort cancel of the current turn. */
  cancel(): void;

  /** Write raw bytes to the bridge's PTY (both terminal and agent bridges expose one). */
  writePty?(data: string): void;

  /** Forward terminal size to the bridge's PTY. */
  resizePty?(cols: number, rows: number): void;

  /** Dispatch a slash command (e.g. "/model", "gpt-5"). Backends free to no-op. */
  execCommand?(name: string, args: string): void | Promise<void>;

  /** Set thinking level silently (no echo, no toast). */
  setThinking?(level: string): void;
  getThinking?(): import("../providers/reasoning.js").ThinkingState;

  /** Resolve completions for a partial input. Returns suggestions or null if unsupported. */
  autocomplete?(buffer: string): Promise<Array<{ name: string; description: string }> | null>;

  /** True while a turn is in flight (used to detect queueing before submit). */
  isProcessing?(): boolean;

  /** Called by hub when user responds to a permission prompt. */
  decidePermission?(requestId: string, outcome: string, sessionWide?: boolean): void | PermissionOutcome | Promise<void | PermissionOutcome>;

  /** Settle open approvals before saving history and closing the session. */
  settlePermissions?(): void;

  /** Called by hub when auto-approve setting changes. */
  setAutoApprove?(enabled: boolean): void;

  /** Tear down. */
  close(): void;

  /** Relay an event into the bridge's internal agent bus, so agents
   *  that subscribe to lifecycle events (e.g. shell:cwd-change) see
   *  changes made by the hub UI. */
  relayEvent?(name: string, payload: unknown): void;

  /** Snapshot the current message array. May throw if backend doesn't support it.
   *  `skipTokens` skips the full-conversation token estimate (activeTokens = 0)
   *  for callers that only need the message list. */
  snapshot(opts?: { skipTokens?: boolean }): Promise<ContextSnapshot>;

  /** Mutate the context. May throw if backend doesn't support it. */
  compact(strategy: ContextStrategy): Promise<{ before: number; after: number; evictedCount: number } | null>;

  getModels?(): Promise<{
    models: Array<{ model: string; provider: string; modalities?: string[]; thinkingLevels?: string[] }>;
    active: { model: string; provider: string } | null;
  }>;

  /** One-off LLM completion via the session's resolved provider (key/baseURL/model). Returns text, or null if unsupported. */
  complete?(
    messages: Array<{ role: string; content: string }>,
    opts?: { maxTokens?: number; model?: string },
  ): Promise<string | null>;

  /** Notify the backend that provider settings have changed (e.g. new API key saved).
   *  The bridge should re-resolve provider registrations. */
  reloadProviders?(): void | Promise<void>;

  /** Subscribe to BusEvents the bridge produces. Returns an unsubscriber. */
  onEvent(fn: (e: BusEvent) => void): () => void;

  /** Lifecycle hooks. */
  onClose(fn: () => void): () => void;
  onError(fn: (err: Error) => void): () => void;
}

/** Factory: a function the hub uses to create one Bridge per session. */
export type BridgeFactory = (opts: BridgeOpts) => Bridge;
