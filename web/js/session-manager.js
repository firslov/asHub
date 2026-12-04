import { signal, computed, effect } from "../vendor/signals-core.js";
import { activeSessionId, openTabs, getSession } from "./store.js";
import { toast } from "./toast.js";
import { forceScrollBottom } from "./stream/scroll.js";

export { activeSessionId, openTabs } from "./store.js";

export const sessions = new Map();
export const sessionKinds = new Map();
const startupWorkerModes = new Map();
export const sessionProjectWorker = id => {
  const info = getSession(id);
  return info ? info.projectWorker === true : startupWorkerModes.get(id);
};
// Replacements are local to this browser tab's history, including reloads.
const replacementKey = 'ash.session-replacements';
const replacedSessions = new Map();
try {
  const saved = JSON.parse(sessionStorage.getItem(replacementKey) || '[]');
  if (Array.isArray(saved)) for (const pair of saved.slice(-128)) {
    if (Array.isArray(pair) && pair.length === 2 && pair.every(id => typeof id === 'string' && /^[0-9a-f]{4,32}$/.test(id)))
      replacedSessions.set(pair[0], pair[1]);
  }
} catch { /* Storage can be unavailable; in-memory navigation still works. */ }

export const setSessionKind = (id, kind) => {
  if (!id || !kind) return;
  sessionKinds.set(id, kind);
};

export const activeSession = computed(() => {
  const id = activeSessionId.value;
  return id ? sessions.get(id) ?? null : null;
});

export const openTab = (id) => {
  if (!id) return;
  if (!openTabs.value.includes(id)) openTabs.value = [...openTabs.value, id];
  switchTo(id);
};

const closingTerminals = new Set();
export const closeTab = async (id, { transfer = false, backendClosed = false } = {}) => {
  if (!id || !openTabs.peek().includes(id) || closingTerminals.has(id)) return;
  const kind = sessionKinds.get(id);
  if (!transfer && !backendClosed && (kind === "terminal" || kind === "ash-terminal")) {
    closingTerminals.add(id);
    try {
      const response = await fetch(`/${id}/`, { method: "DELETE" });
      if (!response.ok) throw new Error(await response.text() || `HTTP ${response.status}`);
      sessionKinds.delete(id);
    } catch (err) {
      toast(String(err?.message ?? err), { type: "error" });
      return;
    } finally { closingTerminals.delete(id); }
  }
  if (backendClosed) sessionKinds.delete(id);
  // Dedup openTabs in case duplicates crept in (signals batching edge case).
  const seen = new Set();
  const list = openTabs.value.filter((x) => (seen.has(x) ? false : seen.add(x)));
  if (list.length !== openTabs.peek().length) openTabs.value = list;
  const idx = list.indexOf(id);
  if (idx < 0) return;
  // Cancel a pending rename only once this close is confirmed.
  document.dispatchEvent(new CustomEvent("ash:tab-closing", { detail: { id } }));
  const next = list.filter((x) => x !== id);
  openTabs.value = next;
  if (activeSessionId.peek() === id) {
    const neighbor = next[idx] ?? next[idx - 1] ?? next[0] ?? "";
    if (neighbor) switchTo(neighbor);
    else {
      history.replaceState({ sessionId: "" }, "", "/");
      activeSessionId.value = "";
    }
  }
  sessions.get(id)?.remove();
};

export const registerSession = (view) => {
  sessions.set(view.id, view);
  // Only auto-activate when no session has ever been active (fresh page load).
  // Don't override an explicit clear from closeTab.
  if (!activeSessionId.value && openTabs.peek().length === 0) {
    activeSessionId.value = view.id;
  }
};

export const unregisterSession = (view) => {
  sessions.delete(view.id);
  if (activeSessionId.value === view.id) activeSessionId.value = "";
};

/** SPA-switching is on by default; opt out with localStorage.ash_spa = "0". */
export const spaEnabled = () => {
  try { return localStorage.getItem("ash_spa") !== "0"; }
  catch { return true; }
};

let _prevActive = "";

