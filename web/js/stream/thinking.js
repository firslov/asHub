import { refreshActivity, setRequestActivity } from "./activity.js";
import { hideEmptyState, maybeScroll } from "./scroll.js";
import { append, insertStreamNode } from "./tool-group.js";
import { t } from "../i18n.js";
import { escape } from "../utils.js";

import "../conversation-presentation.js";
const { thinkingPreview, renderThinkingContent } = globalThis.AsHubConversationPresentation;
const thinkingSources = new WeakMap();
const deferredSettlements = new WeakMap();
const LIVE_FORMAT_INTERVAL = 80;
const LIVE_FORMAT_LIMIT = 24 * 1024;
let thinkingId = 0;

const isThinkingVisible = (block) => !block.classList.contains("collapsed")
  && !block.closest("[hidden], [inert]") && (block.checkVisibility?.() ?? true);

function stopLiveThinking(block) {
  const view = thinkingSources.get(block);
  if (!view) return;
  if (view.timer !== null) clearTimeout(view.timer);
  view.timer = null;
  view.observer?.disconnect();
  view.observer = null;
  if (view.afterSelection) document.removeEventListener("selectionchange", view.afterSelection);
  view.afterSelection = null;
}

function deferForSelection(view, retry) {
  const selection = document.getSelection?.();
  if (!selection?.rangeCount || selection.isCollapsed || !selection.getRangeAt(0).intersectsNode(view.inner)) return false;
  view.afterSelection = () => {
    view.afterSelection = null;
    retry();
  };
  document.addEventListener("selectionchange", view.afterSelection, { once: true });
  return true;
}

function finishThinkingPaint(session, block, view, deferred = false) {
  if (view.painted === view.source && view.inner.classList.contains("thinking-formatted")) return;
  const retry = () => {
    deferredSettlements.get(session)?.delete(block);
    if (block.isConnected) finishThinkingPaint(session, block, view, true);
  };
  if (deferForSelection(view, retry)) {
    let pending = deferredSettlements.get(session);
    if (!pending) deferredSettlements.set(session, pending = new Set());
    pending.add(block);
    return;
  }
  paintThinking(view, true);
  if (deferred && isThinkingVisible(block) && (session.scroll.stickToBottom ?? true)) maybeScroll(session);
}

function paintThinking(view, settled = false) {
  const { inner, source } = view;
  if (view.painted === source && (!settled || inner.classList.contains("thinking-formatted"))) return;
  const top = inner.scrollTop;
  const follow = inner.scrollHeight - inner.clientHeight - top < 8;
  // Very long blocks still show the complete live text without repeatedly
  // parsing a large document. They get full Markdown once at settlement.
  if (!settled && source.length > LIVE_FORMAT_LIMIT) {
    inner.classList.remove("thinking-formatted");
    if (view.raw?.appendData) view.raw.appendData(source.slice(view.painted.length));
    else {
      inner.textContent = source;
      view.raw = inner.firstChild;
    }
  } else {
    renderThinkingContent(inner, source);
    view.raw = null;
  }
  view.painted = source;
  inner.scrollTop = follow ? inner.scrollHeight : top;
}

function scheduleThinkingPaint(session, block, view) {
  if (view.painted === view.source || view.timer !== null || view.afterSelection || !isThinkingVisible(block)) return;
  view.timer = setTimeout(() => {
    view.timer = null;
    if (session.thinking.block !== block || !isThinkingVisible(block)) return;
    // Do not destroy a range the reader is selecting or about to copy.
    if (deferForSelection(view, () => scheduleThinkingPaint(session, block, view))) return;
    paintThinking(view);
    if (session.scroll.stickToBottom ?? true) maybeScroll(session);
  }, LIVE_FORMAT_INTERVAL);
}

export function resumeLiveThinking(session) {
  const block = session?.thinking?.block;
  if (!block || session.state?.replaying) return;
  const view = thinkingSources.get(block);
  if (typeof ResizeObserver === "function") {
    if (!view.observer) {
      // A hidden outer disclosure or inactive tab may reveal the block
      // without another chunk. Observe the heading, independent of text size.
      view.observer = new ResizeObserver(() => scheduleThinkingPaint(session, block, view));
      view.observer.observe(block.firstElementChild);
    }
    scheduleThinkingPaint(session, block, view);
  } else if (isThinkingVisible(block)) paintThinking(view);
}

