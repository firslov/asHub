import { effect, signal } from '../vendor/signals-core.js';
import { conversationEntries } from './extensions/entry-state.js';
import { hydrateImages } from './stream/reply.js';
import { resetActivity, disposeActivity, activityEvent, beginActivityFrame, mergeActivityAtReplayBoundary } from "./stream/activity.js";
import { handlers, onReplayDone, hidePageLoader, seedSessionInfo, REPLAY_FLUSH_DELAY } from "./sse.js";
import { registerSession, unregisterSession, subscribeSession, unsubscribeSession, resyncSession, sessionProjectWorker } from "./session-manager.js";
import { compactReasoning } from "./stream/compact.js";
import { forceScrollBottom } from "./stream/scroll.js";
import { hideUsage } from "./stream/renderers.js";
import { discardPendingThinking, resumeLiveThinking } from "./stream/thinking.js";
import { createLiveOutputState } from "./stream/live-output.js";
import { ConversationHistory, captureTranscriptAnchor, restoreTranscriptAnchor } from "./conversation-history.js";

import { STATE_DEFAULTS } from "./state.js";
import { t, lang, scanI18n } from "./i18n.js";

const parseId = () =>
  (location.pathname.match(/^\/([0-9a-f]{4,32})\/?$/) ?? [])[1] ?? "";

const SCROLL_SLOP = 40;

class SessionView extends HTMLElement {
  workerMode = signal(undefined);
  backendAvailability = signal(undefined);

  get backendUnavailable() { return this.backendAvailability.value; }

  get projectWorker() { return (this.workerMode.value ?? sessionProjectWorker(this.id)) === true; }
  get projectWorkerPending() { return (this.workerMode.value ?? sessionProjectWorker(this.id)) === undefined; }

  connectedCallback() {
    this.id = this.getAttribute("session-id") || parseId();
    this.agentInfo = { name: "", model: "", provider: "", thinkingLevel: "", thinkingSupported: false };
    this.files = { expandedDirs: new Map() };
    this.context = {
      selected: new Set(),
      currentMsgs: [],
      currentGroups: [],
      activeRoles: new Set(["all"]),
    };
    this.initStreamShell();

    // Restored background tab (preloadSession defer flag): convert to the
    // pending flag BEFORE registerSession — registration may synchronously
    // make this view active (fresh page load auto-activate), which fires
    // the activation effect and activateDeferred() below.
    if (this.id && this._deferSubscribe) this._pendingSubscribe = true;

    registerSession(this);
    // Show usage strip immediately to avoid layout flash when async
    // data (model, balance, branch) arrives later via SSE events.
    if (this.usageStripEl) this.usageStripEl.hidden = false;
    if (this.id) {
      // Deferred restored tabs skip subscribe + fresh replay until first
      // activation (activateDeferred), so N restored tabs don't all replay
      // their full history at startup.
      if (!this._pendingSubscribe) {
        this.enterReplayMode();
        subscribeSession(this.id);
      }
      this.seedStaticInfo();
    } else {
      hidePageLoader();
    }
  }

  // First activation of a deferred restored tab: run the subscribe + fresh
  // replay that connectedCallback skipped.  Idempotent — later activations
  // no-op.  enterReplayMode shows the stream-loading skeleton until replay
  // frames arrive, so the first switch never shows a blank view.
  activateDeferred() {
    if (!this._pendingSubscribe) return;
    this._pendingSubscribe = false;
    if (!this.id) return;
    this.enterReplayMode();
    subscribeSession(this.id);
  }

  async seedStaticInfo() {
    try {
      const r = await fetch("/sessions");
      if (!r.ok) return;
      const list = await r.json();
      const info = Array.isArray(list) ? list.find((s) => s.instanceId === this.id) : null;
      if (info) {
        this.workerMode.value = info.projectWorker === true;
        seedSessionInfo(this, info);
      }
    } catch {}
  }