effect(() => {
  const active = activeSessionId.value;
  const changed = _prevActive !== active;
  // Only toggle the previous and new active session — O(1) vs O(n).
  if (_prevActive && changed) {
    const prev = sessions.get(_prevActive);
    if (prev) {
      // The native scroll event can arrive a frame after the user switches tabs.
      prev.captureScrollPosition?.({ beforeHide: true });
      prev.hidden = true;
    }
  }
  // Restore the composer layout before measuring a newly visible chat.
  const kind = active ? sessionKinds.get(active) : null;
  document.querySelector(".app")?.classList.toggle("terminal-active", kind === "terminal" || kind === "ash-terminal");
  const next = sessions.get(active);
  if (next) {
    // Deferred restored tabs subscribe + replay on first activation only.
    next.activateDeferred?.();
    next.hidden = false;
    next.restoreHistoryOnReveal?.();
    if (next.scroll?.pendingBottom) forceScrollBottom(next);
  }
  _prevActive = active;
  // Close after hiding the outgoing view so the preview cannot restore focus
  // to an attachment in that view. Same-session activation leaves it alone.
  const previewClosed = changed && globalThis.AsHubFilePreview?.close() === true;

  // Restore lost input focus after the layout settles (including Windows),
  // without taking focus from a tab, sidebar control, or newly opened modal.
  let focusFrame;
  const input = active && !next?.projectWorker && !next?.projectWorkerPending ? document.getElementById("query") : null;
  if (input || previewClosed) {
    if (input && (document.activeElement === document.body || document.activeElement === input) && !document.hasFocus()) {
      window.electronAPI?.focusWindow?.();
    }
    focusFrame = requestAnimationFrame(() => {
      if (document.activeElement !== document.body) return;
      if (input && !input.disabled) input.focus({ preventScroll: true });
      if (!previewClosed || document.activeElement !== document.body) return;
      const fallback = active ? '#session-tabs .session-tab.active, #sidebar-create, #sidebar-toggle' : '#no-session-cta';
      for (const control of document.querySelectorAll(fallback)) {
        control.focus({ preventScroll: true });
        if (document.activeElement === control) break;
      }
    });
  }

  // Reset chrome (spinner) when switching to a non-busy session.
  // Prevents stale busy state from a deleted/background session from
  // blocking input clicks on Windows.
  // NOTE: terminal views have no .state — optional chain is load-bearing;
  // a throw here propagates out of registerSession and aborts the view's
  // connectedCallback before it can subscribe to SSE.
  const s = activeSession.peek();
  if (s && !s.state?.isProcessing) {
    const spinner = document.getElementById("spinner");
    if (spinner) spinner.hidden = true;
  }
  return () => {
    if (focusFrame !== undefined) cancelAnimationFrame(focusFrame);
  };
});

export const globalConnState = signal(
  /** @type {"connecting"|"connected"|"reconnecting"|"failed"|"nosession"} */ ("nosession"),
);

const subState = new Map();
let es = null;
let reopenScheduled = false;
let paused = false;
let lastSeenId = 0;
const terminalCursors = new Map();
let retryTimer = null;
const isTerminal = id => ["terminal", "ash-terminal"].includes(sessionKinds.get(id));
let retryCount = 0;
const MAX_RETRIES = 10;

// Chunks are transient: reconnect from persisted segments. Only known native
// agent sessions support the bounded transcript and its older-prose endpoint.
const TAIL = (id) => (sessionKinds.get(id) ?? getSession(id)?.kind) === "agent" ? "recent" : "all";
const buildSubsParam = () => {
  const parts = [];
  for (const [id, status] of subState) {
    const incremental = isTerminal(id) && status === "ready";
    parts.push(incremental ? `${id}:0:${terminalCursors.get(id) ?? 0}` : `${id}:${TAIL(id)}`);
  }
  return parts.join(",");
};

const CONNECT_TIMEOUT_MS = 15_000;