export const hasThinkingDots = (session) => (session?.thinking.el ?? null) != null;
export const hasThinkingBlock = (session) => (session?.thinking.block ?? null) != null;

export const showThinking = (session) => {
  if (!session || session.thinking.el) return;
  const el = document.createElement("div");
  el.className = "thinking";
  el.setAttribute("role", "status");
  el.innerHTML =
    `<span class="thinking-dot"></span>` +
    `<span class="thinking-dot"></span>` +
    `<span class="thinking-dot"></span>` +
    `<span class="thinking-status-label">${t("activity.thinking")}</span>`;
  hideEmptyState(session);
  // Route thinking dots into the active subagent if one is running.
  const subBody = session._subagent?.querySelector(".subagent-body");
  if (subBody) {
    subBody.appendChild(el);
    subBody.hidden = false;
  } else {
    insertStreamNode(session, el);
  }
  session.thinking.el = el;
  maybeScroll(session);
};

export const hideThinking = (session) => {
  const el = session?.thinking.el;
  if (!el) return;
  el.remove();
  session.thinking.el = null;
};

// Use the existing progress line/disclosure; never add a second activity card.
export const updateRequestStatus = (session, payload) => {
  const keys = { sending: "request.sending", waiting: "request.waiting", retrying: "request.retrying", clear: null };
  if (!Object.hasOwn(keys, payload?.phase) || !session?.state?.isProcessing) return;
  const key = keys[payload.phase];
  if (setRequestActivity(session, key)) { hideThinking(session); return; }
  if (key && !session.thinking?.el) showThinking(session);
  const label = session.thinking?.el?.querySelector(".thinking-status-label");
  if (label) {
    label.dataset.labelKey = key || "activity.thinking";
    label.textContent = t(label.dataset.labelKey);
  }
};

// Remove `.thinking` dots that aren't the live thinkingEl — orphans can be
// left when a server stream ends mid-turn, escaping hideThinking() cleanup.
export const sweepOrphanThinking = (session) => {
  const stream = session?.streamEl;
  if (!stream) return;
  const live = session.thinking.el ?? null;
  for (const el of stream.querySelectorAll(".thinking")) {
    if (el !== live) el.remove();
  }
};

// Keep open content naturally sized even if a parent is hidden during a toggle.
const setThinkingCollapsed = (block, collapsed) => {
  const body = block.querySelector(".thinking-block-body");
  if (!body) return;
  const isCollapsed = block.classList.contains("collapsed");
  if (collapsed === isCollapsed) return;
  block.querySelector(".thinking-block-head")?.setAttribute("aria-expanded", String(!collapsed));
  body.inert = collapsed;
  block.classList.toggle("collapsed", collapsed);
};

// ── Thinking batching ─────────────────────────────────────────────
// Each thinking-chunk is just a few chars. On very long conversations,
// hundreds of individual DOM insertions per second cause layout
// thrashing and block the event loop. Batch chunks per animation frame.

const _thinkingBuf = new WeakMap();  // session -> pending text

// A view reset discards transient chunks; finalizing would render them into
// the fresh replay. Also cancel the scheduled frame before reusing the view.
export const discardPendingThinking = (session) => {
  if (!session) return;
  _thinkingBuf.delete(session);
  if (session._thinkingRaf != null) cancelAnimationFrame(session._thinkingRaf);
  session._thinkingRaf = null;
  stopLiveThinking(session.thinking?.block);
  for (const block of deferredSettlements.get(session) ?? []) stopLiveThinking(block);
  deferredSettlements.delete(session);
};

