import { prepareActivityNode, refreshActivity } from "./activity.js";
import { hideEmptyState, maybeScroll } from "./scroll.js";
import { t, lang } from "../i18n.js";
import { refreshReasoningFailures } from "./compact.js";

const { toolDisplayName } = globalThis.AsHubConversationPresentation;
const TOOL_GROUP_COLLAPSE = 2;
const groupState = new WeakMap();

/**
 * Insert a node into the stream, before any trailing pending user-boxes.
 * When the user sends messages while the agent is still streaming,
 * composer.js appends optimistic ".agent-box.pending" elements at the end.
 * New content from the current turn must be inserted BEFORE the first
 * pending box — otherwise auto-scroll keeps jumping past it and the
 * queued messages scroll out of view.
 *
 * Each queued message is a pair: a .turn-sep followed by a .agent-box.pending.
 * We walk back from the first pending box past any preceding turn-seps so
 * that reply chunks are inserted before the entire queued-message group,
 * keeping the timestamp and user message together.
 */
export const insertStreamNode = (session, node) => {
  // During replay, batch all nodes into a DocumentFragment for
  // single-pass DOM insertion — eliminates 1000+ reflows.
  // Replayed queued frames still need the same placement as live messages.
  const replaying = session?.state.replaying;
  const target = (replaying && session._replayFrag)
    ? session._replayFrag
    : session?.streamEl;
  if (!target) return;
  node = prepareActivityNode(session, node, target);
  if (!node) return;

  // Pending user messages are always last, even when a request-status
  // event re-arms the thinking indicator after a follow-up was consumed.
  const firstPending = target.querySelector(".agent-box.pending");
  if (firstPending) {
    let insertBefore = firstPending;
    let prev = firstPending.previousElementSibling;
    while (prev && prev.classList.contains("turn-sep")) {
      insertBefore = prev;
      prev = prev.previousElementSibling;
    }
    // Keep replies before a waiting indicator immediately ahead of the queue.
    if (!node.classList?.contains("thinking")) {
      while (prev?.classList.contains("thinking")) {
        insertBefore = prev;
        prev = prev.previousElementSibling;
      }
    }
    target.insertBefore(node, insertBefore);
    return;
  }

  if (node.classList?.contains("thinking")) {
    target.appendChild(node);
    return;
  }
  // Skip past ALL trailing thinking nodes: a window can hold several (e.g.
  // processing-start re-arming showThinking before the previous orphan was
  // swept).  Inserting before only the first would strand new content after
  // the orphans; anchor on the last one so ordering stays correct.
  let anchor = null;
  for (let i = target.children.length - 1; i >= 0; i--) {
    const child = target.children[i];
    if (child.classList.contains("thinking")) { anchor = child; continue; }
    break;
  }
  if (anchor) {
    target.insertBefore(node, anchor);
    return;
  }
  target.appendChild(node);
};

const toolCount = (g) => g.querySelectorAll(".tool-row").length;

const updateToolGroupHead = (g) => {
  const { head } = groupState.get(g);
  head.textContent = `${t("n.tools", { n: toolCount(g) })}`;
  // Summarize which tools ran so the collapsed group is informative at a
  // glance (top 3 by frequency), e.g. "read_file ×3 · grep · ls".
  const counts = new Map();
  for (const row of g.querySelectorAll(".tool-row")) {
    const name = row.dataset.toolName;
    if (name) { const label = toolDisplayName({ name }, lang?.value); counts.set(label, (counts.get(label) ?? 0) + 1); }
  }
  const top = [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([n, c]) => (c > 1 ? `${n} ×${c}` : n))
    .join(" · ");
  if (top) {
    const span = document.createElement("span");
    span.className = "tool-group-names";
    span.textContent = top;
    head.appendChild(span);
  }
  // Keep diagnostic failures available inside the outer activity details,
  // including when this nested tool group is folded.
  const failures = g.querySelectorAll(".tool-row.err").length;
  if (failures) {
    const status = document.createElement("span");
    status.className = "activity-error";
    status.textContent = `✗ ${failures} ${t("error")}`;
    head.appendChild(status);
  }
};

