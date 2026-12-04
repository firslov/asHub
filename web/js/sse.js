import "./conversation-presentation.js";
import { conversationEntries } from "./extensions/entry-state.js";
import { getSession, pinnedIds } from "./store.js";
import { BALANCE_PROVIDERS, createProviderBalanceUI } from './extensions/provider-balance.js';
import { directoryLabels } from './directory-labels.js';
import { presentApproval, formatApprovalTime, showApprovalResult } from './approval-labels.js';
import { appendApprovalPreview } from "./approval-preview.js";
import { findQueued, attachQueueEdit, updateQueuedBox } from "./queued-messages.js";
import { loadThinking, saveThinking, thinkingChoices, thinkingLabel } from "./thinking-control.js";
import { refreshActivity } from "./stream/activity.js";
import { readSwarmOutcome } from "./stream/swarm-result.js";
import { reasoningLabel } from "./reasoning.js";
import { escape, stripAnsi, mdToHtml, highlightWithin, renderMathIn, blockToText, fmtNum } from "./utils.js";
import { setBusy } from "./state.js";
import { effect } from "../vendor/signals-core.js";
import { t, lang } from "./i18n.js";
import { toast } from "./toast.js";
import { maybeScroll, forceScrollBottom } from "./stream/scroll.js";
import { append, appendAfterPending, appendToGroup, bumpToolCount, insertStreamNode, closeToolGroup, refreshToolSummaries } from "./stream/tool-group.js";
import {
  renderUsage, hideUsage, renderTurnSep, renderErrorCard,
  renderDiffBlock, renderToolBody, buildToolRow, renderSubagentCancellation,
} from "./stream/renderers.js";
import {
  showThinking, hideThinking,
  appendThinkingChunk, finalizeThinking,
  sweepOrphanThinking,
  updateRequestStatus,
} from "./stream/thinking.js";
import {
  appendReplyChunk, fillFinalReply, closeReply, cancelReply, hasReply,
  sawLiveSegment, startNewSegment, addReplyCopyBtn,
} from "./stream/reply.js";
import {
  appendLiveOutputChunk, finalizeLiveOutput,
  absorbAsToolBody, trackToolRow,
} from "./stream/live-output.js";
import { createUserBox } from "./actions.js";
import { updateSessionTitle, setSessionStatus } from "./sidebar.js";
import { startShellBlock, finishShellBlock, queueShellBlock } from "./stream/shell-block.js";
import { createTodoBlock, updateTodoBlock, settleTodoBlock } from "./stream/todo-block.js";

// Lazy file panel — only loaded when shell cwd changes
const refreshFilesIfOpen = async () => {
  const panel = document.getElementById("files-panel");
  if (!panel || panel.hasAttribute("hidden")) return;
  try {
    const m = await import("./files-panel.js");
    m.refreshFilesIfOpen();
  } catch {}
};

// Lazy tree panel — only loaded when needed by processing-done
const refreshTreeIfOpen = async () => {
  const panel = document.getElementById("tree-panel");
  if (!panel || panel.hasAttribute("hidden")) return;
  try {
    const m = await import("./tree-panel.js");
    m.refreshTreeIfOpen();
  } catch {}
};

// ── System notifications (backgrounded window) ───────────────────
// Agents often run in the background; a hidden window would miss the
// 30s permission window or a finished reply.  Opt-in via the toggle in
// config-panel.js (localStorage "ash.notify"), default off.

const notifyEnabled = () => {
  try { return localStorage.getItem("ash.notify") === "1"; } catch { return false; }
};

const sendSystemNotification = (title, body) => {
  if (!document.hidden) return;
  if (typeof Notification === "undefined") return;
  if (!notifyEnabled() || Notification.permission !== "granted") return;
  try {
    const n = new Notification(title, { body });
    n.onclick = () => {
      window.focus();
      try { window.electronAPI?.focusWindow?.(); } catch {}
      n.close();
    };
  } catch {}
};

// Best-effort label for the notification body: sidebar title first,
// then the session's last query.
const sessionLabel = (session) => {
  try {
    const el = document.querySelector(
      `li[data-session-id="${CSS.escape(session?.id ?? "")}"] .session-title`
    );
    const text = el?.textContent?.trim();
    if (text) return text;
  } catch {}
  const q = session?.state?.lastQuery ?? "";
  return q.length > 60 ? q.slice(0, 60) + "…" : q;
};

// Preset and resume tools both launch a subagent.
const SUBAGENT_TOOL_NAMES = { plan: "plan", explore: "explore", review: "review", research: "research", implement: "implement", subagent_resume: "resume" };
// The todolist tool renders as a single TODO card driven by agent:todo
// events — its tool-started/completed frames must not build tool-rows.
const TODO_TOOL_NAME = "todolist";
const SWARM_TOOL_NAME = "agentswarm";

// Parallel subagent block tracking: launch toolCallId → block and
// subagentId → block, so nested tool events route to the right block when
// several subagents run in one batch.  Lazily created on the SessionView
// instance (its own fields live in session-view.js).
const saMaps = (sv) => {
  if (!sv._saBlocksByCallId) sv._saBlocksByCallId = new Map();
  if (!sv._saBlocksBySaId) sv._saBlocksBySaId = new Map();
};
const clearSaMaps = (sv) => {
  sv._saBlocksByCallId?.clear();
  sv._saBlocksBySaId?.clear();
};
// Swarm progress blocks: swarmId → block element.  Lazily created on the
// SessionView instance; cleared on branch switch alongside the sa maps.
const swarms = (sv) => {
  if (!sv._swarms) sv._swarms = new Map();
  return sv._swarms;
};
// Update a swarm progress block's N/M counter in place.
const updateSwarmCount = (block, p) => {
  const count = block.querySelector(".swarm-count");
  if (!count) return;
  const done = Number(p?.done ?? 0);
  const total = block._swarmTotal || done;
  count.textContent = `${done}/${total}`;
  if (Number(p?.failed ?? 0) > 0) count.classList.add("swarm-failed");
};
// Owning subagentId of a nested tool id (`${subagentId}-tool-${n}`), or "".
const saIdFromToolId = (id) => {
  if (typeof id !== "string") return "";
  const i = id.lastIndexOf("-tool-");
  return i > 0 ? id.slice(0, i) : "";
};
import { compactReasoning } from "./stream/compact.js";
import { activeSession, activeSessionId, globalConnState, sessions, forceReconnect, replaceSessionTab } from "./session-manager.js";

// Shared page chrome — reflects the active session, not whatever frame just arrived.
const conn = document.getElementById("conn");
const dot = document.querySelector(".live-dot");
const instanceLabel = document.getElementById("instance");
const spinnerEl = document.getElementById("spinner");
const pageLoader = document.getElementById("page-loader");
const loaderBar = document.getElementById("page-loader-bar");
const loaderBarFill = document.getElementById("page-loader-bar-fill");

if (loaderBar) loaderBar.classList.add("visible");
if (loaderBarFill) {
  setTimeout(() => { loaderBarFill.style.width = "30%"; }, 100);
  setTimeout(() => { loaderBarFill.style.width = "65%"; }, 1200);
  setTimeout(() => { loaderBarFill.style.width = "90%"; }, 3000);
}

export const hidePageLoader = () => {
  if (loaderBarFill) loaderBarFill.style.width = "100%";
  setTimeout(() => {
    if (pageLoader) pageLoader.classList.add("hidden");
  }, 200);
};

// Optional provider balance UI uses the shared host feature lifecycle.
const { syncAllBalanceChips, refreshProviderBalance } = createProviderBalanceUI({
  sessions, refreshModelChip: session => refreshModelChip(session),
});

// On session switch, sync chips and usage-strip toggle.
effect(() => {
  activeSession.value;
  syncAllBalanceChips();
  const s = activeSession.peek();
  const btn = document.getElementById("usage-strip-toggle");
  if (btn && s?.usageStripEl) {
    btn.classList.toggle("collapsed", s.usageStripEl.classList.contains("collapsed"));
  }
});

const retryConnection = document.getElementById("connection-retry");

/** @param {typeof globalConnState.value} cs */
const renderConnectionStatus = (cs) => {
  if (conn) switch (cs) {
    case "connected":     conn.textContent = ""; break;
    case "connecting":    conn.textContent = t("connecting"); break;
    case "reconnecting":  conn.textContent = t("reconnecting"); break;
    case "failed":        conn.textContent = t("conn.failed"); break;
    case "nosession":     conn.textContent = t("no.session"); break;
  }
  if (dot) {
    dot.classList.toggle("stale", cs !== "connected");
    // Semantic hooks for chrome.css: amber pulse while (re)connecting,
    // warning tone on failure (live.css's .reconnecting rule was dead CSS
    // until these toggles landed).
    dot.classList.toggle("reconnecting", cs === "connecting" || cs === "reconnecting");
    dot.classList.toggle("failed", cs === "failed");
  }
  if (retryConnection) {
    if (cs !== "failed" && document.activeElement === retryConnection) {
      document.getElementById("sidebar-toggle")?.focus({ preventScroll: true });
    }
    retryConnection.hidden = cs !== "failed";
    if (cs === "failed") retryConnection.textContent = t("conn.retry");
  }
};

effect(() => {
  const cs = globalConnState.value;
  renderConnectionStatus(cs);
  if (cs === "nosession") hidePageLoader();
});
document.addEventListener("langchange", () => renderConnectionStatus(globalConnState.peek()));
retryConnection?.addEventListener("click", () => {
  if (globalConnState.peek() === "failed") forceReconnect();
});

export const renderInstanceLabel = () => {
  if (!instanceLabel) return;
  const ai = activeSession.peek()?.agentInfo;
  const showThink = ai?.thinkingSupported && ai?.thinkingLevel && ai.thinkingLevel !== "off" && ai.thinkingLevel !== "default";
  const inner = [ai?.model, showThink ? (Array.isArray(ai.thinkingLevels) ? thinkingLabel(ai.thinkingLevel) : reasoningLabel(ai.thinkingLevel, ai.provider)) : ""].filter(Boolean).join(" • ");
  const tag = inner ? `[${inner}]` : "";
  instanceLabel.textContent = [ai?.name, tag].filter(Boolean).join(" ");
};

// On active-session switch, chrome catches up to the new session's state.
effect(() => {
  const s = activeSession.value;
  renderInstanceLabel();
  const busy = !!s?.state?.isProcessing;
  if (spinnerEl) spinnerEl.hidden = !busy;
});

export const REPLAY_FLUSH_DELAY = 12;  // ms

// ── Error classification (agent:error path only) ────────────────────
// Hub error messages are raw String(err) values ('fetch failed',
// '402 Payment Required', provider JSON…).  Map them to a friendly i18n
// category so the card headline is actionable; the original message is
// kept in the collapsible details.  Returns "auth" | "quota" |
// "network" | null (null = keep the raw message as the headline).
const classifyError = (raw) => {
  const msg = String(raw ?? "").toLowerCase();
  if (!msg) return null;
  if (/\b(401|403)\b/.test(msg) || msg.includes("unauthorized")
      || msg.includes("invalid api key") || msg.includes("forbidden")
      || msg.includes("authentication")) return "auth";
  if (/\b402\b/.test(msg) || msg.includes("balance") || msg.includes("quota")
      || msg.includes("余额不足")
      // "insufficient" alone is ambiguous — "insufficient permissions" is
      // an auth error, not a balance problem.
      || (msg.includes("insufficient") && /quota|balance|余额/.test(msg))) return "quota";
  if (msg.includes("fetch failed") || msg.includes("econnrefused")
      || msg.includes("enotfound") || msg.includes("etimedout")
      || msg.includes("network") || msg.includes("timeout")) return "network";
  return null;
};

// Open the config panel via its registered toggle button (avoids
// importing config-panel.js here).  No-op if already open — the toggle
// would otherwise close it.
const openConfigPanel = () => {
  const overlay = document.getElementById("config-overlay");
  if (overlay && !overlay.hidden && !overlay.hasAttribute("hidden")) return;
  document.getElementById("config-toggle")?.click();
};