const reopen = () => {
  reopenScheduled = false;
  if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
  if (paused) return; // pauseSSE() must not be undone by a queued reopen
  es?.close();
  es = null;
  if (subState.size === 0) {
    globalConnState.value = "nosession";
    return;
  }
  globalConnState.value = "connecting";
  const params = new URLSearchParams({ subs: buildSubsParam() });
  if (lastSeenId > 0) params.set("since", String(lastSeenId));
  const next = new EventSource(`/events?${params}`);
  es = next;
  let connectTimer = setTimeout(() => {
    // EventSource never fires onopen/onerror when the TCP handshake
    // succeeds but the server never sends response headers (e.g. Windows
    // firewall accepting SYN but blocking application data).  Force a
    // retry so we don't get stuck on "connecting" forever.
    connectTimer = null;
    if (es === next) {
      es.close();
      es = null;
      retryCount++;
      globalConnState.value = retryCount >= MAX_RETRIES ? "failed" : "reconnecting";
      if (retryCount < MAX_RETRIES) scheduleReopen();
    }
  }, CONNECT_TIMEOUT_MS);
  next.onopen = () => {
    if (es !== next) return;
    if (connectTimer) { clearTimeout(connectTimer); connectTimer = null; }
    globalConnState.value = "connected";
    retryCount = 0;
    // A fresh terminal becomes ready only after its full replay completes.
  };
  next.onerror = () => {
    if (connectTimer) { clearTimeout(connectTimer); connectTimer = null; }
    // Per the WHATWG spec, close() on a CONNECTING EventSource queues an
    // error event asynchronously.  Ignore events from stale instances
    // (closed by a newer reopen/pause/unsubscribe/timer) so retryCount and
    // the conn state aren't clobbered — e.g. closing the last session while
    // CONNECTING must land on "nosession", not get stuck on "reconnecting".
    if (es !== next) return;
    retryCount++;
    if (retryCount >= MAX_RETRIES) {
      globalConnState.value = "failed";
      es?.close();
      es = null;
    } else {
      globalConnState.value = "reconnecting";
      next.close();
      es = null;
      retryTimer = setTimeout(() => { retryTimer = null; scheduleReopen(); }, Math.min(1000 * 2 ** (retryCount - 1), 15000));
    }
  };
  next.onmessage = (ev) => {
    if (es !== next) return;
    const id = Number(ev.lastEventId);
    if (id > lastSeenId) lastSeenId = id;
    let frame;
    try { frame = JSON.parse(ev.data); } catch { return; }
    const source = frame?.meta?.source;
    if (frame?.meta?.name === "hub:replay-done" && subState.has(source)) subState.set(source, "ready");
    if (isTerminal(source) && frame?.meta?.name === "shell:pty-data") {
      if (subState.get(source) === "ready" && id <= (terminalCursors.get(source) ?? 0)) return;
      terminalCursors.set(source, id);
    }
    let target = sessions.get(source);
    if (!target && source) {
      // Preloaded view elements may exist in the DOM before registerSession runs.
      // This lets error/replay-done frames reach a session that failed to restore.
      target = document.querySelector(`session-view[session-id="${source}"], terminal-view[session-id="${source}"]`);
    }
    if (!target) return;
    target.receiveFrame?.(frame);
  };
};

const scheduleReopen = () => {
  if (reopenScheduled) return;
  reopenScheduled = true;
  queueMicrotask(reopen);
};

export const forceReconnect = () => {
  retryCount = 0;
  es?.close();
  es = null;
  reopen();
};

export const subscribeSession = (id) => {
  if (!id || subState.has(id)) return;
  subState.set(id, "fresh");
  scheduleReopen();
};

export const unsubscribeSession = (id) => {
  terminalCursors.delete(id);
  if (subState.delete(id)) scheduleReopen();
};

export const resyncSession = (id) => {
  if (!id || !subState.has(id)) return;
  subState.set(id, "resync");
  scheduleReopen();
};

export const pauseSSE = () => {
  paused = true;
  if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
  reopenScheduled = false; // cancel a queued reopen so it can't fire mid-pause
  es?.close();
  es = null;
  globalConnState.value = "reconnecting";
};

export const resumeSSE = () => {
  paused = false;
  if (es) return; // already connected
  if (subState.size === 0) return;
  scheduleReopen();
};

export const preloadSession = (id, kind, { defer = false } = {}) => {
  if (!id) throw new Error("preloadSession: id required");
  if (sessions.has(id)) return sessions.get(id);
  const resolvedKind = kind ?? sessionKinds.get(id) ?? getSession(id)?.kind ?? "agent";
  const terminal = document.querySelector(".terminal");
  const form = terminal?.querySelector(".live-input");
  const parent = terminal ?? document.body;
  const tag = (resolvedKind === "terminal" || resolvedKind === "ash-terminal") ? "terminal-view" : "session-view";
  const el = document.createElement(tag);
  el.kind = resolvedKind;
  el.setAttribute("session-id", id);
  el.hidden = true;
  // Startup-restore only: register the view shell without subscribing, so
  // background tabs don't replay their full history at launch.  First
  // activation runs the deferred subscribe (see SessionView.activateDeferred).
  // Terminals ignore the flag and replay their small PTY scrollback eagerly.
  if (defer) el._deferSubscribe = true;
  parent.insertBefore(el, form ?? null);
  return el;
};