// Update the row's owners rather than session.toolGroup.current: a parallel
// tool may finish after the stream has moved on to another group or phase.
export const refreshToolSummaries = (row) => {
  refreshActivity(row);
  for (let g = row?.closest(".tool-group"); g; g = g.parentElement?.closest(".tool-group")) {
    if (groupState.has(g) && !g.classList.contains("activity-inline-tools")) updateToolGroupHead(g);
  }
  for (let phase = row?.closest(".reasoning-phase"); phase; phase = phase.parentElement?.closest(".reasoning-phase")) {
    refreshReasoningFailures(phase);
  }
};

const setToolGroupCollapsed = (g, collapsed) => {
  const { head, body } = groupState.get(g);
  if (collapsed === g.classList.contains("collapsed")) return;
  head.setAttribute("aria-expanded", String(!collapsed));
  body.inert = collapsed;
  // Let the open body follow its content height. A measured max-height
  // can remain stuck when hiding a parent/session cancels the transition,
  // clipping later output expansions. CSS still handles opacity changes.
  g.classList.toggle("collapsed", collapsed);
};

const openToolGroup = (session) => {
  if (session?.toolGroup.current) return session.toolGroup.current;
  const g = document.createElement("div");
  g.className = "tool-group";
  const head = document.createElement("button");
  head.type = "button";
  head.className = "tool-group-head";
  head.setAttribute("aria-expanded", "true");
  head.hidden = true;
  head.addEventListener("click", () => {
    g.dataset.userToggled = "1";
    setToolGroupCollapsed(g, !g.classList.contains("collapsed"));
    updateToolGroupHead(g);
  });
  const body = document.createElement("div");
  body.className = "tool-group-body";
  g.append(head, body);
  groupState.set(g, { head, body });
  hideEmptyState(session);
  insertStreamNode(session, g);
  // The activity disclosure owns the preview. Only a standalone, legacy
  // group needs its own collapse control.
  if (g.closest(".execution-activity")) g.classList.add("activity-inline-tools");
  if (session) session.toolGroup.current = g;
  maybeScroll(session);
  return g;
};

export const appendToGroup = (session, node) => {
  const g = openToolGroup(session);
  const { body } = groupState.get(g);
  if (g.classList.contains("activity-inline-tools") && node.classList.contains("tool-row")) {
    const call = document.createElement("div");
    call.className = "activity-call";
    call.appendChild(node);
    body.appendChild(call);
  } else body.appendChild(node);
  refreshActivity(g);
  maybeScroll(session);
};

export const bumpToolCount = (session) => {
  const g = openToolGroup(session);
  if (!g.classList.contains("activity-inline-tools") && toolCount(g) >= TOOL_GROUP_COLLAPSE) {
    groupState.get(g).head.hidden = false;
    if (!g.dataset.userToggled) setToolGroupCollapsed(g, true);
    updateToolGroupHead(g);
  }
};

// Keep an explicitly opened group open when the stream moves on.
export const closeToolGroup = (session) => {
  const g = session?.toolGroup.current;
  if (!g) return;
  session.toolGroup.current = null;
  if (groupState.get(g).body.children.length === 0) { g.remove(); return; }
  if (!g.classList.contains("activity-inline-tools") && toolCount(g) >= TOOL_GROUP_COLLAPSE) {
    if (!g.dataset.userToggled) setToolGroupCollapsed(g, true);
    updateToolGroupHead(g);
  }
};

export const append = (session, node) => {
  closeToolGroup(session);
  hideEmptyState(session);
  insertStreamNode(session, node);
  maybeScroll(session);
};

/**
 * Append a node to the very end of the stream, after any pending boxes.
 * Used for optimistic queued-message boxes, which must appear after all
 * existing pending boxes to preserve submission order.
 * During replay, appends to the fragment in submission order — appending to streamEl
 * directly would place it before the replayed history, which is only
 * mounted on exitReplayMode.
 */
export const appendAfterPending = (session, node) => {
  closeToolGroup(session);
  hideEmptyState(session);
  if (session?.state.replaying && session._replayFrag) {
    session._replayFrag.appendChild(node);
  } else {
    session?.streamEl?.appendChild(node);
  }
  maybeScroll(session);
};

// Refresh translated labels on language change
document.addEventListener("langchange", () => {
  document.querySelectorAll(".tool-group-head").forEach((head) => {
    const g = head.closest(".tool-group");
    if (!g) return;
    if (groupState.has(g) && !g.classList.contains("activity-inline-tools")) updateToolGroupHead(g);
  });
});