// Resubmit a query through the composer: fill the textarea and go
// through the form's own submit path (same as pressing Enter).
const retryLastQuery = (query) => {
  const form = document.getElementById("form");
  const input = document.getElementById("query");
  if (!form || !input || !query) return;
  input.value = query;
  input.dispatchEvent(new Event("input", { bubbles: true }));
  form.requestSubmit();
};

// Measure a permission card's diff preview and toggle the clipped state.
// Must run when the card has layout — during replay the card sits in a
// DocumentFragment (scrollHeight 0), and a hidden view has no layout
// either.  A 0 height keeps the _needsClipMeasure flag so onReplayDone /
// the visibilitychange listener below can retry.  Threshold matches the
// CSS max-height of .permission-diff-wrap (130px, live.css).
const measureDiffClip = (card) => {
  if (!card?._needsClipMeasure) return;
  const wrap = card.querySelector(".permission-diff-wrap");
  const preview = wrap?.querySelector(".permission-diff");
  if (!wrap || !preview) { card._needsClipMeasure = false; return; }
  const h = preview.scrollHeight;
  if (h === 0) return; // no layout yet — retry later
  card._needsClipMeasure = false;
  const toggle = wrap.querySelector(".permission-diff-toggle");
  if (h > 130) wrap.classList.add("clipped");
  else if (toggle) toggle.hidden = true;
};

// Re-measure flagged cards when the tab comes back to the foreground
// (live frames that arrived while the view had no layout).
document.addEventListener("visibilitychange", () => {
  if (document.hidden) return;
  const el = activeSession.peek()?.streamEl;
  if (!el) return;
  for (const card of el.querySelectorAll(".permission-card")) measureDiffClip(card);
});

const SA_ICONS = { plan: "✦", explore: "◈", review: "◆", research: "⚗", implement: "⚒" };

// Build a subagent block (head + collapsible body + result area). Used by
// the agent:tool-started interception (sync launches) and by
// subagent:started (swarm/async launches that have no launch tool call).
const createSubagentBlock = (session, type, taskText) => {
  const icon = SA_ICONS[type] || "⟡";
  const block = document.createElement("div");
  block.className = "subagent-block";
  block.innerHTML =
    `<div class="subagent-head">` +
      `<span class="subagent-type-badge">${escape(type)}</span>` +
      `<span class="subagent-icon">${icon}</span>` +
      `<span class="subagent-label">${escape(String(taskText).slice(0, 80))}</span>` +
      `<span class="subagent-tools-count"></span>` +
      `<span class="subagent-spinner"></span>` +
    `</div>` +
    `<div class="subagent-body" hidden></div>` +
    `<div class="subagent-result" hidden></div>`;
  block.querySelector(".subagent-head")?.addEventListener("click", () => {
    // Mark manual toggles so subagent:done won't force-expand later.
    block.dataset.userToggled = "1";
    const body = block.querySelector(".subagent-body");
    const result = block.querySelector(".subagent-result");
    if (body && body.children.length > 0) body.hidden = !body.hidden;
    if (result && body && !body.hidden) result.hidden = false;
  });
  return block;
};