  initStreamShell() {
    resetActivity(this);
    discardPendingThinking(this);
    this.controller = new AbortController();

    const tpl = document.getElementById("session-view-tpl");
    this.appendChild(tpl.content.cloneNode(true));
    // Template content isn't scanned by initial scanI18n — rescan now
    scanI18n(this);
    this.streamEl = this.querySelector(".session-stream");
    this.emptyStateEl = this.querySelector(".stream-empty");
    const prompt = this.querySelector('.stream-empty-prompt');
    const hintsEl = this.querySelector('.stream-empty-hints');
    const hintsReady = signal(false);
    if (hintsEl) setTimeout(() => { hintsReady.value = true; }, 800);
    this.entryCopyDispose?.();
    this.entryCopyDispose=effect(()=>{
      const worker = this.projectWorker;
      const pending = this.projectWorkerPending;
      const entry = worker ? null : conversationEntries.value.find(e=>e.sessionId===this.id);
      lang.value;
      const antigravity = this.kind === "antigravity";
      if (prompt) {
        prompt.hidden = worker || pending;
        prompt.style.display = prompt.hidden ? 'none' : '';
      }
      if (hintsEl) hintsEl.hidden = worker || pending || !hintsReady.value;
      for(const [selector,key,value] of [
        ['.welcome-title',worker ? 'project.worker.title' : antigravity ? 'new.antigravity' : 'welcome.title',entry?.label],
        ['.welcome-description',worker ? 'project.worker.description' : pending ? 'project.worker.loading' : antigravity ? 'antigravity.session.hint' : 'welcome.description',entry?.description],
      ]){
        const el=this.emptyStateEl?.querySelector(selector);if(!el)continue;
        if(value){el.removeAttribute('data-i18n');el.textContent=value;}
        else{el.setAttribute('data-i18n',key);el.textContent=t(key);}
      }
      this.emptyStateEl?.classList.toggle('plugin-conversation-empty',!!entry);
    });
    this.loadingEl = this.querySelector(".stream-loading");
    this.pillEl = this.querySelector(".scroll-pill");
    this.usageStripEl = this.querySelector(".usage-strip");
    this.usageEl = this.querySelector(".terminal-usage");
    this.branchEl = this.querySelector(".usage-location");
    this.modelEl = this.querySelector(".usage-model-balance");
    this.balanceEl = this.querySelector(".usage-model-balance");
    this.modelPickerEl = this.querySelector(".model-picker");
    this.cwdEl = this.querySelector(".usage-location");

    this.state = { ...STATE_DEFAULTS,
      cwd: this.state?.cwd ?? STATE_DEFAULTS.cwd,
      contextWindow: this.state?.contextWindow ?? STATE_DEFAULTS.contextWindow,
      isSubmitting: this.state?.isSubmitting ?? false,
      readOnlyContext: this.state?.readOnlyContext ?? false,
    };
    this.reply = { current: null, text: "", pendingChunkRender: false, liveSegment: false };
    this.thinking = { el: null, block: null };
    this.toolGroup = { current: null };
    this.liveOutput = createLiveOutputState();
    this.shellBlock = { current: null };
    this._subagent = null;
    this._subagentBlock = null;
    // These indexes refer to DOM nodes from the previous stream shell.
    this._saBlocksByCallId?.clear();
    this._saBlocksBySaId?.clear();
    this._swarms?.clear();
    this._pendingSwarmCalls?.clear();
    this.scroll = { stickToBottom: true, lastSeen: 0 };
    this.replayFlushTimer = null;

    const ac = this.controller.signal;
    this.streamEl.addEventListener("scroll", () => this.captureScrollPosition(), { signal: ac });
    this.pillEl?.addEventListener("click", () => forceScrollBottom(this), { signal: ac });
    prompt?.addEventListener("click", () => {
      if (!this.projectWorker && !this.projectWorkerPending) document.getElementById("query")?.focus();
    }, { signal: ac });

    // Hint chips: click to fill input and submit
    if (hintsEl) {
      hintsEl.querySelectorAll(".hint-chip").forEach((chip) => {
        chip.addEventListener("click", () => {
          if (this.projectWorker || this.projectWorkerPending) return;
          // Localized query: prefer data-query-{lang}, fall back to data-query.
          const query = (lang.value === "zh" ? chip.dataset.queryZh : chip.dataset.queryEn) || chip.dataset.query;
          if (!query) return;
          const q = document.getElementById("query");
          if (q) {
            q.value = query;
            q.focus();
            q.dispatchEvent(new Event("input", { bubbles: true }));
            // Trigger submit via Enter key event
            q.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13, bubbles: true }));
          }
        }, { signal: ac });
      });
    }
  }

  captureScrollPosition({ beforeHide = false } = {}) {
    const el = this.streamEl;
    if (this.hidden || !el?.clientHeight) return;
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    // Preserve an actual bottom anchor across hidden layout changes, even without new output.
    if (beforeHide) {
      this.scroll.pendingBottom = distance <= 1;
      this._historyHiddenAnchor = this.conversationHistory && captureTranscriptAnchor(this);
    }
    const stick = distance <= SCROLL_SLOP;
    this.scroll.stickToBottom = stick;
    if (this.pillEl && stick) this.pillEl.hidden = true;
  }

  resync({ force = false } = {}) {
    if (!this.id) return;
    if (this.replayFlushTimer) { clearTimeout(this.replayFlushTimer); this.replayFlushTimer = null; }
    this.controller?.abort();
    this.clearConversationHistory();
    globalThis.AsHubConversationPresentation.resetCompactions(this);
    this._todoBlock = null; // let any pending sticky watcher exit
    this.innerHTML = "";
    this.initStreamShell();
    this.enterReplayMode();
    resyncSession(this.id);
  }

  clearConversationHistory() {
    this.conversationHistory?.dispose();
    this.conversationHistory = null;
    this._historyReplayAnchor = this._historyHiddenAnchor = null;
    this._historyChangedWhileHidden = false;
    this._awaitingHistoryMetadata = false;
    this._historyReplay = false;
  }

  beginReconnectReplay() {
    if (!this._awaitingHistoryMetadata && this.conversationHistory) {
      this._historyReplayAnchor = this._historyHiddenAnchor ?? captureTranscriptAnchor(this);
    }
    this.conversationHistory?.pause();
    this._awaitingHistoryMetadata = true;
    this.resetForBranchSwitch({ preserveHistory: true });
    this.enterReplayMode();
  }

  receiveConversationHistory(payload) {
    if (!payload || !this.streamEl) return;
    const previous = this.conversationHistory;
    const boundary = typeof payload.boundary === 'string' ? payload.boundary : null;
    const sameBoundary = this._awaitingHistoryMetadata && previous && boundary && previous.boundary === boundary;
    if (!this.state.replaying) {
      if (!this._awaitingHistoryMetadata) this.resetForBranchSwitch();
      this.enterReplayMode();
    }
    if (!sameBoundary) this.clearConversationHistory();
    this._awaitingHistoryMetadata = false;
    if (!sameBoundary) {
      this.conversationHistory = new ConversationHistory(this, payload);
      if (Array.isArray(payload.context)) this.conversationHistory.addMessages(payload.context);
    } else previous.resume(payload);
    if (payload.context?.length) this.hasHistory = true;
    this._historyReplay = true;
    const root = this.conversationHistory.root;
    this.streamEl.insertBefore(root, this.loadingEl);
  }

  restoreHistoryOnReveal() {
    if (this.state.replaying || this._awaitingHistoryMetadata || this.hidden) return;
    const anchor = this._historyReplayAnchor ?? (this._historyChangedWhileHidden && this._historyHiddenAnchor);
    if (anchor && restoreTranscriptAnchor(this, anchor)) this.scroll.pendingBottom = false;
    this._historyReplayAnchor = this._historyHiddenAnchor = null;
    this._historyChangedWhileHidden = false;
  }

  resetForBranchSwitch({ preserveHistory = false } = {}) {
    if (!preserveHistory) this.clearConversationHistory();
    resetActivity(this);
    globalThis.AsHubConversationPresentation.resetCompactions(this);
    discardPendingThinking(this);
    const wasReplaying = this.state.replaying;
    if (this.streamEl) {
      // Permission-card countdown/confirm timers would keep firing on
      // detached nodes after the stream is cleared — disarm them first.
      for (const card of this.streamEl.querySelectorAll(".permission-card")) {
        clearInterval(card._timer);
        card._disarm?.();
      }
      this.streamEl.innerHTML = "";
      // Replay resets must keep the welcome and loading nodes connected.
      // Their listeners belong to this view and remain valid after reattachment.
      if (this.emptyStateEl) this.streamEl.appendChild(this.emptyStateEl);
      if (this.loadingEl) this.streamEl.appendChild(this.loadingEl);
      // Reset the compaction cursor — a stale value larger than the new
      // child count would make compactReasoning early-return forever.
      this.streamEl._compactedUntil = 0;
    }
    this._replayFrag = null;
    this.state = { ...STATE_DEFAULTS,
      cwd: this.state?.cwd ?? STATE_DEFAULTS.cwd,
      contextWindow: this.state?.contextWindow ?? STATE_DEFAULTS.contextWindow,
      isSubmitting: this.state?.isSubmitting ?? false,
      readOnlyContext: this.state?.readOnlyContext ?? false,
    };
    this.state.replaying = wasReplaying; // preserve replay mode across branch resets
    this.reply = { current: null, text: "", pendingChunkRender: false, liveSegment: false };
    this.thinking = { el: null, block: null };
    this.toolGroup = { current: null };
    this.liveOutput = createLiveOutputState();
    this.shellBlock = { current: null };
    this._subagent = null;
    this._subagentBlock = null;
    // Full replay reuses subagent IDs, but must build fresh DOM blocks.
    this._saBlocksByCallId?.clear();
    this._saBlocksBySaId?.clear();
    this._swarms?.clear();
    this._pendingSwarmCalls?.clear();
    // Drop the todo card reference so its sticky watcher (rAF loop waiting
    // for attachment) exits instead of spinning forever on detached DOM.
    this._todoBlock = null;
    // Drop stale usage/scroll state from the old branch.
    hideUsage(this);
    this.scroll = { stickToBottom: true, lastSeen: 0 };
    if (this.pillEl) this.pillEl.hidden = true;
  }

  disconnectedCallback() {
    this.clearConversationHistory();
    this.entryCopyDispose?.();
    disposeActivity(this);
    discardPendingThinking(this);
    if (this.replayFlushTimer) clearTimeout(this.replayFlushTimer);
    this.controller?.abort();
    // Permission-card countdown/confirm timers would keep firing on detached
    // nodes for up to 30s after the view is torn down — disarm them first
    // (same treatment as resetForBranchSwitch).
    for (const card of this.querySelectorAll(".permission-card")) {
      clearInterval(card._timer);
      card._disarm?.();
    }
    this._todoBlock = null; // let any pending sticky watcher exit
    if (this.id) unsubscribeSession(this.id);
    unregisterSession(this);
  }

  receiveFrame(frame) {
    // Hide loading skeleton on first content frame to prevent layout shift.
    if (this.state.replaying && this.loadingEl && !this.loadingEl.hidden) {
      this.loadingEl.hidden = true;
    }
    if (this.state.replaying) {
      this._replayFrameCount++;
    }
    beginActivityFrame(this, frame?.meta);
    globalThis.AsHubConversationPresentation.observeCompaction(this, frame?.meta?.name, frame?.payload);
    const fn = handlers[frame?.meta?.name];
    if (fn) {
      try { fn.call(this, frame.payload, frame.meta); }
      catch (e) { console.error(frame.meta.name, e); }
    }
    activityEvent(this, frame?.meta?.name);
    // Keepalive frame resets safety timer manually; skip the 12ms debounce
    // since _ensureBridge may take 200ms+ before real frames arrive.
    if (frame?.meta?.name !== "hub:replay-starting") {
      this.scheduleReplayFlush();
    }
  }

  enterReplayMode() {
    this._replayWireDone = false;
    this.state.replaying = true;
    // Invalidate any in-flight chunked insert from a previous replay so its
    // remaining batches don't append stale nodes into the fresh stream.
    this._replayInsertToken = (this._replayInsertToken ?? 0) + 1;
    this._replayEnterTs = performance.now();
    this._replayFrameCount = 0;
    if (this.replayFlushTimer) clearTimeout(this.replayFlushTimer);
    // Hide empty state immediately to prevent flash on SPA session switch.
    // If replay yields no content, exitReplayMode will restore it.
    if (this.emptyStateEl) this.emptyStateEl.hidden = true;
    // Show loading skeleton while replay frames stream in.
    if (this.loadingEl) this.loadingEl.hidden = false;
    // Batch DOM updates into a fragment during replay to avoid 1000+ reflows.
    this._replayFrag = document.createDocumentFragment();
    // Safety net for empty replays: exit after 500ms if no frames arrive.
    this.replayFlushTimer = setTimeout(() => this.exitReplayMode(), 500);
  }

  scheduleReplayFlush() {
    if (!this.state.replaying) return;
    if (this.replayFlushTimer) clearTimeout(this.replayFlushTimer);
    this.replayFlushTimer = setTimeout(() => this.exitReplayMode(), this._historyReplay ? 500 : REPLAY_FLUSH_DELAY);
  }

  exitReplayMode() {
    if (this.replayFlushTimer) { clearTimeout(this.replayFlushTimer); this.replayFlushTimer = null; }
    // Run compaction on the fragment BEFORE appending to live DOM.
    // This avoids an extra layout pass: the fragment is not yet attached,
    // so DOM mutations here are free.
    const frag = this._replayFrag;
    if (frag && frag.childNodes.length > 0 && this.streamEl) {
      compactReasoning(frag);
      // Chunked insert: appending hundreds of nodes in ONE appendChild is a
      // single long task that freezes the main thread when opening a long
      // session.  Move nodes in small batches, yielding between batches.
      // NOTE: replaying stays TRUE until the last batch — during the insert,
      // newly-arriving live events keep appending to `frag` (replay path) and
      // are drained by later batches, so ordering is preserved.  Only
      // _insertReplayFragmentChunked flips replaying off when frag is empty.
      this._insertReplayFragmentChunked(frag);
    } else {
      this._replayFrag = null;
      this.state.replaying = false;
      this._finishReplayInsert();
    }
  }

  // Insert replay nodes a batch at a time, yielding to the event loop so the
  // UI stays responsive while a long history materializes.  Each batch is one
  // appendChild (one reflow), so this is cheaper per-node than appending
  // individually, but never blocks for more than a few nodes at once.
  // Nodes are pulled from the fragment dynamically (not a fixed snapshot) so
  // any live frames that arrive mid-insert — replaying is still true — are
  // also drained in order.
  _insertReplayFragmentChunked(frag) {
    const streamEl = this.streamEl;
    const token = ++this._replayInsertToken;
    const BATCH = 20;

    const insertBatch = () => {
      // A newer replay (or session close) superseded this insert — abandon it.
      if (token !== this._replayInsertToken || !streamEl?.isConnected) return;
      const batch = document.createDocumentFragment();
      let queueTail = false;
      while (frag.firstChild && (queueTail || batch.childNodes.length < BATCH)) {
        const node = frag.firstChild;
        // Pending submissions live at the end of the stream. Mount that tail
        // together: live queue events look in the replay fragment until the
        // drain ends, and must never see half of the queue or a split pair.
        queueTail ||= node.matches?.('.agent-box.pending, .turn-sep:has(+ .agent-box.pending)') ?? false;
        batch.appendChild(node);
      }
      if (batch.childNodes.length > 0) {
        const imageRoots = Array.from(batch.children);
        streamEl.appendChild(batch);
        for (const root of imageRoots) hydrateImages(this, [], root);
        if (imageRoots.length) mergeActivityAtReplayBoundary(imageRoots[0]);
      }
      if (frag.firstChild) {
        const schedule = typeof requestIdleCallback === "function"
          ? (fn) => requestIdleCallback(fn, { timeout: 100 })
          : (fn) => requestAnimationFrame(fn);
        schedule(insertBatch);
      } else {
        this._replayFrag = null;
        this.state.replaying = false;
        this._finishReplayInsert();
      }
    };
    insertBatch();
  }

  _finishReplayInsert() {
    // Hide loading skeleton now that content is rendered.
    if (this.loadingEl) this.loadingEl.hidden = true;
    hidePageLoader();
    resumeLiveThinking(this);
    this._historyReplay = false;
    const preserveScroll = !!this._historyReplayAnchor && this._historyReplayAnchor.distance > 1;
    if (!preserveScroll && !this._awaitingHistoryMetadata) this._historyReplayAnchor = null;
    onReplayDone(this, { preserveScroll });
    this.restoreHistoryOnReveal();
    // If replay produced no content, restore the empty state.
    if (this.emptyStateEl?.hidden && !this.streamEl?.querySelector('.conversation-history:not([hidden]), .turn-sep, .agent-box, .tool-row, .thinking-block, .shell-block, .todo-block, .subagent-block, .permission-card, .err-card, .agent-reply, .compaction-marker')) {
      this.emptyStateEl.hidden = false;
    }
  }
}

customElements.define("session-view", SessionView);