const flushThinkingBuf = (session, settling = false) => {
  const text = _thinkingBuf.get(session);
  if (!text) return;
  _thinkingBuf.delete(session);
  if (session._thinkingRaf) {
    cancelAnimationFrame(session._thinkingRaf);
    session._thinkingRaf = null;
  }
  if (!session.thinking.block) {
    const block = document.createElement("div");
    block.className = "thinking-block";
    session.thinking.block = block;
    const head = document.createElement("button");
    head.type = "button";
    head.className = "thinking-block-head";
    head.setAttribute("aria-expanded", "true");
    head.innerHTML = `<span class="thinking-label">${t("thinking")}</span>`;
    const body = document.createElement("div");
    body.className = "thinking-block-body";
    body.id = `thinking-body-${++thinkingId}`;
    head.setAttribute("aria-controls", body.id);
    const inner = document.createElement("div");
    inner.className = "thinking-block-inner";
    const view = { inner, source: "", painted: "", raw: null, timer: null, observer: null, afterSelection: null };
    thinkingSources.set(block, view);
    head.addEventListener("click", () => {
      const opening = block.classList.contains("collapsed");
      setThinkingCollapsed(block, !opening);
      if (opening && session.thinking.block === block && isThinkingVisible(block)) {
        if (view.afterSelection) return;
        if (deferForSelection(view, () => scheduleThinkingPaint(session, block, view))) return;
        paintThinking(view);
        if (session.scroll.stickToBottom ?? true) maybeScroll(session);
      }
    });
    body.appendChild(inner);
    block.append(head, body);
    // Route thinking block into the active subagent's body so the
    // user sees thinking→tool→thinking in the correct nesting order.
    const sub = session._subagent;
    const subBody = sub?.querySelector(".subagent-body");
    if (subBody) {
      subBody.appendChild(block);
      subBody.hidden = false;
    } else {
      append(session, block);
    }
    if (!settling) maybeScroll(session);
  }
  const view = thinkingSources.get(session.thinking.block);
  view.source += text;
  if (!settling) resumeLiveThinking(session);
};

export const appendThinkingChunk = (session, text) => {
  if (!text || !session) return;
  const prev = _thinkingBuf.get(session) || "";
  _thinkingBuf.set(session, prev + text);
  if (session.state?.replaying) {
    // During replay, all events fire synchronously — RAF never executes.
    // Flush immediately so the thinking block is created before tool-started.
    flushThinkingBuf(session);
  } else if (!session._thinkingRaf) {
    session._thinkingRaf = requestAnimationFrame(() => {
      session._thinkingRaf = null;
      flushThinkingBuf(session);
    });
  }
};

export const finalizeThinking = (session) => {
  // Flush any remaining batched chunks.
  if (!session) return;
  flushThinkingBuf(session, true);
  const block = session.thinking.block;
  if (!block) return;
  const view = thinkingSources.get(block);
  const keepOpen = !session.state?.replaying && isThinkingVisible(block);
  stopLiveThinking(block);
  block.dataset.activityDone = "1";
  if (!view.source.trim()) {
    block.remove();
  } else {
    finishThinkingPaint(session, block, view);
    const head = block.querySelector(".thinking-block-head");
    if (head) {
      // Keep a one-line preview in the collapsed head so folded thinking
      // blocks stay informative instead of reading as empty "thought".
      const preview = thinkingPreview(view.source);
      head.innerHTML = `<span class="thinking-label">${t("thought")}</span>` +
        (preview ? `<span class="thinking-preview">${escape(preview)}</span>` : "");
    }
    if (!keepOpen) setThinkingCollapsed(block, true);
  }
  refreshActivity(block);
  session.thinking.block = null;
};

// Refresh translated labels on language change
document.addEventListener("langchange", () => {
  document.querySelectorAll(".thinking-status-label").forEach((el) => { el.textContent = t(el.dataset.labelKey || "activity.thinking"); });
  document.querySelectorAll(".thinking-block-head").forEach((head) => {
    const block = head.closest(".thinking-block");
    // Keep the preview node even while expanded; CSS hides it until folded.
    const settled = block?.dataset.activityDone === "1";
    const preview = settled ? thinkingPreview(thinkingSources.get(block)?.source ?? "") : "";
    const previewHtml = preview ? `<span class="thinking-preview">${escape(preview)}</span>` : "";
    head.innerHTML = `<span class="thinking-label">${t(settled ? "thought" : "thinking")}</span>${previewHtml}`;
  });
});