// Handlers run with `this` bound to the owning SessionView.
export const handlers = {
  "agent:providers:changed"() {
    invalidateModelCache();
    document.dispatchEvent(new CustomEvent("ash:models-changed"));
  },
  "agent:info"(p) {
    if (p?.name === "web-renderer") return;
    // A confirmed identity supersedes pending model-switch HTTP responses.
    // Thinking-only updates must not cancel an unrelated model selection.
    if ((p?.model && p.model !== this.agentInfo.model) || (p?.provider && p.provider !== this.agentInfo.provider)) {
      this._modelRequestSeq = (this._modelRequestSeq ?? 0) + 1;
    }
    const thinkingChanged = !!(p?.model || p?.provider) || typeof p?.thinkingLevel === "string"
      || typeof p?.thinkingSupported === "boolean" || Array.isArray(p?.thinkingLevels);
    // Live confirmation wins over older HTTP snapshots, including A → B → A
    // model changes where checking the final identity alone is insufficient.
    if (thinkingChanged) this._thinkingRequestSeq = (this._thinkingRequestSeq || 0) + 1;
    const previousProvider = this.agentInfo.provider;
    if (p?.name) this.agentInfo.name = p.name;
    if (p?.model) this.agentInfo.model = p.model;
    if (p?.provider) this.agentInfo.provider = p.provider;
    if (typeof p?.thinkingLevel === "string") this.agentInfo.thinkingLevel = p.thinkingLevel;
    if (typeof p?.thinkingSupported === "boolean") this.agentInfo.thinkingSupported = p.thinkingSupported;
    if (Array.isArray(p?.thinkingLevels)) this.agentInfo.thinkingLevels = p.thinkingLevels;
    else if (p?.model) this.agentInfo.thinkingLevels = undefined;
    if (p?.thinkingDefault !== undefined) this.agentInfo.thinkingDefault = p.thinkingDefault;
    if (Array.isArray(p?.modalities)) this.agentInfo.modalities = p.modalities;
    else if (p?.model) this.agentInfo.modalities = [];
    // Update image upload button visibility for the active session.
    if (this === activeSession.peek()) {
      const btn = document.getElementById("vision-indicator");
      if (btn) btn.hidden = !this.agentInfo.modalities?.includes("image");
    }
    if (typeof p?.contextWindow === "number" && p.contextWindow > 0) {
      this.state.contextWindow = p.contextWindow;
      if (this.state.lastUsage) renderUsage(this);
    }
    refreshModelChip(this);
    if (this === activeSession.peek()) {
      renderInstanceLabel();
      syncAllBalanceChips();
      if (previousProvider !== this.agentInfo.provider) document.dispatchEvent(new Event("ash:provider-changed"));
    }
    if (thinkingChanged) document.dispatchEvent(new CustomEvent("ash:thinking-changed", { detail: { session: this } }));
  },

  "hub:capabilities"(p) {
    this.state.readOnlyContext = !!p?.readOnlyContext;
    this.backendAvailability.value = typeof p?.backendUnavailable === "string" && p.backendUnavailable.trim() ? p.backendUnavailable : null;
    if (this.backendUnavailable && (_dropdownOwner === this || _pendingModelMenu?.session === this)) hideModelDropdown();
    refreshModelChip(this);
  },
  "shell:cwd-change"(p) {
    const previous = this.state.cwd;
    this.state.cwd = p?.cwd ?? "";
    if (previous !== this.state.cwd) {
      document.dispatchEvent(new CustomEvent("ash:cwd-change", { detail: { sessionId: this.id } }));
    }
    refreshCwdChip(this);
    if (this === activeSession.peek()) refreshFilesIfOpen();
  },

  // Queue-lifecycle: when the hub enqueues a message (agent is busy),
  // it pushes agent:queued with the user's submission timestamp.  We
  // render the same optimistic separator + pending box that composer.js
  // does for live viewers, so that replay/reconnect renders queued turns
  // with the correct submission timestamp rather than the dequeue time.
  //
  // We use appendAfterPending so queued messages stack in submission
  // order at the end rather than inverting during replay.
  "agent:queued"(p, meta) {
    const queryText = p?.query ?? "";
    if (!queryText && !p?.images?.length) return;
    // Don't create duplicate optimistic boxes — composer.js may have
    // already done so for live viewers.  During replay the boxes live in
    // the replay fragment, so search the container they were appended to.
    const pendRoot = (this.state.replaying && this._replayFrag) || this.streamEl;
    const existing = findQueued(pendRoot, p);
    if (existing) { attachQueueEdit(existing, this.id, p?.queueId, p?.delivery, p?.revision); return; }
    // Build turn-separator manually (same as renderTurnSep) but append
    // after any pending boxes to preserve submission order.
    const cwd = this.state.cwd ?? "";
    const date = meta?.ts ? new Date(meta.ts) : new Date();
    const sep = document.createElement("div");
    sep.className = "turn-sep";
    sep.innerHTML =
      `<span class="turn-line"></span>` +
      (cwd ? `<span class="turn-cwd">${escape(cwd)}</span>` : "") +
      `<span class="turn-time">${date.toLocaleTimeString()}</span>` +
      `<span class="turn-line"></span>`;
    appendAfterPending(this, sep);
    const box = createUserBox(queryText, p?.images ?? null, meta?.ts);
    box.classList.add("pending");
    box.dataset.queued = queryText;
    box._queryText = queryText;
    attachQueueEdit(box, this.id, p?.queueId, p?.delivery, p?.revision);
    appendAfterPending(this, box);
  },

  "agent:queue-updated"(p) {
    const root = (this.state.replaying && this._replayFrag) || this.streamEl;
    const box = findQueued(root, p, false);
    if (box) updateQueuedBox(box, p);
  },

  "agent:query"(p, meta) {
    this.hasHistory = true;
    closeReply(this);
    finalizeThinking(this);
    finalizeLiveOutput(this);
    startNewSegment(this);
    const queryText = p?.query ?? "";
    // Track last query here too (not just composer.js) so error-card
    // retry works after reconnect/replay as well.
    if (queryText) this.state.lastQuery = queryText;
    const images = Array.isArray(p?.images) ? p.images : null;
    // Match optimistic boxes: first by data-queued (replay), then by
    // _queryText (composer.js live path).  During replay the boxes live
    // in the replay fragment rather than streamEl.
    const pendRoot = (this.state.replaying && this._replayFrag) || this.streamEl;
    const matched = findQueued(pendRoot, p);
    // Slash commands (payload.command === true) are not conversation
    // turns: don't bump the turn counter, and pass turn=null so
    // createUserBox renders no rewind/fork actions for them (contract G).
    const isCommand = p?.command === true;
    if (matched) {
      if (!isCommand) {
        this.state.currentTurn++;
        matched.dataset.turn = String(this.state.currentTurn);
        if (p?.queryId) matched.dataset.queryId = p.queryId;
        if (p?.entryId) matched.dataset.entryId = p.entryId;
      }
      // The authoritative consumed payload wins over a stale optimistic/edit view.
      matched._queryText = queryText;
      const text = matched.querySelector('.q-text'); if (text) text.textContent = queryText;
      matched.classList.remove("pending", "queue-editing");
      for (const node of matched.querySelectorAll('.queue-actions, .queue-editor, .queue-error')) node.remove();
      delete matched.dataset.revision;
      delete matched.dataset.queueSession;
      delete matched.dataset.queueHeading;
      delete matched.dataset.queued;
      delete matched.dataset.queueId;
      delete matched.dataset.withdrawing;
      matched.querySelector(".queue-edit")?.remove();
      matched.querySelector(".queue-status")?.remove();
      delete matched.dataset.delivery;
      {
        // Steering can overtake queued work. Place every consumed message
        // at its actual boundary before pending tasks, including replay.
        const sep = matched.previousElementSibling;
        if (sep?.classList.contains('turn-sep')) sep.remove();
        matched.remove();
        append(this, matched);
        renderTurnSep(this, meta?.ts, matched);
      }
      return;
    }
    if (!isCommand) this.state.currentTurn++;
    const box = createUserBox(queryText, images, meta?.ts, isCommand ? null : this.state.currentTurn);
    if (!isCommand) {
      box.dataset.turn = String(this.state.currentTurn);
      if (p?.queryId) box.dataset.queryId = p.queryId;
      if (p?.entryId) box.dataset.entryId = p.entryId;
    }
    append(this, box);
    renderTurnSep(this, meta?.ts, box);
  },

  // Match the exact query frame, including identical or failed turns.
  // Legacy queries carry entryId directly; uncorrelated legacy tags must
  // never lend a later turn's ID to an earlier failed message.
  "agent:query-tagged"(p) {
    const entryId = p?.entryId;
    const queryId = p?.queryId;
    if (!entryId || !queryId) return;
    const root = (this.state.replaying && this._replayFrag) || this.streamEl;
    for (const b of root?.querySelectorAll(".agent-box[data-turn]:not([data-entry-id])") ?? []) {
      if (b.dataset.queryId === queryId) { b.dataset.entryId = entryId; break; }
    }
  },

  // A queued message was cancelled and dropped before it ran — remove its
  // pending box by ID; only legacy frames without an ID may match by text.
  // Each queued message was rendered as a pair (.turn-sep + pending box) by
  // composer.js or agent:queued, so the separator immediately preceding the
  // box belongs to it and must go too — otherwise an orphaned separator
  // survives in the stream (and in replay, since both frames are replayed).
  // Guard on the sibling actually being a .turn-sep: the box may directly
  // follow another element when no separator was paired with it.
  "agent:queued-done"(p) {
    if (!p?.dropped) return;
    const pendRoot = (this.state.replaying && this._replayFrag) || this.streamEl;
    const matched = findQueued(pendRoot, p, false);
    if (!matched) return;
    if (matched.dataset.withdrawing) return;
    const prev = matched.previousElementSibling;
    matched.remove();
    if (prev?.classList?.contains("turn-sep")) prev.remove();
  },

  "agent:processing-start"() {
    this.state.suppressCompletionNotification = false;
    this.state.lastUsage = null;
    hideUsage(this);
    setBusy(this, true);
    if (!this.state.replaying) setSessionStatus(this.id, "session-streaming");
    if (!this.state.replaying) document.dispatchEvent(new CustomEvent("sse:processing-change", { detail: { sessionId: this.id } }));
    hideThinking(this);
    sweepOrphanThinking(this);
    finalizeThinking(this);
    finalizeLiveOutput(this);
    startNewSegment(this);
    this._subagent = null;
    // Sa maps are NOT cleared at turn boundaries: async subagents outlive the
    // turn and still need them for block attribution. Entries self-clean on
    // launch tool-completed (callId map) and subagent:done (saId map).
    // The hub can suppress a cancelled launch's tool-completed frame. A
    // rejected launch may also have waited for a late cancellation result.
    for (const [callId, block] of this._saBlocksByCallId ?? []) {
      if (block.classList.contains("subagent-cancelled") || (!block._saId && block.classList.contains("subagent-failed"))) {
        this._saBlocksByCallId.delete(callId);
      }
    }
    // _subagentBlock survives — async subagents need it to find their block on completion.
    showThinking(this);
  },

  "agent:request-status"(p) {
    updateRequestStatus(this, p);
  },

  "agent:response-chunk"(p) {
    const blocks = Array.isArray(p?.blocks) ? p.blocks : [];
    const delta = blocks.map(blockToText).join("");
    if (!delta) return;
    finalizeThinking(this);
    appendReplyChunk(this, delta);
  },

  // Replay-only: live chunks already covered the segment.
  "agent:response-segment"(p) {
    if (sawLiveSegment(this)) return;
    if (!p?.text) return;
    finalizeThinking(this);
    appendReplyChunk(this, stripAnsi(p.text));
    // Persisted segments are fragments of the current reply. Keep its text
    // and node open so a reconnect can continue an unfinished Markdown block.
    this.reply.liveSegment = false;
  },

  "agent:thinking-chunk"(p) {
    appendThinkingChunk(this, stripAnsi(p?.text ?? ""));
  },

  "agent:response-done"(p) {
    if (p?.response) fillFinalReply(this, p.response);
    closeReply(this);
  },

  "agent:processing-done"() {
    closeReply(this);
    hideThinking(this);
    finalizeThinking(this);
    finalizeLiveOutput(this);
    renderUsage(this);
    settleTodoBlock(this);
    if (this.usageStripEl) this.usageStripEl.hidden = false;
    setBusy(this, false);
    if (!this.state.replaying) setSessionStatus(this.id, "");
    document.dispatchEvent(new CustomEvent("sse:processing-change", { detail: { sessionId: this.id } }));
    this._subagent = null;
    if (!this.state.replaying && this.streamEl) compactReasoning(this.streamEl);
    this.scheduleReplayFlush();
    if (!this.state.replaying && this === activeSession.peek()) {
      refreshTreeIfOpen();
      const p = this.agentInfo?.provider;
      if (p && BALANCE_PROVIDERS.has(p)) refreshProviderBalance(p);
    }
    if (!this.state.replaying) refreshGitBranch(this);
    // processing-done also closes canceled/failed turns. Only normal completion
    // should announce a ready reply; the next explicit start resets this flag.
    if (!this.state.replaying && !this.state.suppressCompletionNotification) {
      sendSystemNotification(t("notify.done.title"), sessionLabel(this));
    }
  },

  "agent:cancelled"() {
    this.state.suppressCompletionNotification = true;
    cancelReply(this);
    hideThinking(this);
    finalizeThinking(this);
    finalizeLiveOutput(this);
    setBusy(this, false);
    settleTodoBlock(this);
    if (!this.state.replaying) setSessionStatus(this.id, "");
    if (!this.state.replaying) document.dispatchEvent(new CustomEvent("sse:processing-change", { detail: { sessionId: this.id } }));
    this._subagent = null;
    if (!this.state.replaying && this.streamEl) compactReasoning(this.streamEl);
    this.scheduleReplayFlush();
  },

  "agent:error"(p) {
    this.state.suppressCompletionNotification = true;
    closeReply(this);
    hideThinking(this);
    finalizeThinking(this);
    finalizeLiveOutput(this);
    settleTodoBlock(this);
    const raw = String(p?.message ?? "");
    const kind = classifyError(raw);
    // Friendly headline for known categories; the original message is
    // kept in the collapsible details alongside any stack/detail.
    const headline = kind ? t(`error.${kind}`) : raw;
    const detail = kind
      ? [raw, p?.detail ?? p?.stack].filter((x) => String(x ?? "").trim()).join("\n\n")
      : (p?.detail ?? p?.stack);
    const card = renderErrorCard(headline, detail);
    // Action row: open settings for auth errors; retry the query that
    // produced this error (captured now, so replayed cards retry their
    // own turn's query, not the latest one).
    const actions = [];
    if (kind === "auth") {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "err-card-toggle";
      btn.textContent = t("error.open.settings");
      btn.addEventListener("click", openConfigPanel);
      actions.push(btn);
    }
    const lastQuery = this.state.lastQuery;
    if (lastQuery) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "err-card-toggle";
      btn.textContent = t("error.retry");
      btn.addEventListener("click", () => retryLastQuery(lastQuery));
      actions.push(btn);
    }
    if (actions.length) {
      const row = document.createElement("div");
      row.style.cssText = "display:flex; gap:0.5rem; padding:0.5rem 0.85rem; border-top:1px solid rgba(199,106,100,0.15);";
      for (const b of actions) row.appendChild(b);
      card.appendChild(row);
    }
    append(this, card);
    setBusy(this, false);
    if (!this.state.replaying) setSessionStatus(this.id, "");
    if (!this.state.replaying) document.dispatchEvent(new CustomEvent("sse:processing-change", { detail: { sessionId: this.id } }));
    this._subagent = null;
    if (!this.state.replaying && this.streamEl) compactReasoning(this.streamEl);
    this.scheduleReplayFlush();
  },

  "agent:usage"(p) { this.state.lastUsage = p; renderUsage(this); },

  // todolist tool: each call carries the full list. First event creates
  // the card (replay-safe via insertStreamNode), later ones update it in
  // place — replayed sequences therefore settle on the latest state.
  "agent:todo"(p) {
    const todos = Array.isArray(p?.todos) ? p.todos : [];
    createTodoBlock(this);
    updateTodoBlock(this, todos);
  },

  // Contract C1: subagent token usage arrives on its own event.  Deliberately
  // NOT folded into state.lastUsage — that's the main-turn metric rendered by
  // agent:usage (replay path unaffected).  Dropped for now; no per-block
  // usage UI yet.
  "subagent:usage"() {},

  "shell:command-start"(p) { this.hasHistory = true; startShellBlock(this, p ?? {}); },
  "shell:command-done"(p) { finishShellBlock(this, p ?? {}); },
  "shell:queued"(p) { queueShellBlock(this, p ?? {}); },

  "session:title"(p) {
    updateSessionTitle(this.id, p?.title ?? "");
    document.dispatchEvent(new CustomEvent("sse:title"));
  },

  "hub:branch-switched"() {
    // An initial branch header is already covered by the replay reset.
    // After the wire sentinel, a new branch must replace even a replay
    // whose older DOM batches are still mounting.
    if (!this.state.replaying || this._replayWireDone) {
      this.resetForBranchSwitch?.();
      // Contract A: rebuildReplay pushes the synthetic branch frames
      // directly to live SSE clients, terminated by a hub:replay-done
      // frame.  Enter replay mode so they take the batched fragment path
      // instead of being handled as live frames (each synthetic
      // processing-done would otherwise fire a system notification,
      // balance/git fetches, busy flips and a full compactReasoning scan).
      this.enterReplayMode?.();
      clearSaMaps(this);
      this._swarms?.clear();
      this._pendingSwarmCalls?.clear();
    }
    // Contract H: panels holding index-based state (context panel)
    // re-fetch on this event — stale indices would drop wrong messages.
    // Only the active session's switch affects what those panels show; a
    // background session must not clobber the user's current selection.
    if (this === activeSession.peek()) {
      document.dispatchEvent(new CustomEvent("ash:branch-switched"));
      refreshTreeIfOpen();
    }
  },

  "hub:conversation-history"(p) {
    this.receiveConversationHistory?.(p);
  },

  "hub:compaction-marker"(p, meta) {
    if (!this.streamEl) return;
    const presentation = globalThis.AsHubConversationPresentation;
    const target = (this.state.replaying && this._replayFrag) || this.streamEl;
    if (!presentation.appendCompaction(this, target, p, lang.value, p?.compactedAt ?? presentation.activityTimestamp(meta)?.iso, node => append(this, node))) return;
    if (!this.state.replaying && this === activeSession.peek()) {
      document.dispatchEvent(new CustomEvent("ash:branch-switched"));
    }
  },

  "agent:tool-started"(p) {
    // todolist / agentswarm tools — suppress the tool-row.  The TODO card /
    // swarm block (driven by their own events) are the visuals instead.
    // IMPORTANT: close the open reply bubble first, or the post-tool summary
    // text keeps appending to a bubble that now sits ABOVE the new block.
    if (p?.name === TODO_TOOL_NAME || p?.name === SWARM_TOOL_NAME) {
      closeReply(this);
      closeToolGroup(this);
      finalizeThinking(this);
      startNewSegment(this);
      // Remember the swarm launch call id so tool-completed can render the
      // aggregated output into the swarm block (covers branch rebuilds,
      // where no swarm/subagent frames exist).
      if (p?.name === SWARM_TOOL_NAME && p?.toolCallId) {
        (this._pendingSwarmCalls ??= new Map()).set(p.toolCallId, p?.rawInput?.items);
      }
      return;
    }
    // Subagent tool — intercept BEFORE creating a tool-row.
    const isCustomRun = p?.name === "subagent_custom" && p.rawInput?.action === "run";
    if (isCustomRun || Object.hasOwn(SUBAGENT_TOOL_NAMES, p?.name ?? "")) {
      closeReply(this);
      closeToolGroup(this);
      const pendingLabel = isCustomRun ? p.rawInput.role ?? p.rawInput.profile?.name : undefined;
      const type = isCustomRun ? (typeof pendingLabel === "string" ? pendingLabel.slice(0, 60) : t("subagents")) : SUBAGENT_TOOL_NAMES[p.name];
      const taskText = (typeof p?.rawInput === "object" ? p.rawInput?.task : null) ?? p.name;
      const block = createSubagentBlock(this, type, taskText);
      // Remember the launch call id so agent:tool-completed can tell the
      // subagent tool's own completion apart from nested/parallel tools.
      block.dataset.callId = p?.toolCallId ?? "";
      insertStreamNode(this, block);
      this._subagent = block;
      this._subagentBlock = block;
      saMaps(this);
      if (p?.toolCallId) this._saBlocksByCallId.set(p.toolCallId, block);
      return; // Don't create a tool-row.
    }

    closeReply(this);
    finalizeThinking(this);
    startNewSegment(this);
    const row = buildToolRow(p);
    // Nested subagent tool (`${subagentId}-tool-${n}`): route the row into
    // its owning block's body — parallel launches each get their own rows.
    // _subagent stays the fallback for id-less frames.
    const saBlock = this._saBlocksBySaId?.get(saIdFromToolId(p?.toolCallId));
    const nest = saBlock || this._subagent;
    if (nest) {
      const body = nest.querySelector(".subagent-body");
      // Keep the body collapsed — subagents can run dozens of tools, and
      // expanding them inline floods the stream.  Show a live counter in
      // the head instead; the user can click the head to expand.
      if (body) {
        body.appendChild(row);
        nest._toolCount = (nest._toolCount ?? 0) + 1;
        const counter = nest.querySelector(".subagent-tools-count");
        if (counter) counter.textContent = t("subagent.tools", { n: nest._toolCount });
      }
    } else {
      appendToGroup(this, row);
      bumpToolCount(this);
    }
    trackToolRow(this, row);
  },

  "agent:tool-completed"(p) {
    const id = p?.toolCallId ?? "";
    // A suppressed agentswarm launch completing: render the aggregated
    // rawOutput into the linked swarm block's result area.  This is also
    // the only place swarm results survive a branch rebuild, whose
    // synthesized replay contains no swarm/subagent frames at all.
    if (id) {
      const root = (this.state.replaying && this._replayFrag) || this.streamEl;
      const swarmBlock = [...(root?.querySelectorAll(".subagent-swarm") ?? [])]
        .find((b) => b._swarmCallId === id);
      if (swarmBlock) {
        const result = swarmBlock.querySelector(".subagent-result");
        const text = typeof p?.rawOutput === "string" ? p.rawOutput : "";
        if (result && text.trim()) {
          result.hidden = false;
          const rendered = renderToolBody(text.split("\n"));
          if (rendered) result.appendChild(rendered);
        }
        this._pendingSwarmCalls?.delete(id);
        return;
      }
      // Branch-rebuild / truncated-replay fallback: no swarm block exists
      // (synthesized replays carry no swarm frames), but this completion
      // belongs to a suppressed agentswarm call — render the aggregation
      // as a standalone result block instead of dropping it entirely.
      if (this._pendingSwarmCalls?.has(id)) {
        const items = this._pendingSwarmCalls.get(id);
        this._pendingSwarmCalls.delete(id);
        const text = typeof p?.rawOutput === "string" ? p.rawOutput : "";
        const launchFailed = globalThis.AsHubConversationPresentation.diagnosticState(p) === "failed";
        const { failed, degraded } = readSwarmOutcome(text, items);
        if (text.trim() || launchFailed) {
          const block = document.createElement("div");
          block.className = "subagent-block subagent-swarm";
          const head = document.createElement("div");
          head.className = "subagent-head subagent-done";
          const icon = document.createElement("span");
          icon.className = "subagent-icon";
          icon.textContent = launchFailed || failed > 0 ? "✗" : degraded > 0 ? "◐" : "⚡";
          const label = document.createElement("span");
          label.className = "subagent-label";
          label.textContent = t("swarm.title");
          const status = document.createElement("span");
          status.className = "swarm-status";
          status.textContent = launchFailed ? t("subagent.failed")
            : failed > 0 ? t("swarm.failed", { n: failed })
            : degraded === null ? t("activity.ended") : t("swarm.done");
          if (launchFailed || failed > 0) status.classList.add("swarm-failed");
          if (degraded === null) status.classList.add("swarm-unknown");
          if (degraded > 0) {
            status.textContent += ` · ${t("swarm.degraded", { n: degraded })}`;
            status.classList.add("swarm-degraded");
          }
          head.append(icon, label, status);
          const result = document.createElement("div");
          result.className = "subagent-result";
          const rendered = renderToolBody(text.split("\n"));
          if (rendered) result.appendChild(rendered);
          block.append(head, result);
          insertStreamNode(this, block);
        }
        return;
      }
    }
    // The subagent tool's own completion: the id matches the launch call id
    // recorded on the block.  Append the result, then release the nesting
    // slot — later main-agent tools/thinking must render outside the
    // finished block.  The launch map keeps this parallel-safe; the
    // single-slot pointers are the fallback for frames handled before the
    // maps existed.
    const launchBlock = id
      ? (this._saBlocksByCallId?.get(id)
        ?? (this._subagent?.dataset.callId === id ? this._subagent : null)
        ?? (this._subagentBlock?.dataset.callId === id ? this._subagentBlock : null))
      : null;
    if (launchBlock) {
      const result = launchBlock.querySelector(".subagent-result");
      const body = p?.resultDisplay?.body;
      // Rebuilt branches contain raw tool results, without resultDisplay or
      // subagent lifecycle frames. Keep those results available in details.
      const lines = body?.kind === "lines" && Array.isArray(body.lines) && body.lines.length
        ? body.lines : typeof p?.rawOutput === "string" && p.rawOutput.trim()
          ? p.rawOutput.split("\n") : null;
      if (result && lines) {
        result.hidden = false;
        const rendered = renderToolBody(lines);
        if (rendered) result.appendChild(rendered);
      }
      const outcome = globalThis.AsHubConversationPresentation.diagnosticState(p);
      const cancelled = outcome === "cancelled" || launchBlock.classList.contains("subagent-cancelled");
      const failed = outcome === "failed";
      // No linked lifecycle means a rebuilt historical call or a launch
      // rejected before subagent:started. Its tool result is terminal.
      // A linked background launch can finish its tool while still running.
      if (!launchBlock._saId || failed || cancelled) {
        const head = launchBlock.querySelector(".subagent-head");
        head?.querySelector(".subagent-spinner")?.remove();
        const icon = head?.querySelector(".subagent-icon");
        if (cancelled) {
          renderSubagentCancellation(launchBlock, head);
        } else if (failed) {
          launchBlock.classList.add("subagent-failed");
          if (icon) { icon.textContent = "✗"; icon.style.color = "var(--error)"; }
        } else if (icon && !head.classList.contains("subagent-done")) {
          let degraded = outcome === "partial" ? p.degraded : null;
          // Older branch replays have only the kernel's explanatory footer.
          // The recorded outcome takes precedence over text in new replays.
          if (!degraded && p?.subagentOutcome !== true) {
            const raw = typeof p?.rawOutput === "string" ? p.rawOutput : "";
            degraded = /\[Subagent terminated: completion-token budget/.test(raw) ? "budget"
              : /\[Subagent terminated: max iterations/.test(raw) ? "iterations" : null;
          }
          icon.textContent = degraded ? "◐" : "✓";
          if (degraded) {
            icon.style.color = "var(--warning)";
            const badge = document.createElement("span");
            badge.className = "subagent-degraded";
            badge.textContent = t(degraded === "budget" ? "subagent.partial.budget" : "subagent.partial.iterations");
            head.appendChild(badge);
          }
        }
        head?.classList.add("subagent-done");
      }
      refreshActivity(launchBlock);
      if (this._subagent === launchBlock) this._subagent = null;
      // While waiting for a slot the kernel can report a generic tool
      // failure before the bridge emits the keyed cancellation. There is no
      // child ID to look up on this path, so retain this launch until then.
      if (launchBlock._saId || !failed || cancelled) this._saBlocksByCallId?.delete(id);
      return;
    }
    // Find the tool row.  Nested subagent tools search their owning block
    // so the completion mark lands on the right row under parallel
    // launches; everything else searches the whole stream root (replay
    // fragment or streamEl): the subagent block lives inside it, so nested
    // rows match too, and a main-agent tool completing in a parallel batch
    // is found instead of leaking into the subagent result area.
    const saBlock = this._saBlocksBySaId?.get(saIdFromToolId(id));
    const root = saBlock || ((this.state.replaying && this._replayFrag) || this.streamEl);
    const row = id ? (this.liveOutput?.rows.get(id) ?? root?.querySelector(`.tool-row[data-call-id="${CSS.escape(id)}"]`)) : null;
    if (!row) return;
    const outcome = globalThis.AsHubConversationPresentation.diagnosticState(p);
    row.classList.add(outcome === "failed" ? "err" : outcome === "ended" ? "ok" : outcome);
    refreshToolSummaries(row);
    const summary = p?.resultDisplay?.summary ?? "";
    const mark = outcome === "cancelled" ? `■ ${t("subagent.cancelled")}`
      : outcome === "partial" ? `◐ ${t(p.degraded === "budget" ? "subagent.partial.budget" : "subagent.partial.iterations")}`
      : outcome !== "failed" ? "✓" : Number.isFinite(p?.exitCode) && p.exitCode !== 0 ? `✗ exit ${p.exitCode}` : "✗";
    const tail = document.createElement("span");
    tail.className = "tool-mark";
    tail.textContent = (summary ? ` ${summary} ` : "  ") + mark;
    row.appendChild(tail);

    if (!absorbAsToolBody(this, id)) {
      const body = p?.resultDisplay?.body;
      if (body?.kind === "lines" && Array.isArray(body.lines) && body.lines.length) {
        const block = renderToolBody(body.lines);
        row.parentNode.insertBefore(block, row.nextSibling);
      } else if (body?.kind === "diff" && body.diff) {
        let preview = row.previousElementSibling;
        while (preview && !preview.classList.contains("diff-preview")) {
          preview = preview.previousElementSibling;
        }
        if (preview) {
          preview.classList.remove("diff-preview");
          row.parentNode.insertBefore(preview, row.nextSibling);
        } else {
          const block = renderDiffBlock(body.diff, body.filePath);
          row.parentNode.insertBefore(block, row.nextSibling);
        }
      }
    }
    refreshActivity(row);
    maybeScroll(this);
  },

  "agent:tool-output-chunk"(p) {
    appendLiveOutputChunk(this, p?.chunk ?? "", p?.toolCallId);
  },

  "permission:request"(p) {
    closeReply(this);
    if (!this.streamEl) return;

    const requestId = p?.requestId || "";
    const title = p?.title || "File operation";

    const filePath = p?.metadata?.filePath || "";
    const description = p?.description || "";
    const diff = p?.metadata?.diff || "";

    const card = document.createElement("div");
    card.className = "permission-card";
    card.dataset.requestId = requestId;
    card.dataset.sessionId = this.id ?? "";
    card.setAttribute("role", "alertdialog");
    card.setAttribute("aria-live", "assertive");

    // Shield icon SVG
    const shieldIcon = `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2s7 4 7 10v5.5a1 1 0 0 1-.6.9l-6.4 3-6.4-3a1 1 0 0 1-.6-.9V12c0-6 7-10 7-10z"/><line x1="12" y1="8" x2="12" y2="13"/><circle cx="12" cy="15.5" r="0.8" fill="currentColor" stroke="none"/></svg>`;

    card.innerHTML =
      `<div class="permission-left-bar"></div>` +
      `<div class="permission-main">` +
        `<div class="permission-head">` +
          `<span class="permission-icon">${shieldIcon}</span>` +
          `<span class="permission-label">${escape(title)}</span>` +

        `</div>` +
        (filePath || description ? `<div class="permission-body">` +
          (filePath ? `<div class="permission-path">${escape(filePath)}</div>` : "") +
          (description ? `<div class="permission-desc">${escape(description)}</div>` : "") +
        `</div>` : "") +
        `<div class="permission-actions">` +
          `<div class="permission-actions-left">` +
            `<button class="permission-btn deny">` +
              `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"><line x1="7" y1="7" x2="17" y2="17"/><line x1="17" y1="7" x2="7" y2="17"/></svg>` +
              `<span>${escape(t("permission.deny"))}</span>` +
            `</button>` +
          `</div>` +
          `<div class="permission-actions-right">` +
            `<span class="permission-countdown" role="timer" aria-live="off"><span class="perm-count-text"></span></span>` +
            `<span class="permission-timeout-note">${escape(t("permission.timeout_note"))}</span>` +
            `<button class="permission-btn approve-all" title="${escape(t("permission.approve_all_hint"))}">` +
              `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="5 13 10 18 19 6"/><polyline points="5 13 10 18 19 6" opacity="0.4" transform="translate(-3,-2)"/></svg>` +
              `<span>${escape(t("permission.approve_all"))}</span>` +
            `</button>` +
            `<button class="permission-btn approve">` +
              `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="5 13 10 18 19 6"/></svg>` +
              `<span>${escape(t("permission.approve"))}</span>` +
            `</button>` +
          `</div>` +
        `</div>` +
      `</div>`;

    if ((p?.kind === 'file-write' && p.manualOnly === true) || (p?.explicit && !p.desktopApplication) || p?.acpExtendedOption === null) card.querySelector('.approve-all')?.remove();
    if (p?.requiresDesktop && p.acpExtendedOption !== undefined) card.querySelector('.approve')?.remove();
    if (Array.isArray(p?.items)) appendApprovalPreview(card.querySelector('.permission-main'), p.items);

    const relabel = () => presentApproval(card, p);
    card._relabelPermission = relabel;
    relabel();

    // Diff preview appended after main (collapsed with fade + expand toggle)
    let diffWrap = null;
    let diffPreview = null;
    let diffToggle = null;
    if (diff) {
      const preview = renderDiffBlock(diff, filePath || title);
      preview.classList.add("permission-diff");
      diffPreview = preview;
      diffWrap = document.createElement("div");
      diffWrap.className = "permission-diff-wrap";
      diffWrap.appendChild(preview);
      diffToggle = document.createElement("button");
      diffToggle.type = "button";
      diffToggle.className = "permission-diff-toggle";
      diffToggle.textContent = t("permission.expand_diff");
      diffToggle.addEventListener("click", () => {
        const expanded = diffWrap.classList.toggle("expanded");
        diffToggle.textContent = expanded ? t("permission.collapse_diff") : t("permission.expand_diff");
      });
      diffWrap.appendChild(diffToggle);
      card.querySelector(".permission-main")?.appendChild(diffWrap);
    }

    // Only the server can distinguish a pending request from historical replay.
    if (this.state.replaying && !p?.pending) {
      card.classList.add("decided");
      card.querySelectorAll(".permission-btn").forEach((b) => b.disabled = true);
      card.querySelector(".permission-countdown")?.remove();
      card.querySelector(".permission-timeout-note")?.remove();
      const status = document.createElement("span");
      status.className = "permission-status";
      status.dataset.i18n = "permission.handled";
      status.textContent = t("permission.handled");
      card.querySelector(".permission-actions-right")?.appendChild(status);
      insertStreamNode(this, card);
      // Fragment has no layout — measure the diff clip in onReplayDone.
      if (diffWrap) card._needsClipMeasure = true;
      return;
    }

    // Approve All is session-wide: require a two-step confirm (~3s arm window)
    const approveAllBtn = card.querySelector(".approve-all");
    let confirmTimer = null;
    const disarmApproveAll = () => {
      if (confirmTimer) { clearTimeout(confirmTimer); confirmTimer = null; }
      if (approveAllBtn) {
        approveAllBtn.classList.remove("confirming");
        relabel();
      }
    };
    card._disarm = disarmApproveAll;

    // Countdown
    const countText = card.querySelector(".perm-count-text");
    const expiresAt = p?.expiresAt ?? Date.now() + 30_000;
    const updateClock = () => {
      const remaining = Math.max(0, Math.ceil((expiresAt - Date.now()) / 1000));
      if (countText) countText.textContent = formatApprovalTime(remaining);
      card.classList.toggle("countdown-urgent", remaining <= 10);
      return remaining;
    };
    updateClock();
    const tick = () => {
      if (!card.isConnected && !this.state.replaying) { clearInterval(timer); return; }
      const remaining = updateClock();
      if (remaining <= 0) {
        clearInterval(timer);
        disarmApproveAll();
        // Keep the card as a greyed terminal state (audit trail) instead of removing it
        card.classList.add("decided", "timeout");
        card.querySelectorAll(".permission-btn").forEach((b) => b.disabled = true);
        card.querySelector(".permission-countdown")?.remove();
        card.querySelector(".permission-timeout-note")?.remove();
        const status = document.createElement("span");
        status.className = "permission-status";
        status.dataset.i18n = "permission.timed_out";
        status.textContent = t("permission.timed_out");
        card.querySelector(".permission-actions-right")?.appendChild(status);
      }
    };
    const timer = setInterval(tick, 1000);
    card._timer = timer;

    let deciding = false;
    const decide = async (outcome, sessionWide) => {
      if (!card.isConnected || deciding || card.classList.contains("decided")) return;
      deciding = true;
      card.querySelectorAll(".permission-btn").forEach(b => b.disabled = true);
      try {
        const response = await fetch("/api/permission/decide", {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ requestId, outcome, sessionId: this.id, sessionWide }),
        });
        // A different window may already have decided. Only the host event can
        // tell us its decision, but this request can no longer be retried.
        if (response.status === 409) {
          if (!card.classList.contains("decided")) {
            if (expiresAt <= Date.now()) tick();
            else showApprovalResult(card, "handled");
          }
          return;
        }
        if (!response.ok) throw new Error(await response.text() || `HTTP ${response.status}`);
        const ack = await response.json();
        if (!card.dataset.hostOutcome) showApprovalResult(card, ack.outcome ?? outcome);
      } catch (err) {
        if (!card.isConnected || card.classList.contains("decided")) return;
        toast(String(err.message ?? err), { type: "error" });
        if (Date.now() < expiresAt) {
          card.querySelectorAll(".permission-btn").forEach(b => b.disabled = false);
        }
      } finally { deciding = false; }
    };

    card.querySelector(".deny")?.addEventListener("click", () => decide("denied", false));
    card.querySelector(".approve")?.addEventListener("click", () => decide("approved", false));
    approveAllBtn?.addEventListener("click", () => {
      if (approveAllBtn.classList.contains("confirming")) {
        decide("approved", true);
        return;
      }
      approveAllBtn.classList.add("confirming");
      relabel();
      confirmTimer = setTimeout(disarmApproveAll, 3000);
    });

    insertStreamNode(this, card);
    if (expiresAt <= Date.now()) tick();
    // Only notify about requests that can still be decided.
    if (!this.state.replaying && !card.classList.contains('decided')) {
      const label = sessionLabel(this);
      const detail = description || title;
      sendSystemNotification(
        t("notify.permission.title"),
        [label, detail].filter(Boolean).join(" — ")
      );
    }
    // Only offer expand when the diff is actually clipped.  Measure after
    // layout (rAF): replay frames are deferred to onReplayDone since the
    // fragment has no layout; a 0 height means no layout yet (hidden
    // view) — flagged for re-measure on visibilitychange / onReplayDone.
    if (diffPreview && diffWrap) {
      card._needsClipMeasure = true;
      requestAnimationFrame(() => measureDiffClip(card));
    }
  },

  "permission:resolved"(p) {
    const root = (this.state.replaying && this._replayFrag) || this.streamEl;
    const card = root?.querySelector(`.permission-card[data-request-id="${CSS.escape(String(p?.requestId ?? ""))}"]`);
    if (!card) return;
    card.dataset.hostOutcome = p.outcome;
    showApprovalResult(card, p.outcome);
  },

  "permission:request-cleanup"() {
    // Mark stale permission cards as handled (when tool finishes); keep them as audit trail
    if (this.streamEl) {
      for (const card of this.streamEl.querySelectorAll(".permission-card")) {
        if (card.classList.contains("decided")) continue;
        clearInterval(card._timer);
        card._disarm?.();
        card.classList.add("decided", "timeout");
        card.querySelectorAll(".permission-btn").forEach((b) => b.disabled = true);
        card.querySelector(".permission-countdown")?.remove();
        card.querySelector(".permission-timeout-note")?.remove();
        const right = card.querySelector(".permission-actions-right");
        if (right && !right.querySelector(".permission-status")) {
          const status = document.createElement("span");
          status.className = "permission-status";
          status.textContent = t("permission.handled");
          right.appendChild(status);
        }
      }
    }
  },

  "ui:info"(p, meta) {
    const presentation = globalThis.AsHubConversationPresentation;
    const root = (this.state.replaying && this._replayFrag) || this.streamEl;
    if (presentation.applyCompactionNotice(this, root, p?.message, lang.value, presentation.activityTimestamp(meta)?.iso, node => append(this, node))) return;
    const row = document.createElement("div");
    row.className = "ui-info";
    row.textContent = String(p?.message ?? "");
    append(this, row);
  },
  "ui:error"(p) {
    append(this, renderErrorCard(p?.message || t("command.failed"), null));
  },

  // Hub sentinel: fired synchronously after the replay loop so the client
  // can exit batching mode deterministically, even when live events from
  // an active turn arrive immediately after replay.
  "hub:replay-done"(p) {
    // The processing-start can be outside a bounded reconnect window. The
    // host snapshots actual activity at the boundary; don't invent a turn.
    if (this._historyReplay && typeof p?.activity === 'boolean') setBusy(this, p.activity);
    this._replayWireDone = true;
    if (this.state.replaying) this.exitReplayMode();
  },

  "subagent:started"(p) {
    // Sync launches: block already created by the agent:tool-started
    // interception — link the earliest un-linked block to this subagentId
    // (launches and starts arrive in the same order) so nested tool events
    // can find their block.
    const saId = p?.subagentId;
    if (!saId) return;
    saMaps(this);
    if (this._saBlocksBySaId.has(saId)) return;
    // A swarm owns its own child block. New frames identify the launch tool;
    // only old replay frames need the launch-order fallback.
    if (!p.swarmId) {
      const block = p.toolCallId ? this._saBlocksByCallId.get(p.toolCallId)
        : [...this._saBlocksByCallId.values()].find(launch => !launch._saId && !launch.classList.contains("subagent-failed"));
      if (block && !block._saId) {
        block._saId = saId;
        this._saBlocksBySaId.set(saId, block);
        const badge = block.querySelector(".subagent-type-badge");
        if (badge && typeof p.label === "string" && p.label) badge.textContent = p.label;
        return;
      }
    }
    // Swarm / async launches have no launch tool call, hence no block —
    // create one from the event itself, or this subagent's inner tools
    // would spill into the main stream as a flat tool-group.
    const block = createSubagentBlock(this, typeof p?.label === "string" && p.label ? p.label : p?.type ?? "explore", p?.task ?? "");
    block._saId = saId;
    this._saBlocksBySaId.set(saId, block);
    this._subagent = block;
    // Nest into the owning swarm's body — only when the payload names a
    // swarm (backend tags every swarm item).  Non-swarm async launches go
    // to the stream directly; a latest-swarm fallback would mis-nest them.
    const swarmBlock = p?.swarmId ? this._swarms?.get(p.swarmId) : null;
    const swarmBody = swarmBlock?.querySelector(".subagent-body");
    if (swarmBody) {
      swarmBody.hidden = false;
      swarmBody.appendChild(block);
    } else {
      insertStreamNode(this, block);
    }
  },

  "subagent:done"(p) {
    // Parallel-safe lookup: prefer the block linked to this subagentId so
    // one subagent's done can't mark another's block complete; the
    // single-slot pointers remain the fallback for no-id frames.
    const saId = p?.subagentId ?? "";
    let block = this._saBlocksBySaId?.get(saId);
    if (!block && p?.toolCallId) {
      const launch = this._saBlocksByCallId?.get(p.toolCallId);
      if (launch && (!saId || launch._saId === saId)) block = launch;
    }
    if (!saId && !p?.toolCallId) block = this._subagent || this._subagentBlock;
    if (!block) return;
    const head = block.querySelector(".subagent-head");
    const spinner = head?.querySelector(".subagent-spinner");
    if (spinner) spinner.remove();
    const icon = head?.querySelector(".subagent-icon");
    const outcome = block.classList.contains("subagent-cancelled") ? "cancelled"
      : globalThis.AsHubConversationPresentation.diagnosticState(p);
    const cancelled = outcome === "cancelled";
    const err = outcome === "failed" ? (typeof p?.error === "string" && p.error ? p.error : t("subagent.failed")) : null;
    // Ran to a limit instead of finishing: render a warning "partial" state
    // distinct from the success ✓ and the failure ✗.
    const degraded = outcome === "partial" ? p.degraded : null;
    if (cancelled) {
      renderSubagentCancellation(block, head);
    } else if (icon) {
      icon.textContent = err ? "✗" : degraded ? "◐" : "✓";
      if (err) icon.style.color = "var(--error)";
      else if (degraded) icon.style.color = "var(--warning)";
    }
    head?.classList.add("subagent-done");
    if (err) block.classList.add("subagent-failed");
    if (degraded && head) {
      const badge = document.createElement("span");
      badge.className = "subagent-degraded";
      badge.textContent = t(degraded === "budget" ? "subagent.partial.budget" : "subagent.partial.iterations");
      head.appendChild(badge);
      const used = Number(p?.tokensUsed);
      if (Number.isFinite(used) && used > 0) {
        const tk = document.createElement("span");
        tk.className = "subagent-tokens-used";
        tk.textContent = `↯ ${fmtNum(used)} tk`;
        head.appendChild(tk);
      }
    }
    const usage = p?.usage;
    if (head && Number.isFinite(usage?.requests) && usage.requests > 0 && !head.querySelector('.subagent-usage-badge')) {
      const badge = document.createElement('span');
      badge.className = 'subagent-usage-badge';
      const estimated = usage.estimatedRequests > 0 ? '≈' : '';
      const seconds = `${(usage.elapsedMs / 1000).toFixed(1)} s`;
      badge.textContent = `${usage.requests}× · ↑${estimated}${fmtNum(usage.input)} ↓${fmtNum(usage.output)} · ${seconds}`;
      badge.title = `${t('subagent.usage')} · ${t('subagent.cachedInput')}: ${fmtNum(usage.cached)}${estimated ? ` · ${t('subagent.usageEstimated')}` : ''}`;
      head.appendChild(badge);
    }
    // A resume ID points to a retained checkpoint. Older success frames may
    // lack a resumable flag, but failed or cancelled runs never offer one.
    const badgeId = saId || block._saId || "";
    if (!cancelled && !err && p?.resumable !== false && badgeId && head && !head.querySelector(".subagent-id")) {
      const badge = document.createElement("span");
      badge.className = "subagent-id";
      badge.textContent = `#${badgeId}`;
      head.appendChild(badge);
    }
    if (err) {
      const result = block.querySelector(".subagent-result");
      if (result) {
        const el = document.createElement("div");
        el.style.color = "var(--error)";
        el.textContent = `${t("subagent.failed")}: ${err.slice(0, 200)}`;
        result.appendChild(el);
      }
    }
    // Auto-expand the result area (not the tool body — that stays collapsed
    // behind the counter) only if the user hasn't toggled manually.
    if (!block.dataset.userToggled) {
      const result = block.querySelector(".subagent-result");
      if (result && result.children.length > 0) result.hidden = false;
    }
    // _subagentBlock survives for the async path where _subagent gets nulled.
    // Release only the saId link and the _subagent slot so later main-agent
    // tools don't nest into this finished block. The _saBlocksByCallId entry
    // and _subagentBlock must survive: on the sync path the launch's
    // agent:tool-completed arrives AFTER done and needs them to append the
    // result (it self-cleans the callId entry when it finalizes the block).
    refreshActivity(block);
    if (saId) this._saBlocksBySaId?.delete(saId);
    if (this._subagent === block) this._subagent = null;
  },

  // Swarm progress block: one card per AgentSwarm launch, updated in place
  // by progress/done frames (replay receives them in order, so the block
  // settles on its terminal state).
  "subagent:swarm-started"(p) {
    const swarmId = p?.swarmId;
    if (!swarmId) return;
    const block = document.createElement("div");
    block.className = "subagent-block subagent-swarm";
    block._swarmTotal = Number(p?.total ?? 0);
    block.innerHTML =
      `<div class="subagent-head">` +
        `<span class="subagent-icon">⚡</span>` +
        `<span class="subagent-label">${escape(t("swarm.title"))}</span>` +
        `<span class="swarm-count">0/${block._swarmTotal}</span>` +
        `<span class="swarm-status"></span>` +
        `<span class="subagent-spinner"></span>` +
      `</div>` +
      `<div class="subagent-body" hidden></div>` +
      `<div class="subagent-result" hidden></div>`;
    // Link the suppressed agentswarm tool call so its tool-completed can
    // render the aggregated output into this block's result area.  FIFO:
    // tool-started and swarm-started fire in the same order, so the oldest
    // pending call belongs to this swarm.
    if (this._pendingSwarmCalls?.size) {
      block._swarmCallId = this._pendingSwarmCalls.keys().next().value;
      this._pendingSwarmCalls.delete(block._swarmCallId);
    }
    // Per-item subagent blocks are nested into the body by subagent:started —
    // click toggles the whole swarm open/closed.
    block.querySelector(".subagent-head")?.addEventListener("click", () => {
      block.dataset.userToggled = "1";
      const body = block.querySelector(".subagent-body");
      if (body && body.children.length > 0) body.hidden = !body.hidden;
    });
    insertStreamNode(this, block);
    swarms(this).set(swarmId, block);
  },

  "subagent:swarm-progress"(p) {
    const block = p?.swarmId && this._swarms?.get(p.swarmId);
    if (!block) return;
    updateSwarmCount(block, p);
    refreshActivity(block);
  },

  "subagent:swarm-done"(p) {
    const swarmId = p?.swarmId;
    const block = swarmId && this._swarms?.get(swarmId);
    if (!block) return;
    updateSwarmCount(block, p);
    const head = block.querySelector(".subagent-head");
    head?.classList.add("subagent-done");
    head?.querySelector(".subagent-spinner")?.remove();
    const failed = Number(p?.failed ?? 0);
    const status = head?.querySelector(".swarm-status");
    if (p?.cancelled === true) {
      if (status) status.textContent = "";
      renderSubagentCancellation(block, head);
    } else if (status) {
      status.textContent = failed > 0 ? t("swarm.failed", { n: failed }) : t("swarm.done");
      if (failed > 0) status.classList.add("swarm-failed");
      // Items that hit a budget/iteration limit still finish the swarm —
      // surface their count as a warning alongside the done/failed label.
      const degraded = Number(p?.degraded ?? 0);
      if (degraded > 0) {
        status.textContent += ` · ${t("swarm.degraded", { n: degraded })}`;
        status.classList.add("swarm-degraded");
      }
    }
    // Collapse the per-item body on completion (unless the user toggled it).
    if (!block.dataset.userToggled) {
      const body = block.querySelector(".subagent-body");
      if (body) body.hidden = true;
    }
    refreshActivity(block);
    // Terminal: release the map entry; the DOM block stays in the stream.
    this._swarms.delete(swarmId);
  },

  // Keepalive sent by server before _ensureBridge to prevent the 500ms
  // safety timer from firing during lazy session restore.
  // Resets the safety timer directly; receiveFrame skips scheduleReplayFlush
  // for this event to avoid the 12ms debounce (since _ensureBridge may take
  // 200ms+ before real replay frames arrive).
  "hub:replay-starting"() {
    if (this.beginReconnectReplay) this.beginReconnectReplay();
    else {
      this.resetForBranchSwitch?.();
      this.enterReplayMode?.();
      if (this.replayFlushTimer) clearTimeout(this.replayFlushTimer);
      this.replayFlushTimer = setTimeout(() => this.exitReplayMode(), 500);
    }
  },
};