export const switchTo = (id, { push = true } = {}) => {
  if (!id || activeSessionId.peek() === id) return;
  if (!sessions.has(id)) preloadSession(id);
  if (push) history.pushState({ sessionId: id }, "", `/${id}/`);
  activeSessionId.value = id;
};

export const replaceSessionTab = (from, to, kind) => {
  replacedSessions.set(from, to);
  while (replacedSessions.size > 128) replacedSessions.delete(replacedSessions.keys().next().value);
  try { sessionStorage.setItem(replacementKey, JSON.stringify([...replacedSessions])); } catch {}
  setSessionKind(to, kind);
  document.dispatchEvent(new CustomEvent("ash:session-replaced", { detail: { from, to } }));
  const active = activeSessionId.peek() === from;
  if (openTabs.peek().includes(from)) {
    preloadSession(to, kind, { defer: !active });
    openTabs.value = openTabs.peek().map(id => id === from ? to : id);
  }
  if (active) {
    history.replaceState({ sessionId: to }, "", `/${to}/`);
    switchTo(to, { push: false });
  }
  sessions.get(from)?.remove();
  sessionKinds.delete(from);
  document.dispatchEvent(new CustomEvent("ash:sessions-changed"));
};

window.addEventListener("popstate", (ev) => {
  const original = ev.state?.sessionId
    ?? (location.pathname.match(/^\/([0-9a-f]{4,32})\/?$/) ?? [])[1];
  let id = original;
  const visited = new Set();
  while (id && replacedSessions.has(id) && !visited.has(id)) {
    visited.add(id);
    id = replacedSessions.get(id);
  }
  if (id && id !== original) history.replaceState({ ...ev.state, sessionId: id }, "", `/${id}/`);
  if (id) switchTo(id, { push: false });
  else activeSessionId.value = "";
});

// Auto-tab the active session. peek() so removing a tab doesn't resurrect it.
effect(() => {
  const id = activeSessionId.value;
  if (id && !openTabs.peek().includes(id)) {
    openTabs.value = [...openTabs.peek(), id];
  }
});

const LS_OPEN_TABS = "ash.open-tabs";
const isValidId = (s) => typeof s === "string" && /^[0-9a-f]{4,32}$/i.test(s);

const fetchSessionKinds = fetch("/sessions")
  .then((r) => r.ok ? r.json() : [])
  .then((list) => {
    if (!Array.isArray(list)) return;
    for (const s of list) {
      if (s?.instanceId) {
        setSessionKind(s.instanceId, s.kind);
        startupWorkerModes.set(s.instanceId, s.projectWorker === true);
      }
    }
  })
  .catch(() => {});

Promise.all([
  customElements.whenDefined("session-view"),
  customElements.whenDefined("terminal-view"),
  fetchSessionKinds,
]).then(() => {
  const urlId = (location.pathname.match(/^\/([0-9a-f]{4,32})\/?$/) ?? [])[1];
  if (urlId && !sessions.has(urlId)) {
    preloadSession(urlId);
    activeSessionId.value = urlId;
  }
  try {
    const raw = sessionStorage.getItem(LS_OPEN_TABS);
    if (raw) {
      const ids = JSON.parse(raw);
      if (Array.isArray(ids)) {
        const restored = ids.filter(isValidId);
        for (const id of restored) {
          // Defer subscription for restored tabs that are not (or not yet)
          // the active view — only the active one replays at startup.
          if (!sessions.has(id)) preloadSession(id, undefined, { defer: id !== activeSessionId.peek() });
        }
        const current = openTabs.peek();
        const merged = [...restored];
        for (const id of current) if (!merged.includes(id)) merged.push(id);
        openTabs.value = merged;
      }
    }
  } catch {}
  effect(() => {
    try { sessionStorage.setItem(LS_OPEN_TABS, JSON.stringify(openTabs.value)); } catch {}
  });
});

window.__ash = { preload: preloadSession, switchTo, sessions, activeSessionId, openTabs, openTab, closeTab };
