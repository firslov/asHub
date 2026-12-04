import * as fs from "node:fs";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { unicodeSlice } from "./unicode.js";

// Keep the common wait short enough to reconsider the critical path, but
// allow an explicit longer deadline for a known wave of independent work.
export const MODEL_WAIT_MS = 10 * 60_000;
export const MAX_TASK_WAIT_MS = 20 * 60_000;
export type TaskWaitUntil = "any" | "all";

export type TaskState = "queued" | "running" | "completed" | "failed" | "cancelled" | "interrupted";
export interface TaskWatch { id: string; afterRevision?: number; afterState?: TaskState }
export interface TaskDelivery {
  summary: string;
  artifacts: Array<{ label: string; path: string }>;
  unresolved: string[];
}
function parseDelivery(value: unknown): TaskDelivery {
  const v = value as TaskDelivery;
  if (!v || typeof v !== "object" || Array.isArray(v) ||
      typeof v.summary !== "string" || !v.summary.trim() || v.summary.length > 2000 ||
      !Array.isArray(v.artifacts) || v.artifacts.length > 8 ||
      !Array.from(v.artifacts).every(a => a && typeof a.label === "string" && a.label.trim() && a.label.length <= 120 &&
        typeof a.path === "string" && a.path.trim() && a.path.length <= 1000) ||
      !Array.isArray(v.unresolved) || v.unresolved.length > 8 ||
      !Array.from(v.unresolved).every(x => typeof x === "string" && x.trim() && x.length <= 300)) {
    throw new Error("Invalid delivery: summary 1–2000 chars, up to 8 artifacts and 8 unresolved items");
  }
  // References are descriptive data, never paths to read or URLs to fetch.
  return { summary: v.summary, artifacts: v.artifacts.map(a => ({ label: a.label, path: a.path })), unresolved: [...v.unresolved] };
}
export type SupplementState = "pending" | "consumed" | "modified" | "dropped" | "rejected" | "interrupted" | "uncertain";
export interface TaskSupplement {
  requestKey: string; message: string; text: string; queueId: string;
  mode: "queue" | "steer"; state: SupplementState;
}
const supplementStates = ["pending", "consumed", "modified", "dropped", "rejected", "interrupted", "uncertain"];
const awaitingReceipt = (state: SupplementState) => state === "pending" || state === "uncertain";
export interface TaskSignal {
  requestKey: string; message: string; text: string; queueId: string;
  mode: "steer" | "turn" | "queue"; state: SupplementState; createdAt: number;
}
export interface CollaborationTask {
  id: string; sourceId: string; recipientId: string; message: string; query: string;
  revision?: number; signals?: TaskSignal[]; delivery?: TaskDelivery; supplements?: TaskSupplement[]; queueId?: string;
  state: TaskState; createdAt: number; updatedAt: number; text: string; error?: string;
  startedAt?: number; finishedAt?: number;
  dispatch?: { requestKey: string; projectId: string };
}
export const validDispatchKey = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9_-]{8,100}$/.test(value);
const taskStates: TaskState[] = ["queued", "running", "completed", "failed", "cancelled", "interrupted"];
const isTimestamp = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;
function taskTiming(task: CollaborationTask) {
  const { createdAt, startedAt, finishedAt } = task;
  return { createdAt, startedAt, finishedAt,
    ...(startedAt !== undefined && startedAt >= createdAt ? { queueMs: startedAt - createdAt } : {}),
    ...(startedAt !== undefined && finishedAt !== undefined && finishedAt >= startedAt ? { runMs: finishedAt - startedAt } : {}) };
}
function validReceipt(task: unknown): task is CollaborationTask {
  if (!task || typeof task !== "object") return false;
  const value = task as Record<string, unknown>;
  const dispatch = value.dispatch as CollaborationTask["dispatch"];
  return ["id", "sourceId", "recipientId", "message", "query", "text"].every(k => typeof value[k] === "string")
    && taskStates.includes(value.state as TaskState)
    && [value.createdAt, value.updatedAt].every(isTimestamp)
    && [value.startedAt, value.finishedAt].every(n => n === undefined || isTimestamp(n))
    && (value.revision === undefined || (Number.isSafeInteger(value.revision) && (value.revision as number) >= 0))
    && (value.queueId === undefined || typeof value.queueId === "string")
    && (dispatch === undefined || (!!dispatch && validDispatchKey(dispatch.requestKey) &&
      typeof dispatch.projectId === "string" && !!dispatch.projectId))
    && (value.supplements === undefined || (Array.isArray(value.supplements) && value.supplements.length <= 32 &&
      value.supplements.every(u => u && ["requestKey", "message", "text", "queueId"].every(k => typeof u[k] === "string") &&
        ["queue", "steer"].includes(u.mode) && supplementStates.includes(u.state)) &&
      new Set(value.supplements.map(u => u.requestKey)).size === value.supplements.length))
    && (value.signals === undefined || (Array.isArray(value.signals) && value.signals.length <= 8 &&
      value.signals.every(u => u && ["requestKey", "message", "text", "queueId"].every(k => typeof u[k] === "string") &&
        ["steer", "turn", "queue"].includes(u.mode) && supplementStates.includes(u.state) && Number.isFinite(u.createdAt) && u.createdAt >= 0) &&
      new Set(value.signals.map(u => u.requestKey)).size === value.signals.length))
    && (value.delivery === undefined || validDelivery(value.delivery))
    && (value.error === undefined || typeof value.error === "string");
}
function validDelivery(value: unknown): boolean {
  try { parseDelivery(value); return true; } catch { return false; }
}
export const taskTerminal = (state: TaskState) => state !== "queued" && state !== "running";
/** Local task receipts, independent of conversation compaction and replay. */
export class CollaborationTasks {
  private tasks = new Map<string, CollaborationTask>();
  private taskIdsBySource = new Map<string, Set<string>>();
  private dispatches = new Map<string, number>();
  private active = new Map<string, string>();
  private chunks = new Set<string>();
  // Live-only: never write uncertainty into a receipt that was saved successfully.
  private unsavedTerminal = new Set<string>();
  private listeners = new Set<() => void>();
  private observers = new Set<() => void>();
  /** Metadata only; durable receipts remain the source of truth after reconnect. */
  snapshot(sourceId: string) {
    return this.bySource(sourceId).map(t => this.status(t.id));
  }
  subscribe(listener: () => void) { this.observers.add(listener); return () => { this.observers.delete(listener); }; }
  constructor(private directory: string) {
    if (!fs.existsSync(directory)) return;
    for (const name of fs.readdirSync(directory)) {
      if (!/^[a-f0-9-]{36}\.json$/.test(name)) continue;
      try {
        const task: unknown = JSON.parse(fs.readFileSync(path.join(directory, name), "utf8"));
        if (!validReceipt(task) || task.id + ".json" !== name) throw new Error("Invalid collaboration receipt");
        this.remember(task);
        // The send was recorded before injection. A pending/uncertain receipt
        // (or one interrupted by an older host) cannot prove that the supplement
        // did not reach the model before the consumption save failed.
        const staleDelivery = !!task.delivery && (task.supplements ?? []).some(u => awaitingReceipt(u.state) || u.state === "interrupted");
        if (staleDelivery) delete task.delivery;
        let pending = false;
        for (const update of [...(task.supplements ?? []), ...(task.signals ?? [])]) if (awaitingReceipt(update.state)) {
          update.state = "interrupted"; pending = true;
        }
        const interrupted = !taskTerminal(task.state);
        if (interrupted) {
          task.state = "interrupted"; task.error = "Application restarted before completion";
        }
        if (interrupted || staleDelivery) {
          task.updatedAt = Date.now(); task.revision = (task.revision ?? 0) + 1;
        }
        if (interrupted || staleDelivery || pending) this.saveTransition(task);
      } catch (e) { console.error("[collaboration] unreadable receipt retained:", name, e); }
    }
  }
  private save(task: CollaborationTask, flush = false) {
    fs.mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    const file = path.join(this.directory, task.id + ".json"), tmp = file + ".tmp";
    try { fs.writeFileSync(tmp, JSON.stringify(task), { mode: 0o600, flush }); fs.renameSync(tmp, file); }
    finally { try { fs.unlinkSync(tmp); } catch {} }
    this.unsavedTerminal.delete(task.id);
  }
  private saveTransition(task: CollaborationTask) {
    try { this.save(task); }
    catch (e) {
      if (taskTerminal(task.state)) this.unsavedTerminal.add(task.id);
      throw e;
    }
  }
  create(sourceId: string, recipientId: string, message: string, query: string, id: string = randomUUID(), dispatch?: CollaborationTask["dispatch"]) {
    if (dispatch && this.findDispatch(id)) throw new Error("Dispatch already exists");
    const task: CollaborationTask = { id, sourceId, recipientId, message, query, state: "queued", revision: 0, createdAt: Date.now(), updatedAt: Date.now(), text: "", ...(dispatch ? { dispatch } : {}) };
    this.save(task, !!dispatch); this.remember(task); return task;
  }
  private remember(task: CollaborationTask) {
    const previous = this.tasks.get(task.id);
    if (previous && previous.sourceId !== task.sourceId) {
      const priorIds = this.taskIdsBySource.get(previous.sourceId);
      priorIds?.delete(task.id);
      if (priorIds?.size === 0) this.taskIdsBySource.delete(previous.sourceId);
    }
    this.tasks.set(task.id, task);
    const ids = this.taskIdsBySource.get(task.sourceId) ?? new Set<string>();
    ids.add(task.id);
    this.taskIdsBySource.set(task.sourceId, ids);
  }
  private bySource(sourceId: string) {
    return Array.from(this.taskIdsBySource.get(sourceId) ?? [], id => this.get(id)).sort((a, b) => b.createdAt - a.createdAt);
  }
  // A keyed send can be waiting for the recipient or admission lock before any
  // durable task exists. Count concurrent same-key calls until each settles.
  beginDispatch(id: string, projectId: string) {
    const key = JSON.stringify([projectId, id]);
    this.dispatches.set(key, (this.dispatches.get(key) ?? 0) + 1);
    return () => {
      const left = this.dispatches.get(key)! - 1;
      if (left) this.dispatches.set(key, left);
      else this.dispatches.delete(key);
    };
  }
  isDispatching(id: string, projectId: string) { return this.dispatches.has(JSON.stringify([projectId, id])); }
  findDispatch(id: string) {
    const task = this.tasks.get(id);
    if (!task && fs.lstatSync(path.join(this.directory, id + ".json"), { throwIfNoEntry: false }))
      throw new Error("Dispatch receipt unavailable; inspect the original task before retrying");
    return task;
  }
  get(id: string) { const task = this.tasks.get(id); if (!task) throw new Error("Task not found"); return task; }
  list() { return [...this.tasks.values()].sort((a, b) => b.createdAt - a.createdAt); }
  bindQueue(id: string, queueId: string) {
    const task = this.get(id), next = { ...task, queueId };
    this.save(next); Object.assign(task, next);
  }
  queuedTask(sessionId: string, queueId: string | undefined, query: string | undefined) {
    return this.list().find(t => t.recipientId === sessionId && t.state === "queued" &&
      (queueId && t.queueId ? t.queueId === queueId : t.query === query));
  }
  activeTaskId(recipient: string) {
    const id = this.active.get(recipient);
    return id && this.tasks.get(id)?.state === 'running' ? id : undefined;
  }
  isActive(id: string) { const task = this.get(id); return task.state === "running" && this.active.get(task.recipientId) === id; }
  supplementReceipt(id: string, requestKey: string) {
    const task = this.get(id), update = task.supplements?.find(u => u.requestKey === requestKey);
    return update ? { taskId: id, requestKey, state: update.state, mode: update.mode, taskState: task.state } : null;
  }
  prepareSupplement(id: string, update: TaskSupplement, query?: string) {
    const task = this.get(id);
    if ((task.supplements?.length ?? 0) >= 32) throw new Error("Task supplement limit reached (32)");
    if (task.supplements?.some(u => u.requestKey === update.requestKey)) throw new Error("Duplicate supplement key");
    const next = { ...task, ...(query === undefined ? {} : {query}), supplements: [...(task.supplements ?? []), update],
      revision: (task.revision ?? 0) + 1, updatedAt: Date.now() };
    // Persist before injection so recovery can detect a missing consumption receipt.
    this.save(next, true); Object.assign(task, next);
  }
  uncertainSupplement(id: string, requestKey: string) {
    const task = this.get(id), update = task.supplements?.find(u => u.requestKey === requestKey);
    if (update && update.state === "pending") update.state = "uncertain";
    try { this.save(task); } catch (e) { console.error("[collaboration] supplement receipt save failed", e); }
    return this.supplementReceipt(id, requestKey);
  }
  rejectSupplement(id: string, requestKey: string, query?: string) {
    const task = this.get(id), update = task.supplements?.find(u => u.requestKey === requestKey);
    if (update) update.state = "rejected";
    if (query !== undefined) task.query = query;
    this.save(task);
  }
  signalReceipt(id: string, requestKey: string) {
    const task = this.get(id), notice = task.signals?.find(n => n.requestKey === requestKey);
    return notice ? {taskId:id, requestKey, state:notice.state, mode:notice.mode, taskState:task.state} : null;
  }
  prepareSignal(id: string, notice: TaskSignal) {
    const task = this.get(id), all = task.signals ?? [];
    if (all.some(n => n.requestKey === notice.requestKey)) throw new Error("Duplicate notification key");
    if (all.length >= 8) throw new Error("Task notification limit reached (8)");
    if (all.some(n => n.state === "pending" || n.state === "uncertain")) throw new Error("A notification is still pending; inspect its receipt");
    if (all.some(n => notice.createdAt - n.createdAt < 60000)) throw new Error("Wait 60 seconds before a different notification");
    const recent = this.bySource(task.sourceId).flatMap(t => t.signals ?? []).filter(n => notice.createdAt - n.createdAt < 60000);
    if (recent.length >= 6) throw new Error("Coordinator notification limit reached (6 per minute)");
    const next = {...task, signals:[...all, notice], revision:(task.revision ?? 0)+1, updatedAt:Date.now()};
    this.save(next); Object.assign(task,next);
  }
  updateSignal(id: string, requestKey: string, patch: Partial<Pick<TaskSignal, "state" | "mode" | "queueId">>) {
    const task=this.get(id), notice=task.signals?.find(n=>n.requestKey===requestKey);
    if (!notice) throw new Error("Notification not found");
    // Never resurrect synchronous consumption/drop when submit returns later.
    if (notice.state !== "pending" && notice.state !== "uncertain") return this.signalReceipt(id,requestKey);
    const next={...task, signals:task.signals!.map(n=>n===notice?{...n,...patch}:n)};
    this.save(next);Object.assign(task,next);this.notify();return this.signalReceipt(id,requestKey);
  }
  wakeSignalWaiters() { this.notify(); }
  start(id: string) {
    const task = this.get(id);
    if (taskTerminal(task.state)) return;
    task.state = "running"; task.revision = (task.revision ?? 0) + 1; task.updatedAt = Date.now();
    task.startedAt ??= task.updatedAt;
    this.active.set(task.recipientId, id);
    try { this.save(task); } catch (e) { console.error("[collaboration] receipt save failed", e); }
    this.notify();
  }
  finish(id: string, state: TaskState, error?: string) {
    const task = this.get(id);
    if (taskTerminal(task.state)) return;
    task.state = state; task.revision = (task.revision ?? 0) + 1; task.error = error; task.updatedAt = Date.now();
    if (taskTerminal(state)) task.finishedAt = task.updatedAt;
    if (this.active.get(task.recipientId) === id) this.active.delete(task.recipientId);
    this.chunks.delete(id);
    for (const update of task.supplements ?? []) if (update.state === "pending" || update.state === "uncertain") update.state = "dropped";
    // A diagnostics write failure must not interrupt the user's agent output.
    try { this.saveTransition(task); } catch (e) { console.error("[collaboration] receipt save failed", e); }
    this.notify();
  }
  stopSession(id: string) {
    this.event(id, "agent:cancelled", {});
    for (const t of this.tasks.values()) if (t.recipientId === id && !taskTerminal(t.state)) this.finish(t.id, "cancelled");
    // Lifecycle callers mark/remove the session immediately after stopSession.
    // Recheck waiting callers once those flags are visible, including senders.
    void Promise.resolve().then(() => this.notify());
  }
  event(sessionId: string, name: string, payload: any) {
    if (["agent:steer-submit", "agent:queued-submit", "agent:query", "agent:cancelled", "agent:error", "agent:queued-done"].includes(name)) {
      for (const task of this.tasks.values()) {
        if (task.sourceId !== sessionId) continue;
        for (const n of task.signals ?? []) {
          if (n.state !== "pending" && n.state !== "uncertain") continue;
          const cancelled = name === "agent:cancelled" || (name === "agent:error" && n.mode === "steer");
          const match = payload?.queueId === n.queueId || (!payload?.queueId && payload?.query === n.text) ||
            (n.mode === "turn" && typeof payload?.query === "string" && payload.query.includes(n.text));
          if (!cancelled && (!match || (name === "agent:queued-done" && !payload?.dropped))) continue;
          const state = cancelled || payload?.dropped ? "dropped" :
            typeof payload?.query === "string" && payload.query.includes(n.text) ? "consumed" : "modified";
          try { this.updateSignal(task.id,n.requestKey,{state, ...(name === "agent:steer-submit" ? {mode:"steer" as const} : name === "agent:queued-submit" ? {mode:"queue" as const} : {})}); }
          catch(e) { console.error("[collaboration] notification receipt save failed",e); }
        }
      }
    }
    if (name === "agent:steer-submit" || name === "agent:queued-submit" || (name === "agent:queued-done" && payload?.dropped)) {
      for (const task of this.tasks.values()) {
        if (task.recipientId !== sessionId) continue;
        const updates = (task.supplements ?? []).filter(u => (u.state === "pending" || u.state === "uncertain") && u.queueId === payload?.queueId);
        if (!updates.length) continue;
        for (const update of updates) {
          update.state = payload?.dropped ? "dropped" : (typeof payload?.query === "string" &&
            (update.mode === "queue" ? payload.query.includes(update.text) : payload.query === update.text)) ? "consumed" : "modified";
        }
        // A pre-correction delivery is no longer the final answer to this task.
        if (!payload?.dropped) delete task.delivery;
        task.revision = (task.revision ?? 0) + 1; task.updatedAt = Date.now();
        try { this.save(task); } catch (e) { console.error("[collaboration] supplement receipt save failed", e); }
      }
      if (name === "agent:steer-submit") return; // Never start a second task in the same turn.
    }
    if (name === "agent:queued-submit" || (name === "agent:queued-done" && payload?.dropped)) {
      const task = this.queuedTask(sessionId, payload?.queueId, payload?.query);
      if (task) { if (payload?.dropped) this.finish(task.id, "cancelled"); else this.start(task.id); }
      return;
    }
    const id = this.active.get(sessionId); if (!id) return;
    const task = this.get(id);
    if (name === "agent:response-chunk") {
      const text = (payload?.blocks ?? []).filter((b: any) => b.type === "text" && typeof b.text === "string").map((b: any) => b.text).join("");
      if (text) { task.text += text; this.chunks.add(id); }
    } else if (name === "agent:tool-started") {
      // The chat closes its reply at tool boundaries; receipts must preserve
      // that separation too, including bridges that only emit text chunks.
      if (task.text && !task.text.endsWith("\n\n")) task.text += task.text.endsWith("\n") ? "\n" : "\n\n";
    } else if (name === "agent:response-done") {
      if (!this.chunks.has(id) && typeof payload?.response === "string") task.text += payload.response;
      if (task.text && !task.text.endsWith("\n\n")) task.text += "\n\n";
      this.chunks.delete(id);
    } else if (name === "agent:error") this.finish(id, "failed", String(payload?.message ?? "Task failed"));
    else if (name === "agent:cancelled") this.finish(id, "cancelled");
    else if (name === "agent:queued-done") this.finish(id, "completed");
    task.updatedAt = Date.now();
  }
  deliver(id: string, recipientId: string, value: unknown) {
    const task = this.get(id);
    if (task.recipientId !== recipientId || task.state !== "running" || this.active.get(recipientId) !== id) {
      throw new Error("Only the recipient of the currently running task can submit its delivery");
    }
    const delivery = parseDelivery(value);
    if (JSON.stringify(task.delivery) === JSON.stringify(delivery)) return { id, submitted: true };
    const next = { ...task, delivery, revision: (task.revision ?? 0) + 1, updatedAt: Date.now() };
    // Report success only after durable storage; a failed save leaves memory unchanged.
    this.save(next); Object.assign(task, next);
    return { id, submitted: true };
  }
  private status(id: string) {
    const t = this.get(id);
    return { id, sourceId: t.sourceId, recipientId: t.recipientId, state: t.state,
      terminal: taskTerminal(t.state), revision: t.revision ?? 0, updatedAt: t.updatedAt,
      ...(this.unsavedTerminal.has(id) ? { receiptPersisted: false as const } : {}),
      deliverySubmitted: !!t.delivery, totalChars: t.text.length, timing: taskTiming(t) };
  }
  /** Wait for any unseen terminal result; no model wakeups for streamed progress. */
  async waitMany(targets: TaskWatch[], ms = 120000, signal?: AbortSignal,
    validate: () => void = () => {}, subscribeInvalidation?: (check: () => void) => (() => void),
    attentionFor?: string, canAttend: (id: string) => boolean = () => true, inputPending?: AbortSignal, until: TaskWaitUntil = "any") {
    if (!Array.isArray(targets) || !targets.length || targets.length > 16 ||
        targets.some(t => !t || typeof t.id !== "string" || !t.id ||
          (t.afterRevision !== undefined && (!Number.isSafeInteger(t.afterRevision) || t.afterRevision < 0)) ||
          (t.afterState !== undefined && !taskStates.includes(t.afterState))) ||
        new Set(targets.map(t => t.id)).size !== targets.length) throw new Error("Expected 1–16 unique task IDs with valid cursors");
    if (!Number.isInteger(ms) || ms < 0 || ms > MAX_TASK_WAIT_MS) throw new Error(`waitMs must be 0–${MAX_TASK_WAIT_MS}`);
    if (until !== "any" && until !== "all") throw new Error('until must be any or all');
    // Copy caller input before waiting; plugins must not mutate authorization targets.
    const watched = targets.map(t => ({ id: t.id, afterRevision: t.afterRevision, afterState: t.afterState }));
    const inspect = () => {
      signal?.throwIfAborted(); validate();
      const statuses = watched.map(w => {
        const status = this.status(w.id);
        // A final save can fail without interrupting the agent. On restart the
        // last durable receipt becomes interrupted and may reuse a revision.
        const changedState = status.terminal && w.afterState !== undefined && w.afterState !== status.state;
        if (w.afterRevision !== undefined && w.afterRevision > status.revision && !changedState) throw new Error("Task cursor is ahead of its revision");
        return status;
      });
      const changed = statuses.filter((s, i) => s.terminal &&
        (watched[i]!.afterRevision === undefined || s.revision > watched[i]!.afterRevision! ||
          (watched[i]!.afterState !== undefined && watched[i]!.afterState !== s.state)));
      // A coordinator may be waiting for a different member when an urgent
      // notification arrives. Release that wait too, without exposing content
      // or acknowledging results outside the requested cursor set.
      const attention = attentionFor === undefined ? [] : this.bySource(attentionFor).flatMap(task =>
        task.signals?.some(n => n.mode === "steer" && n.state === "pending") && canAttend(task.id) ? task.signals
          .filter(n => n.mode === "steer" && n.state === "pending")
          .map(n => ({taskId:task.id, requestKey:n.requestKey, state:n.state, mode:n.mode})) : []).slice(0,16);
      return { statuses, changed, attention, settled: statuses.every(s => s.terminal) };
    };
    const exceptional = (t: ReturnType<CollaborationTasks['status']>) => t.state !== 'completed' ||
      !t.deliverySubmitted || t.receiptPersisted === false || !!this.get(t.id).delivery?.unresolved.length;
    const ready = (s: ReturnType<typeof inspect>) => s.settled || s.attention.length > 0 || inputPending?.aborted ||
      (until === 'any' ? s.changed.length > 0 : s.changed.some(exceptional));
    let deadlineReached = false;
    let snapshot = inspect();
    if (ms && !ready(snapshot)) {
      await new Promise<void>((resolve, reject) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        let unsubscribe: (() => void) | undefined;
        let done = false;
        const finish = (error?: unknown) => {
          if (done) return; done = true;
          clearTimeout(timer); this.listeners.delete(check); signal?.removeEventListener("abort", abort);
          inputPending?.removeEventListener('abort', check); unsubscribe?.();
          if (error !== undefined) reject(error); else resolve();
        };
        const check = () => {
          try { if (ready(inspect())) finish(); }
          catch (e) { finish(e); }
        };
        const abort = () => finish(signal?.reason ?? new Error("Cancelled"));
        this.listeners.add(check); signal?.addEventListener("abort", abort, { once: true });
        inputPending?.addEventListener('abort', check, { once: true });
        try {
          unsubscribe = subscribeInvalidation?.(check);
          if (done) { unsubscribe?.(); return; }
          timer = setTimeout(() => { deadlineReached = true; finish(); }, ms);
          check();
        } catch (e) { finish(e); }
      });
      snapshot = inspect();
    }
    const results = [];
    let resultChars = 0;
    // If an exception wakes an otherwise quiet batch, put its delivery on
    // the first page even when several successful reports are large.
    const changed = until === 'all' && !snapshot.settled
      ? [...snapshot.changed.filter(exceptional), ...snapshot.changed.filter(t => !exceptional(t))] : snapshot.changed;
    for (const status of changed) {
      const task = this.get(status.id);
      const result = { ...status, error: task.error === undefined ? undefined : unicodeSlice(task.error, 0, 1000),
        ...(task.error && task.error.length > 1000 ? { errorTruncated: true } : {}),
        delivery: task.delivery ? parseDelivery(task.delivery) : null,
        transcript: { tool: "conversation_task", id: task.id, offset: 0 } };
      const size = JSON.stringify(result).length;
      // Keep typical batches small. Always include one whole delivery: the
      // per-field limits bound even escaped text below the tool's 128k ceiling.
      if (results.length && resultChars + size > 32000) break;
      results.push(result); resultChars += size;
    }
    const delivered = new Set(results.map(r => r.id));
    const unseen = new Set(snapshot.changed.map(s => s.id));
    return {
      ...(snapshot.attention.length ? {attention:snapshot.attention} : {}),
      ...(until === 'all' && deadlineReached && !snapshot.settled ? {deadlineReached:true as const} : {}),
      reason: snapshot.attention.length ? "attention" : snapshot.changed.length ? "changed" : snapshot.settled ? "settled" :
        ms && inputPending?.aborted ? 'input' : 'timeout',
      results, hasMore: results.length < snapshot.changed.length,
      statuses: snapshot.statuses,
      cursors: snapshot.statuses.map((status, i) => {
        // Never acknowledge a result deferred to a later page.
        if (unseen.has(status.id) && !delivered.has(status.id)) return { ...watched[i]! };
        return { id: status.id, afterRevision: status.revision, afterState: status.state };
      }),
    };
  }

  page(id: string, offset = 0, limit = 8000) {
    if (!Number.isInteger(offset) || offset < 0 || !Number.isInteger(limit) || limit < 2 || limit > 16000) throw new Error("Invalid result offset/limit");
    const t = this.get(id);
    // Offsets returned below never split an emoji; reject invalid caller offsets.
    if (offset > t.text.length || (offset > 0 && /[\uDC00-\uDFFF]/.test(t.text[offset] ?? "") && /[\uD800-\uDBFF]/.test(t.text[offset - 1]!))) throw new Error("Invalid result offset");
    const text = unicodeSlice(t.text, offset, offset + limit), nextOffset = offset + text.length;
    return { id: t.id, sourceId: t.sourceId, recipientId: t.recipientId, state: t.state, terminal: taskTerminal(t.state), createdAt: t.createdAt, updatedAt: t.updatedAt, timing: taskTiming(t), error: t.error, text, nextOffset, hasMore: nextOffset < t.text.length, totalChars: t.text.length };
  }
  async wait(id: string, ms: number, signal?: AbortSignal) {
    if (!Number.isInteger(ms) || ms < 0 || ms > 30000) throw new Error("waitMs must be 0–30000");
    signal?.throwIfAborted();
    if (!ms || taskTerminal(this.get(id).state)) return;
    await new Promise<void>((resolve, reject) => {
      const finish = () => { clearTimeout(timer); this.listeners.delete(check); signal?.removeEventListener("abort", abort); resolve(); };
      const check = () => { if (taskTerminal(this.get(id).state)) finish(); };
      const abort = () => { finish(); reject(signal?.reason ?? new Error("Cancelled")); };
      const timer = setTimeout(finish, ms);
      this.listeners.add(check); signal?.addEventListener("abort", abort, { once: true });
    });
    signal?.throwIfAborted();
  }
  private notify() {
    for (const listener of [...this.listeners]) listener();
    for (const listener of [...this.observers]) { try { listener(); } catch { /* Extensions cannot interrupt task completion. */ } }
  }
}