// Heavy work deferred until replay batch completes — invoked by
// SessionView.exitReplayMode().
export const onReplayDone = (session, { preserveScroll = false } = {}) => {
  if (!session?.streamEl) return;
  sweepOrphanThinking(session);
  // Diff previews rendered during replay lived in a DocumentFragment with
  // no layout — measure their clipped state now that they're mounted.
  for (const card of session.streamEl.querySelectorAll(".permission-card")) measureDiffClip(card);
  // compactReasoning is already done on the fragment before appending
  // (see SessionView.exitReplayMode).  Schedule the heavy async work —
  // unless the view was torn down right after replay (tab closed /
  // resync), in which case the idle batches would run on detached DOM.
  if (session.streamEl.isConnected) {
    highlightWithin(session.streamEl, { async: true });
    renderMathIn(session.streamEl, { async: true });
  }
  if (!preserveScroll) forceScrollBottom(session);
  refreshGitBranch(session);
  refreshModelChip(session);
  refreshCwdChip(session);
  syncAllBalanceChips();
  // Replay may finish after the user switches to a different conversation.
  if (activeSession.peek() === session) {
    const btn = document.getElementById("vision-indicator");
    if (btn) btn.hidden = !session.agentInfo?.modalities?.includes("image");
  }
};

export const seedSessionInfo = (session, info) => {
  if (!session || !info) return;
  session.hasHistory ||= info.hasHistory === true;
  session.hasCustomTitle = info.hasCustomTitle === true;
  session.projectId = info.projectId ?? null;
  if (info.readOnlyContext) session.state.readOnlyContext = true;
  // A late session-list response must not override the live capability snapshot.
  if (session.backendAvailability.peek() === undefined && typeof info.backendUnavailable === "string" && info.backendUnavailable.trim()) {
    session.backendAvailability.value = info.backendUnavailable;
    if (_dropdownOwner === session || _pendingModelMenu?.session === session) hideModelDropdown();
  }
  if (info.cwd && !session.state.cwd) session.state.cwd = info.cwd;
  if (info.model && !session.agentInfo.model) session.agentInfo.model = info.model;
  if (info.provider && !session.agentInfo.provider) session.agentInfo.provider = info.provider;
  if (session.usageStripEl) session.usageStripEl.hidden = false;
  refreshModelChip(session);
  refreshCwdChip(session);
  refreshGitBranch(session);
};

