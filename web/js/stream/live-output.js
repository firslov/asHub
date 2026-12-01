import { maybeScroll } from "./scroll.js";
import { t } from "../i18n.js";

const LIVE_OUTPUT_MAX_LINES = 2000;

// Keep the notice outside the bounded log buffer: trimming subsequent chunks
// must never remove it. Use the same representation for display and copying.
const outputText = (lo, lines = lo.lines) => {
  const text = lines.join("\n");
  return lo.truncated
    ? `${t("output.truncated", { n: LIVE_OUTPUT_MAX_LINES })}\n${text}`
    : text;
};

export const createLiveOutputState = () => ({ rows: new Map(), buffers: new Map() });

const flushLiveOutput = (session, lo) => {
  lo.rafPending = false;
  const el = lo.blockEl;
  el.textContent = outputText(lo);
  el.scrollTop = el.scrollHeight;
  maybeScroll(session);
};

const scheduleLiveOutput = (session, state, key, lo) => {
  if (lo.rafPending) return;
  lo.rafPending = true;
  requestAnimationFrame(() => {
    if (session.liveOutput === state && state.buffers.get(key) === lo) flushLiveOutput(session, lo);
  });
};

const preserveChild = (key, row) => !!key && !!row.closest(".subagent-block");

export const finalizeLiveOutput = (session, preserveChildren = true) => {
  const state = session?.liveOutput;
  if (!state) return;
  for (const [key, row] of state.rows) {
    // Background child calls may outlive their parent’s reply.
    if (preserveChildren && preserveChild(key, row)) continue;
    const lo = state.buffers.get(key);
    if (lo) {
      if (lo.rafPending) flushLiveOutput(session, lo);
      lo.blockEl.classList.add("final");
      state.buffers.delete(key);
    }
    state.rows.delete(key);
  }
};

export const appendLiveOutputChunk = (session, chunk, callId) => {
  const state = session?.liveOutput;
  if (!chunk || !state) return;
  // Old producers can omit the ID. Only a single active row makes that
  // attribution unambiguous; a supplied ID must never fall back to another row.
  const key = typeof callId === "string" && callId ? callId
    : state.rows.size === 1 ? state.rows.keys().next().value : undefined;
  const row = key === undefined ? null : state.rows.get(key);
  if (!row?.parentNode) return;

  let lo = state.buffers.get(key);
  if (!lo) {
    const block = document.createElement("pre");
    block.className = "tool-body tool-body-live";
    lo = { lines: [], blockEl: block, rafPending: false, truncated: false };
    state.buffers.set(key, lo);
    row.parentNode.insertBefore(block, row.nextSibling);
  }

  const parts = chunk.split("\n");
  if (lo.lines.length > 0) {
    lo.lines[lo.lines.length - 1] += parts[0];
  } else {
    lo.lines.push(parts[0]);
  }
  for (let i = 1; i < parts.length; i++) {
    lo.lines.push(parts[i]);
  }
  // Bound only actual output lines; the truncation notice is derived on render.
  if (lo.lines.length > LIVE_OUTPUT_MAX_LINES) {
    lo.truncated = true;
    lo.lines = lo.lines.slice(-LIVE_OUTPUT_MAX_LINES);
  }
  scheduleLiveOutput(session, state, key, lo);
};

export const absorbAsToolBody = (session, callId) => {
  const state = session?.liveOutput;
  if (!state) return false;
  const key = callId || "";
  state.rows.delete(key);
  const lo = state.buffers.get(key);
  if (!lo) return false;
  state.buffers.delete(key);
  if (lo.rafPending) flushLiveOutput(session, lo);
  const blockEl = lo.blockEl;
  blockEl.classList.add("final");
  const lines = lo.lines;
  const all = outputText(lo);
  const LIMIT = 6;
  const preview = outputText(lo, lines.slice(0, LIMIT));

  const textEl = document.createElement("span");
  textEl.className = "tool-body-text";
  textEl.textContent = all;
  blockEl.textContent = "";
  blockEl.appendChild(textEl);

  const actions = document.createElement("div");
  actions.className = "tool-body-actions";

  if (lines.length > LIMIT) {
    textEl.textContent = preview;
    const toggle = document.createElement("button");
    toggle.className = "tool-body-btn";
    toggle.textContent = t("show.n.more", { n: lines.length - LIMIT });
    let expanded = false;
    toggle.addEventListener("click", () => {
      expanded = !expanded;
      textEl.textContent = expanded ? all : preview;
      toggle.textContent = expanded
        ? t("show.less")
        : t("show.n.more", { n: lines.length - LIMIT });
      blockEl.classList.toggle("expanded", expanded);
    });
    actions.appendChild(toggle);
  }

  const copyBtn = document.createElement("button");
  copyBtn.className = "tool-body-btn copy-btn";
  copyBtn.textContent = t("copy");
  copyBtn.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(all);
      copyBtn.classList.add("copied");
      copyBtn.textContent = t("copied");
      setTimeout(() => {
        copyBtn.classList.remove("copied");
        copyBtn.textContent = t("copy");
      }, 1200);
    } catch (e) { console.error("clipboard", e); }
  });
  actions.appendChild(copyBtn);

  blockEl.appendChild(actions);
  return true;
};

export const trackToolRow = (session, row) => {
  const state = session?.liveOutput;
  if (!state || !row) return;
  const key = row.dataset.callId || "";
  const old = state.rows.get(key);
  if (old && old !== row) absorbAsToolBody(session, key);
  state.rows.set(key, row);
};