const refreshModelChip = (session) => {
  if (!session?.modelEl) return;
  const wrap = session.modelEl.closest(".terminal-wrap");
  if (wrap?.dataset.uiUsageModelShow !== "true") { session.modelEl.hidden = true; return; }
  if (session.kind === "antigravity") {
    session.modelEl.textContent = t("new.antigravity");
    session.modelEl.title = t("antigravity.owns.session");
    session.modelEl.disabled = true;
    session.modelEl.hidden = false;
    return;
  }
  const ai = session.agentInfo;
  const showThink = ai?.thinkingSupported && ai?.thinkingLevel && ai.thinkingLevel !== "off" && ai.thinkingLevel !== "default";
  const modelLabel = ai?.model && ai?.provider ? `${ai.model}@${ai.provider}` : ai?.model;
  const modelText = [modelLabel, showThink ? `[${(Array.isArray(ai.thinkingLevels) ? thinkingLabel(ai.thinkingLevel) : reasoningLabel(ai.thinkingLevel, ai.provider))}]` : ""].filter(Boolean).join(" ");

  // Combined model + balance
  const balanceText = session.modelEl?._balanceLabel ?? "";
  const text = [modelText || t("model.choose"), balanceText].filter(Boolean).join(" · ");
  session.modelEl.title = text; // Keep the full label available when the chip is truncated.
  session.modelEl.textContent = text;
  session.modelEl.disabled = !!(session.backendUnavailable || session._backendSwitchPending);
  session.modelEl.hidden = false;

  // Guard on the chip element itself, not the session: resync() rebuilds
  // the shell, so the chip is a fresh node that must be re-bound, while
  // re-running refreshModelChip on the same chip stays a no-op.
  if (session.modelPickerEl && !session.modelEl._pickerBound) {
    session.modelEl._pickerBound = true;
    session.modelEl.addEventListener("click", (ev) => {
      ev.stopPropagation();
      if (session.kind === "antigravity") return;
      toggleModelDropdown(session);
    });
  }
};

// ── Model picker dropdown ───────────────────────────────────────────

let _allModelsCache = null;  // { providers: [{ name, models: [{id, modalities}] }] }
const emptyModelCatalog = { providers: [] };
let _modelCacheGeneration = 0;

// Exposed for config panel to invalidate after provider changes.
export const invalidateModelCache = () => {
  _allModelsCache = null;
  return ++_modelCacheGeneration;
};
export const getModelCacheGeneration = () => _modelCacheGeneration;
export const setModelCache = (data, generation = _modelCacheGeneration) => {
  if (generation !== _modelCacheGeneration || !Array.isArray(data?.providers)
    || !data.providers.every(p => typeof p?.name === "string" && Array.isArray(p.models)
      && p.models.every(m => typeof m?.id === "string"))) return false;
  _allModelsCache = data;
  return true;
};

// Build a quick lookup: "provider:model" -> modalities or undefined.
const getModelCapabilities = () => {
  if (!_allModelsCache) return null;
  const caps = new Map();
  for (const p of _allModelsCache.providers || []) {
    for (const m of p.models || []) {
      if (m.modalities) caps.set(`${p.name}:${m.id}`, m.modalities);
    }
  }
  return caps;
};

// Check if the given model+provider supports image input.
export const modelSupportsImages = (model, provider) => {
  const caps = getModelCapabilities();
  if (!caps) return false;
  return caps.get(`${provider}:${model}`)?.includes("image") ?? false;
};

// One shared dropdown for all sessions, owned by this module and living on
// document.body for the app's lifetime.  Per-session dropdowns were moved
// to body on first open and leaked there (300+ nodes plus listeners) when
// the session tab closed; a singleton cannot leak and survives resync().
let _sharedDropdown = null;
let _dropdownOwner = null;    // session the open dropdown is anchored to
let _dropdownAnchor = null;   // chip node the open dropdown was positioned on
let _pendingModelMenu = null;
let _dropdownObserver = null; // MutationObserver watching for anchor removal
let _stopBackendVisibility = null;
let _switchBackends = new Map();
let _thinkingLoadSeq = 0;
let _dropdownBuiltFor = null; // _allModelsCache reference the DOM was built from

const canSwitchBackend = session => {
  if (!session) return false;
  const info = getSession(session.id);
  const pinned = pinnedIds.value.has(session.id);
  const dedicated = conversationEntries.value.some(entry => entry.sessionId === session.id);
  if (session.kind !== "agent" || session.backendUnavailable ||
      session.hasHistory !== false || session.state.replaying || session.state.lastQuery || session.state.isSubmitting ||
      session.state.isProcessing || session._backendSwitchPending || session.state.readOnlyContext) return false;
  return !((info ? info.projectId : session.projectId) || info?.hasHistory ||
    info?.hasCustomTitle || session.hasCustomTitle || pinned || dedicated);
};

const loadSwitchBackends = async signal => {
  try {
    const response = await fetch("/integrations", { cache: "no-store", signal });
    if (!response.ok) return new Map();
    const data = await response.json();
    const backends = Array.isArray(data?.conversationBackends) ? data.conversationBackends : [];
    return new Map(backends.filter(backend => backend?.switchFromAgent === true &&
      typeof backend.kind === "string" && /^[a-z0-9][a-z0-9-]*$/.test(backend.kind) &&
      typeof backend.label === "string" && backend.label.trim() && typeof backend.providerLabel === "string")
      .map(backend => [backend.kind, backend]));
  } catch { return new Map(); }
};

const updateBackendVisibility = (dropdown, session) => {
  const search = dropdown.querySelector(".model-search-input");
  const query = search?.value.toLowerCase().trim() ?? "";
  const eligible = canSwitchBackend(session);
  for (const option of dropdown.querySelectorAll(".model-backend")) {
    const backend = _switchBackends.get(option.dataset.backend);
    const terms = backend && `${backend.label} ${backend.providerLabel} ${backend.kind}${backend.kind === "antigravity" ? " acp 谷歌" : ""}`;
    const hidden = !eligible || !terms?.toLowerCase().includes(query);
    const restoreFocus = hidden && !option.hidden && option === document.activeElement;
    option.hidden = hidden;
    if (restoreFocus) search?.focus({preventScroll:true});
  }
};

const openBackend = async (session, targetKind) => {
  if (!_switchBackends.has(targetKind) || !canSwitchBackend(session)) return;
  const detail = { id: session.id };
  if (!document.dispatchEvent(new CustomEvent("ash:prepare-backend-switch", { detail, cancelable: true }))) return;
  session._backendSwitchPending = true;
  session.modelEl.disabled = true;
  document.dispatchEvent(new CustomEvent("ash:busy-change"));
  hideModelDropdown();
  try {
    const response = await fetch(`/${session.id}/backend`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ kind: targetKind }),
    });
    if (!response.ok) throw new Error(await response.text() || `HTTP ${response.status}`);
    const { instanceId, kind } = await response.json();
    if (typeof instanceId !== "string" || !/^[0-9a-f]{4,32}$/.test(instanceId) || kind !== targetKind) throw new Error("Invalid session response");
    replaceSessionTab(session.id, instanceId, kind);
  } catch (error) {
    toast(t("backend.switch.failed"), { type: "error", detail: String(error?.message ?? error) });
  } finally {
    session._backendSwitchPending = false;
    refreshModelChip(session);
    document.dispatchEvent(new CustomEvent("ash:busy-change"));
  }
};

const hideModelDropdown = () => {
  const dd = _sharedDropdown;
  _pendingModelMenu?.controller.abort();
  _pendingModelMenu = null;
  _thinkingLoadSeq++;
  _stopBackendVisibility?.();
  _stopBackendVisibility = null;
  _switchBackends.clear();
  _dropdownOwner = null;
  if (_dropdownAnchor) _dropdownAnchor.ariaExpanded = "false";
  _dropdownAnchor = null;
  if (_dropdownObserver) {
    _dropdownObserver.disconnect();
    _dropdownObserver = null;
  }
  if (!dd) return;
  dd.hidden = true;
  if (dd._closeHandler) {
    document.removeEventListener("click", dd._closeHandler);
    dd._closeHandler = null;
  }
};

const getSharedDropdown = () => {
  if (_sharedDropdown) return _sharedDropdown;
  const dd = document.createElement("div");
  dd.className = "model-dropdown";
  dd.setAttribute("role", "dialog");
  dd.dataset.i18nAria = "model.choose";
  dd.setAttribute("aria-label", t("model.choose"));
  dd.hidden = true;
  // Event delegation: a single click listener for every .model-option,
  // bound once — no per-option listeners to re-attach on rebuild.
  dd.addEventListener("click", async (ev) => {
    // Rendering a new selection replaces the clicked button; stop bubbling
    // before the outside-click listener sees that now-detached target.
    ev.stopPropagation();
    const session = _dropdownOwner;
    if (!session || session.backendUnavailable || session._modelSelectionPending || session._thinkingPending) return;
    const backend = ev.target.closest(".model-backend:not([hidden])");
    if (backend) { void openBackend(session, backend.dataset.backend); return; }
    if (ev.target.closest(".model-thinking-retry")) { void refreshThinkingDropdown(session); return; }
    const effort = ev.target.closest(".model-thinking-option");
    if (effort) {
      const pending = saveThinking(session, effort.dataset.level);
      renderThinkingDropdown(session);
      try { await pending; }
      catch (err) { toast(t("model.thinking.failed"), { type: "error", detail: String(err?.message ?? err) }); }
      finally {
        if (_dropdownOwner === session) {
          renderThinkingDropdown(session);
          if (document.activeElement === document.body) {
            _sharedDropdown.querySelector(`.model-thinking-option[data-level="${effort.dataset.level}"]`)?.focus();
          }
        }
      }
      return;
    }
    const opt = ev.target.closest(".model-option");
    if (!opt) return;
    const modelId = opt.dataset.model, provider = opt.dataset.provider;
    if (!modelId) return;
    session._modelSelectionPending = true;
    dd.querySelectorAll(".model-option[data-model]").forEach(el => { el.disabled = true; });
    renderThinkingDropdown(session, "loading");
    try { await selectModel(session, modelId, provider); }
    finally {
      session._modelSelectionPending = false;
      if (_dropdownOwner === session) {
        updateModelDropdownSelection(dd, session);
        await refreshThinkingDropdown(session);
      }
    }
  });
  dd.addEventListener("keydown", ev => {
    ev.stopPropagation();
    if (ev.key === "Escape") { ev.preventDefault(); const anchor = _dropdownAnchor; hideModelDropdown(); anchor?.focus(); }
  });
  document.body.appendChild(dd);
  _sharedDropdown = dd;
  return dd;
};

// Hide the dropdown when the active session changes or its tab closes —
// the chip it is anchored to is gone, so the menu would float orphaned.
effect(() => {
  const sid = activeSessionId.value;
  const owner = _dropdownOwner ?? _pendingModelMenu?.session;
  if (owner && owner.id !== sid) hideModelDropdown();
});

// Full DOM build — runs once per _allModelsCache version, not per open.
const buildModelDropdown = (dropdown, catalog) => {
  const providers = catalog.providers || [];
  dropdown.innerHTML =
    `<div class="model-dropdown-search">` +
      `<div class="model-search-wrap">` +
        `<svg class="model-search-icon" width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><circle cx="6" cy="6" r="4.5"/><line x1="9.5" y1="9.5" x2="13" y2="13"/></svg>` +
        `<input type="text" class="model-search-input" placeholder="${t("search.models") || "Search models…"}" autocomplete="off">` +
      `</div>` +
    `</div>` +
    `<div class="model-dropdown-list">` +
      `<div class="model-backends"></div>` +
      providers.map((p) => {
        const models = p.models || [];
        if (!models.length) return "";
        return `<div class="model-group" data-provider="${escapeAttr(p.name)}">` +
          `<div class="model-group-head">${escapeAttr(p.name)}</div>` +
          models.map((m) =>
            `<button type="button" class="model-option" data-model="${escapeAttr(m.id)}" data-provider="${escapeAttr(p.name)}">${escapeAttr(m.id)}</button>`
          ).join("") +
        `</div>`;
      }).join("") +
    `</div><div class="model-thinking"></div>`;

  const searchInput = dropdown.querySelector(".model-search-input");
  searchInput.addEventListener("input", () => {
    const q = searchInput.value.toLowerCase().trim();
    dropdown.querySelectorAll(".model-group").forEach((group) => {
      let visible = false;
      group.querySelectorAll(".model-option").forEach((opt) => {
        const match = !q || opt.dataset.model.toLowerCase().includes(q);
        opt.hidden = !match;
        if (match) visible = true;
      });
      group.hidden = !visible;
    });
    updateBackendVisibility(dropdown, _dropdownOwner);
  });
  _dropdownBuiltFor = catalog;
};

// Selection state (current-provider badge + selected option) updates in
// place on every open — no rebuild.
const updateModelDropdownSelection = (dropdown, session) => {
  const currentModel = session.agentInfo?.model;
  const currentProvider = session.agentInfo?.provider;
  dropdown.querySelectorAll(".model-group").forEach((group) => {
    const isCurrent = group.dataset.provider === currentProvider;
    const head = group.querySelector(".model-group-head");
    const badge = head?.querySelector(".model-group-badge");
    if (isCurrent && head && !badge) {
      const span = document.createElement("span");
      span.className = "model-group-badge";
      span.textContent = "current";
      head.append(" ", span);
    } else if (!isCurrent && badge) {
      badge.remove();
    }
    group.querySelectorAll(".model-option").forEach((opt) => {
      opt.disabled = !!session._modelSelectionPending;
      const selected = isCurrent && opt.dataset.model === currentModel;
      opt.classList.toggle("selected", selected);
      opt.setAttribute("aria-pressed", String(selected));
    });
  });
};

const renderThinkingDropdown = (session, state = "ready") => {
  if (_dropdownOwner !== session || !_sharedDropdown) return;
  const root = _sharedDropdown.querySelector(".model-thinking");
  if (!root) return;
  const focusedLevel = root.contains(document.activeElement) ? document.activeElement?.dataset.level : undefined;
  const choices = thinkingChoices(session.agentInfo);
  root.innerHTML = `<div class="model-thinking-head"><span>${escapeAttr(t("model.thinking.title"))}</span><span class="model-thinking-value">${escapeAttr(state === "loading" ? t("model.thinking.loading") : state === "error" ? "" : thinkingLabel(session.agentInfo.thinkingLevel || "default"))}</span></div>`;
  if (state === "loading") { root.setAttribute("aria-busy", "true"); return; }
  root.removeAttribute("aria-busy");
  if (state === "error") {
    root.innerHTML += `<button type="button" class="model-thinking-retry">${escapeAttr(t("model.thinking.retry"))}</button>`;
    return;
  }
  if (!choices.length) { root.innerHTML += `<p class="model-thinking-note">${escapeAttr(t("model.thinking.unavailable"))}</p>`; return; }
  const disabled = session._thinkingPending || session._modelSelectionPending;
  root.innerHTML += `<div class="model-thinking-options" role="group" aria-label="${escapeAttr(t("model.thinking.title"))}">${choices.map(level => `<button type="button" class="model-thinking-option" data-level="${escapeAttr(level)}" aria-pressed="${level === session.agentInfo.thinkingLevel}" ${disabled ? "disabled" : ""}>${escapeAttr(thinkingLabel(level))}</button>`).join("")}</div>`;
  if (focusedLevel && !disabled && choices.includes(focusedLevel)) {
    root.querySelector(`.model-thinking-option[data-level="${focusedLevel}"]`)?.focus();
  }
};
const refreshThinkingDropdown = async session => {
  const seq = ++_thinkingLoadSeq;
  renderThinkingDropdown(session, "loading");
  try {
    await loadThinking(session);
    if (seq === _thinkingLoadSeq && _dropdownOwner === session) renderThinkingDropdown(session);
  } catch {
    if (seq === _thinkingLoadSeq && _dropdownOwner === session) renderThinkingDropdown(session, "error");
  }
};
document.addEventListener("ash:thinking-changed", ev => {
  const session = ev.detail?.session;
  if (!session) return;
  refreshModelChip(session);
  if (activeSession.peek() === session) renderInstanceLabel();
  if (_dropdownOwner === session) {
    updateModelDropdownSelection(_sharedDropdown, session);
    renderThinkingDropdown(session);
  }
});

const toggleModelDropdown = async (session) => {
  const dropdown = getSharedDropdown();

  // Close if already open for this chip
  if (_pendingModelMenu?.session === session || (!dropdown.hidden && _dropdownOwner === session)) {
    hideModelDropdown();
    return;
  }
  // Open for another session (or a stale anchor) — close it first
  hideModelDropdown();

  // Fetch all models if not cached, or if cache seems stale (OpenRouter
  // only has 1 model — its async catalog fetch likely completed since
  // the last time we cached).
  const needsRefresh = !_allModelsCache || (
    _allModelsCache.providers?.some((p) => p.name === "openrouter" && (p.models?.length || 0) <= 1)
  );
  const anchor = session.modelEl;
  const controller = new AbortController();
  let backends;
  {
    _pendingModelMenu = {session, controller};
    const pendingBackends = session.kind === "agent" ? loadSwitchBackends(controller.signal) : new Map();
    // Chromium may change activeElement without firing focusin in an unfocused window.
    const openingFocus = document.activeElement;
    const current = () => !controller.signal.aborted && document.activeElement === openingFocus &&
      activeSession.peek() === session && anchor === session.modelEl && anchor?.isConnected;
    const dismissOutside = ev => {
      if (ev.target !== anchor) hideModelDropdown();
    };
    document.addEventListener("click", dismissOutside, {signal:controller.signal});
    document.addEventListener("focusin", dismissOutside, {signal:controller.signal, capture:true});
    document.addEventListener("keydown", ev => {
      if (ev.key === "Escape") hideModelDropdown();
    }, {signal:controller.signal});
    try {
      if (needsRefresh) {
        try {
          // Keep the open intent if another session invalidates the catalog, but
          // never publish a stale response or retry indefinitely.
          for (let attempt = 0; attempt < 2; attempt++) {
            const generation = _modelCacheGeneration;
            let data;
            try {
              const r = await fetch("/api/models", {signal:controller.signal});
              if (!r.ok) throw new Error(`HTTP ${r.status}`);
              data = await r.json();
            } catch (error) {
              if (generation === _modelCacheGeneration) throw error;
            }
            if (!current()) return;
            if (generation === _modelCacheGeneration) {
              if (!setModelCache(data, generation)) throw new Error("Invalid model catalog");
              break;
            }
            if (_allModelsCache) break;
          }
          if (!_allModelsCache) throw new Error("Model catalog changed while loading");
        } catch {
          if (!current()) return;
          toast(t("model.list.failed"), { type: "error" });
        }
      }
      backends = await pendingBackends;
      if (!current()) return;
    } finally {
      if (_pendingModelMenu?.controller === controller) _pendingModelMenu = null;
      controller.abort();
    }
  }

  // The fetch above yields — the user may have switched sessions (or closed
  // this tab) while it was in flight.  Bail out instead of opening the
  // dropdown anchored to a detached/off-viewport chip and stealing focus.
  if (activeSession.peek() !== session || !session.modelEl?.isConnected || session.backendUnavailable) return;

  const catalog = _allModelsCache ?? emptyModelCatalog;
  if (!catalog.providers.some(provider => provider.models.length) && !(backends.size && canSwitchBackend(session))) return;

  if (_dropdownBuiltFor !== catalog) buildModelDropdown(dropdown, catalog);
  _switchBackends = backends;
  const backendOptions = dropdown.querySelector(".model-backends");
  backendOptions.replaceChildren(...Array.from(backends.values(), backend => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "model-option model-backend";
    // Retain the legacy styling/test hook without using it for availability.
    if (backend.kind === "antigravity") button.classList.add("model-antigravity");
    button.dataset.backend = backend.kind;
    button.hidden = true;
    const label = document.createElement("span");
    label.textContent = backend.label;
    const hint = document.createElement("small");
    hint.textContent = backend.kind === "antigravity" ? t("antigravity.model.hint") : backend.providerLabel;
    button.append(label, hint);
    return button;
  }));
  updateModelDropdownSelection(dropdown, session);

  // Reset any leftover search filter from the previous open
  const searchInput = dropdown.querySelector(".model-search-input");
  if (searchInput) {
    searchInput.value = "";
    dropdown.querySelectorAll(".model-option[data-model]").forEach((opt) => { opt.hidden = false; });
    dropdown.querySelectorAll(".model-group").forEach((group) => { group.hidden = false; });
  }
  // Position dropdown above the model chip — the chip may have been
  // replaced by resync() while the dropdown was closed.
  if (!session.modelEl?.isConnected) return;
  const chipRect = session.modelEl.getBoundingClientRect();
  const width = Math.min(360, window.innerWidth - 24);
  dropdown.style.width = `${width}px`;
  dropdown.style.left = `${Math.max(12, Math.min(chipRect.left, window.innerWidth - width - 12))}px`;
  dropdown.style.maxHeight = `${Math.max(0, Math.min(460, chipRect.top - 18))}px`;
  dropdown.style.top = `${chipRect.top}px`;
  dropdown.style.transform = "translateY(-100%) translateY(-6px)";

  dropdown.hidden = false;
  _dropdownOwner = session;
  _dropdownAnchor = session.modelEl;
  _dropdownAnchor.ariaExpanded = "true";
  if (backends.size) _stopBackendVisibility = effect(() => updateBackendVisibility(dropdown, session));
  searchInput?.focus({preventScroll:true});
  void refreshThinkingDropdown(session);

  // resync() (rewind, session-view refresh) rebuilds the shell and swaps
  // the chip node without changing activeSessionId, so the effect above
  // never fires and the dropdown would stay open over a detached anchor.
  // Watch for the anchor leaving the DOM and hide when it does — the
  // observer only lives while the dropdown is open, and each callback is
  // a single isConnected check.
  _dropdownObserver = new MutationObserver(() => {
    if (_dropdownAnchor && !_dropdownAnchor.isConnected) hideModelDropdown();
  });
  _dropdownObserver.observe(document.body, { childList: true, subtree: true });

  const close = (e) => {
    if (!dropdown.contains(e.target) && e.target !== session.modelEl) {
      hideModelDropdown();
    }
  };
  dropdown._closeHandler = close;
  document.addEventListener("click", close);
};

const selectModel = (session, modelId, provider) => {
  const seq = session._modelRequestSeq = (session._modelRequestSeq ?? 0) + 1;
  return fetch(`/${session.id}/model`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model: modelId, provider: provider || undefined }),
  }).then(res => {
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    if (seq !== session._modelRequestSeq) return;
    // The backend's agent:info owns confirmed capabilities. Avoid clearing
    // them if it already announced this model before the HTTP response.
    if (session.agentInfo.model !== modelId || (provider && session.agentInfo.provider !== provider)) {
      const previousProvider = session.agentInfo.provider;
      session.agentInfo.model = modelId;
      if (provider) session.agentInfo.provider = provider;
      session.agentInfo.modalities = undefined;
      session.agentInfo.thinkingLevels = undefined;
      session.agentInfo.thinkingSupported = false;
      if (provider && !BALANCE_PROVIDERS.has(provider) && session.modelEl) session.modelEl._balanceLabel = "";
      refreshModelChip(session);
      if (activeSession.peek() === session) {
        const btn = document.getElementById("vision-indicator");
        if (btn) btn.hidden = true;
        if (previousProvider !== session.agentInfo.provider) document.dispatchEvent(new Event("ash:provider-changed"));
      }
    }
  }).catch(err => {
    if (seq !== session._modelRequestSeq) return;
    toast(t("model.switch.failed"), { type: "error", detail: String(err?.message ?? err) });
  });
};

const escapeAttr = (s) => s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

const refreshCwdChip = (session) => {
  if (!session?.cwdEl) return;
  const wrap = session.cwdEl.closest(".terminal-wrap");
  if (wrap?.dataset.uiUsageCwdShow !== "true") { session._cwdText = ""; refreshLocationChip(session); return; }
  const cwd = session.state?.cwd ?? "";
  if (!cwd) { session._cwdText = ""; refreshLocationChip(session); return; }
  if (session._cwdPath === cwd) return;
  const base = directoryLabels([cwd]).get(cwd) ?? cwd;
  session._cwdText = base;
  session._cwdPath = cwd;
  refreshLocationChip(session);
};

// Per-session git-branch cache.  seedSessionInfo and onReplayDone both fire
// on the same open, and agent:processing-done re-fetches every turn — each
// fetch spawns a git subprocess on the hub, so reuse one result per TTL
// window and dedupe concurrent fetches for the same session.
const GIT_BRANCH_TTL_MS = 30_000;
const GIT_BRANCH_CACHE_MAX = 50;
const _gitBranchCache = new Map(); // sessionId -> { text, ts, inflight }

const refreshGitBranch = async (session, { force = false } = {}) => {
  if (!session?.branchEl || !session.id) return;
  const wrap = session.branchEl.closest(".terminal-wrap");
  if (wrap?.dataset.uiUsageGitBranch === "false") { session._branchText = ""; refreshLocationChip(session); return; }
  const cached = _gitBranchCache.get(session.id);
  if (cached?.inflight) {
    // A fetch for this session is already in flight (seed + replay-done
    // racing on the same open) — reuse it instead of a second request.
    await cached.inflight;
    session._branchText = cached.text;
    refreshLocationChip(session);
    return;
  }
  if (!force && cached && Date.now() - cached.ts < GIT_BRANCH_TTL_MS) {
    session._branchText = cached.text;
    refreshLocationChip(session);
    return;
  }
  const inflight = (async () => {
    try {
      const r = await fetch(`/${session.id}/git-branch`);
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const { branch } = await r.json();
      return branch || "";
    } catch { return ""; }
  })();
  const entry = { text: "", ts: Date.now(), inflight };
  if (_gitBranchCache.size >= GIT_BRANCH_CACHE_MAX) {
    _gitBranchCache.delete(_gitBranchCache.keys().next().value);
  }
  _gitBranchCache.set(session.id, entry);
  const text = await inflight;
  entry.text = text;
  entry.ts = Date.now();
  entry.inflight = null;
  session._branchText = text;
  refreshLocationChip(session);
};

const refreshLocationChip = (session) => {
  if (!session?.cwdEl) return;
  const text = [session._cwdText, session._branchText].filter(Boolean).join(" · ");
  if (text) {
    session.cwdEl.textContent = text;
    session.cwdEl.title = session._cwdPath ?? "";
    session.cwdEl.hidden = false;
  } else {
    session.cwdEl.hidden = true;
  }
};


// Global usage strip toggle on the input row.
document.getElementById("usage-strip-toggle")?.addEventListener("click", () => {
  const s = activeSession.peek();
  if (!s?.usageStripEl) return;
  s.usageStripEl.classList.toggle("collapsed");
  const btn = document.getElementById("usage-strip-toggle");
  if (btn) btn.classList.toggle("collapsed", s.usageStripEl.classList.contains("collapsed"));
});

document.addEventListener("langchange", () => {
  document.querySelectorAll(".permission-card").forEach(card => card._relabelPermission?.());
  for (const session of sessions.values()) refreshModelChip(session);
});
