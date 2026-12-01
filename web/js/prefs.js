import { lang, setLang, t } from "./i18n.js";

const LS_THEME = "ash-theme";
const LS_SIDEBAR = "ash.sidebar-collapsed";
const LS_SIDEBAR_W = "ash.sidebar-width";
const LS_TOOL_LABELS = "ash.toolbar.labels";
const SIDEBAR_MIN = 200;
const SIDEBAR_MAX = 480;

const app = document.querySelector(".app");
const themeToggle = document.getElementById("theme-toggle");
const themeIcon = document.getElementById("theme-icon");

const SUN_PATHS = `
  <circle cx="12" cy="12" r="4"/>
  <line x1="12" y1="2" x2="12" y2="4"/>
  <line x1="12" y1="20" x2="12" y2="22"/>
  <line x1="2" y1="12" x2="4" y2="12"/>
  <line x1="20" y1="12" x2="22" y2="12"/>
  <line x1="4.93" y1="4.93" x2="6.34" y2="6.34"/>
  <line x1="17.66" y1="17.66" x2="19.07" y2="19.07"/>
  <line x1="4.93" y1="19.07" x2="6.34" y2="17.66"/>
  <line x1="17.66" y1="6.34" x2="19.07" y2="4.93"/>`;

const MOON_PATHS = `
  <path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/>`;
const sidebarToggle = document.getElementById("sidebar-toggle");
const langToggle = document.getElementById("lang-toggle");

const updateThemeLabel = () => {
  const dark = document.documentElement.getAttribute("data-theme") === "dark";
  const label = t(dark ? "theme.switch.light" : "theme.switch.dark");
  if (themeToggle) {
    themeToggle.title = label;
    themeToggle.setAttribute("aria-label", label);
  }
  if (themeIcon) themeIcon.innerHTML = dark ? SUN_PATHS : MOON_PATHS;
};

const setTheme = (theme, persist = true) => {
  document.documentElement.setAttribute("data-theme", theme);
  if (persist) { try { localStorage.setItem(LS_THEME, theme); } catch {} }
  updateThemeLabel();
  // Sync native window chrome with theme
  if (window.electronAPI?.onThemeChange) {
    window.electronAPI.onThemeChange(theme);
  }
};

const THEMES = ["light", "dark"];

const toggleTheme = () => {
  const current = document.documentElement.getAttribute("data-theme") || "light";
  const i = THEMES.indexOf(current);
  setTheme(THEMES[(i + 1) % THEMES.length]);
};

try {
  const saved = localStorage.getItem(LS_THEME);
  const stored = saved === "academic" ? "light" : saved;
  if (THEMES.includes(stored ?? "")) {
    setTheme(stored);
  } else {
    // No explicit preference yet — follow the system color scheme instead
    // of defaulting to light (respects prefers-color-scheme).
    const prefersDark = !!window.matchMedia?.("(prefers-color-scheme: dark)")?.matches;
    setTheme(prefersDark ? "dark" : "light");
  }
} catch { setTheme("light"); }

themeToggle?.addEventListener("click", toggleTheme);
document.addEventListener("langchange", updateThemeLabel);
const toolLabels = document.getElementById("rail-labels-toggle");
const showToolLabels = (shown) => {
  if (shown) document.documentElement.dataset.toolLabels = "";
  else delete document.documentElement.dataset.toolLabels;
  toolLabels?.setAttribute("aria-pressed", String(shown));
};
try { showToolLabels(localStorage.getItem(LS_TOOL_LABELS) === "1"); } catch {}
toolLabels?.addEventListener("click", () => {
  const shown = toolLabels.getAttribute("aria-pressed") !== "true";
  showToolLabels(shown);
  try { localStorage.setItem(LS_TOOL_LABELS, shown ? "1" : "0"); } catch {}
});
// Detached tabs share the preference; avoid writing it back on a storage event.
window.addEventListener("storage", (event) => {
  if (event.key === LS_THEME && THEMES.includes(event.newValue ?? "")) {
    setTheme(event.newValue, false);
  }
  if (event.key === LS_TOOL_LABELS || event.key === null) showToolLabels(event.newValue === "1");
});

const setSidebarCollapsed = (on, persist = true) => {
  if (on) document.getElementById("sidebar-view-menu")?.hidePopover?.();
  app.classList.toggle("sidebar-collapsed", on);
  sidebarToggle?.setAttribute("aria-expanded", String(!on));
  const label = on ? "expand.sidebar" : "collapse.sidebar";
  sidebarToggle?.setAttribute("data-i18n-title", label);
  if (sidebarToggle) sidebarToggle.title = t(label);
  if (persist) { try { localStorage.setItem(LS_SIDEBAR, on ? "1" : "0"); } catch {} }
  if (on) document.dispatchEvent(new Event("ash:sidebar-collapsed"));
};

try {
  const saved = localStorage.getItem(LS_SIDEBAR);
  if (saved === "1" || window.matchMedia?.("(max-width: 700px)").matches) {
    setSidebarCollapsed(true, false);
  }
} catch {}

// A right-side panel takes the foreground on small screens without changing
// the user's saved desktop sidebar preference.
document.addEventListener("ash:panel-opening", () => {
  if (window.matchMedia?.("(max-width: 700px)").matches) setSidebarCollapsed(true, false);
});

sidebarToggle?.addEventListener("click", () => {
  setSidebarCollapsed(!app.classList.contains("sidebar-collapsed"));
});

document.getElementById("sidebar-backdrop")?.addEventListener("click", () => {
  setSidebarCollapsed(true);
  sidebarToggle?.focus();
});
// On a narrow screen choosing a conversation should reveal it immediately.
// Keep the desktop preference intact when merely navigating on mobile.
// Creation keeps the sidebar open until navigation so a failure is retryable.
document.getElementById("sidebar")?.addEventListener("click", (ev) => {
  if (!window.matchMedia?.("(max-width: 700px)").matches) return;
  if (!ev.target.closest(".session-list a, .project-chat, .terminal-list a, .conversation-entry-open")) return;
  setSidebarCollapsed(true, false);
});
document.addEventListener("ash:sidebar-conversation-opened", () => {
  if (!window.matchMedia?.("(max-width: 700px)").matches) return;
  setSidebarCollapsed(true, false);
  sidebarToggle?.focus();
});
// The mobile navigation overlays the workspace, so Escape closes it before
// the global Escape-to-cancel handler can interrupt a running conversation.
document.addEventListener("keydown", (ev) => {
  if (ev.key !== "Escape" || !window.matchMedia?.("(max-width: 700px)").matches
      || app.classList.contains("sidebar-collapsed")) return;
  // Foreground overlays own Escape, including dialogs that may block closing
  // while saving. Do not consume their key in this capture-phase listener.
  if (ev.target?.closest?.("#sidebar-view-menu:popover-open, dialog[open], [data-sidebar-action-menu]:popover-open, #sidebar-find:not([hidden]), #sidebar-search:not([hidden])")
      || ev.target?.closest?.('#sidebar-search-toggle[aria-expanded="true"]')) return;
  setSidebarCollapsed(true, false);
  sidebarToggle?.focus();
  ev.preventDefault();
  ev.stopImmediatePropagation();
}, true);
const sidebarResize = document.getElementById("sidebar-resize");
const workspace = app.querySelector(".main");
const syncSidebarWidth = () => {
  const width = Number.parseFloat(window.getComputedStyle?.(app).getPropertyValue("--sidebar-w") ?? "");
  if (Number.isFinite(width)) sidebarResize?.setAttribute("aria-valuenow", String(width));
};
const syncDrawerMode = (workspaceWidth) => {
  const css = getComputedStyle(app);
  // Above the narrow breakpoint the drawer is full size. Leave a readable
  // 360px conversation and room for its two outer gutters when docking.
  const drawer = Number.parseFloat(css.getPropertyValue("--panel-w"));
  const gutters = 1.5 * Number.parseFloat(getComputedStyle(document.documentElement).fontSize);
  app.classList.toggle("drawer-overlays", workspaceWidth < drawer + 360 + gutters);
};
if (workspace && typeof ResizeObserver !== "undefined") {
  syncDrawerMode(workspace.clientWidth);
  new ResizeObserver(([entry]) => syncDrawerMode(entry.contentRect.width)).observe(workspace);
}
window.matchMedia?.("(min-width: 701px) and (max-width: 1100px)")?.addEventListener?.("change", syncSidebarWidth);

const setSidebarWidth = (w) => {
  const clamped = Math.max(SIDEBAR_MIN, Math.min(SIDEBAR_MAX, w));
  app.style.setProperty("--sidebar-w", `${clamped}px`);
  sidebarResize?.setAttribute("aria-valuenow", String(clamped));
  return clamped;
};

try {
  const stored = parseInt(localStorage.getItem(LS_SIDEBAR_W) ?? "", 10);
  if (Number.isFinite(stored)) setSidebarWidth(stored);
} catch {}
syncSidebarWidth();

sidebarResize?.addEventListener("mousedown", (ev) => {
  if (app.classList.contains("sidebar-collapsed")) return;
  ev.preventDefault();
  app.classList.add("sidebar-resizing");
  const onMove = (e) => {
    setSidebarWidth(e.clientX);
  };
  const onUp = () => {
    app.classList.remove("sidebar-resizing");
    document.removeEventListener("mousemove", onMove);
    document.removeEventListener("mouseup", onUp);
    const cur = getComputedStyle(app).getPropertyValue("--sidebar-w").trim();
    const px = parseInt(cur, 10);
    if (Number.isFinite(px)) {
      try { localStorage.setItem(LS_SIDEBAR_W, String(px)); } catch {}
    }
  };
  document.addEventListener("mousemove", onMove);
  document.addEventListener("mouseup", onUp);
});

sidebarResize?.addEventListener("keydown", (ev) => {
  if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(ev.key)) return;
  ev.preventDefault();
  // Accumulate key repeats from the requested width, not an intermediate
  // grid-animation frame. Read layout only before a width has been chosen.
  const current = Number.parseFloat(app.style.getPropertyValue("--sidebar-w"))
    || document.getElementById("sidebar")?.getBoundingClientRect().width || SIDEBAR_MIN;
  const width = ev.key === "Home" ? SIDEBAR_MIN : ev.key === "End" ? SIDEBAR_MAX
    : current + (ev.key === "ArrowRight" ? 16 : -16);
  const applied = setSidebarWidth(width);
  try { localStorage.setItem(LS_SIDEBAR_W, String(applied)); } catch {}
});
sidebarResize?.addEventListener("dblclick", () => {
  app.style.removeProperty("--sidebar-w");
  syncSidebarWidth();
  try { localStorage.removeItem(LS_SIDEBAR_W); } catch {}
});

langToggle?.addEventListener("click", () => {
  setLang(lang.value === "zh" ? "en" : "zh");
});

// UI prefs under `asHub.ui.*`. DEFAULT_UI below is the single source of
// defaults; a tiny inline script in index.html seeds the first-screen-critical
// subset before first paint (anti-FOUC), and CSS var() fallbacks cover the
// var-kind prefs. The /api/config fetch only diff-applies overrides.
const UI_PREFS = {
  "conversation.center":      { kind: "attr", attr: "data-ui-conversation-center",      target: ".terminal-wrap" },
  "conversation.message-gap": { kind: "var",  prop: "--ui-conversation-message-gap",    target: ".terminal-wrap" },
  "conversation.turn-gap":    { kind: "var",  prop: "--ui-conversation-turn-gap",       target: ".terminal-wrap" },
  "reply.border.show":        { kind: "attr", attr: "data-ui-reply-border-show",        target: ".terminal-wrap" },
  "reply.border.gradient":    { kind: "attr", attr: "data-ui-reply-border-gradient",    target: ".terminal-wrap" },
  "reply.border.color":       { kind: "var",  prop: "--ui-reply-border-color",          target: ".terminal-wrap" },
  "reply.hover":              { kind: "attr", attr: "data-ui-reply-hover",              target: ".terminal-wrap" },
  "reply.code.border":        { kind: "attr", attr: "data-ui-reply-code-border",        target: ".terminal-wrap" },
  "message.gradient":         { kind: "attr", attr: "data-ui-message-gradient",         target: ".terminal-wrap" },
  "message.bg.color":         { kind: "var",  prop: "--ui-message-bg-color",            target: ".terminal-wrap" },
  "input.gradient":           { kind: "attr", attr: "data-ui-input-gradient",           target: ".live-input" },
  "input.focus-ring":         { kind: "attr", attr: "data-ui-input-focus-ring",         target: "#query" },
  "input.padding-y":          { kind: "var",  prop: "--ui-input-padding-y",             target: ".live-input" },
  "turn.time.show":           { kind: "attr", attr: "data-ui-turn-time-show",           target: ".terminal-wrap" },
  "turn.sep.show":            { kind: "attr", attr: "data-ui-turn-sep-show",            target: ".terminal-wrap" },
  "usage.align":              { kind: "attr", attr: "data-ui-usage-align",              target: ".terminal-wrap" },
  "usage.sticky":             { kind: "attr", attr: "data-ui-usage-sticky",             target: ".terminal-wrap" },
  "usage.cwd.show":           { kind: "attr", attr: "data-ui-usage-cwd-show",           target: ".terminal-wrap" },
  "usage.model.show":         { kind: "attr", attr: "data-ui-usage-model-show",         target: ".terminal-wrap" },
  "usage.cache.show":         { kind: "attr", attr: "data-ui-usage-cache-show",         target: ".terminal-wrap" },
  "usage.total.show":         { kind: "attr", attr: "data-ui-usage-total-show",         target: ".terminal-wrap" },
  "tabs.enabled":             { kind: "attr", attr: "data-ui-tabs-enabled",             target: ".app" },
  "title-bar.height":         { kind: "var",  prop: "--ui-title-bar-height" },
  "title-bar.model.show":     { kind: "attr", attr: "data-ui-model-show",              target: "#instance" },
  "title-bar.model.uppercase":{ kind: "attr", attr: "data-ui-model-uppercase",          target: "#instance" },
  "title-bar.version.show":   { kind: "attr", attr: "data-ui-version-show",             target: "#version-label" },
  "cwd.max-width":            { kind: "var",  prop: "--ui-cwd-max-width",               target: "#session-cwd-meta" },
};

// ── Baseline defaults (applied immediately, before any config loads) ──
// These replace the old CSS-level "normal" defaults so the minimal UI is
// the only built-in mode. Server / localStorage config can override.
const DEFAULT_UI = {
  "conversation.center": true,
  "conversation.message-gap": "0.9rem",
  "conversation.turn-gap": "1.2rem",
  "reply.border.show": false,
  "reply.border.gradient": true,
  "reply.hover": false,
  "reply.code.border": false,
  "message.gradient": false,
  "input.gradient": false,
  "input.focus-ring": false,
  "input.padding-y": "0.85rem",
  "turn.time.show": false,
  "turn.sep.show": false,
  "usage.align": "left",
  "usage.sticky": true,
  "usage.cwd.show": true,
  "usage.cache.show": true,
  "usage.total.show": false,
  "usage.model.show": true,
  "title-bar.height": "52px",
  "title-bar.model.show": false,
  "title-bar.model.uppercase": false,
  "title-bar.version.show": true,
  "tabs.enabled": true,
};

const applyUiPrefs = (ui) => {
  if (!ui || typeof ui !== "object") return;
  for (const [key, spec] of Object.entries(UI_PREFS)) {
    const v = ui[key];
    if (v === undefined) continue;
    const el = spec.target ? document.querySelector(spec.target) : document.documentElement;
    if (!el) continue;
    if (spec.kind === "attr") {
      el.setAttribute(spec.attr, String(v));
    } else if (spec.kind === "var") {
      el.style.setProperty(spec.prop, String(v));
    }
  }
};

const clearUiPrefs = () => {
  for (const spec of Object.values(UI_PREFS)) {
    const el = spec.target ? document.querySelector(spec.target) : document.documentElement;
    if (!el) continue;
    if (spec.kind === "attr") {
      el.removeAttribute(spec.attr);
    } else if (spec.kind === "var") {
      el.style.removeProperty(spec.prop);
    }
  }
};

// Apply baseline defaults immediately before any config loads.
applyUiPrefs(DEFAULT_UI);

// ── Layered config: DEFAULT_UI base → settings.json overrides → localStorage fallback ──

const LS_UI = "ash.ui";

const readUiPrefsFromStorage = () => {
  try {
    const raw = localStorage.getItem(LS_UI);
    return raw ? JSON.parse(raw) : null;
  } catch { return null; }
};

const writeUiPrefsToStorage = (ui) => {
  try {
    if (ui && typeof ui === "object" && Object.keys(ui).length > 0) {
      localStorage.setItem(LS_UI, JSON.stringify(ui));
    } else {
      localStorage.removeItem(LS_UI);
    }
  } catch {}
};

fetch("/api/config")
  .then((r) => r.json())
  .then((cfg) => {
    const serverUi = cfg?.asHub?.ui;
    // Baseline defaults → server settings override. localStorage is just
    // a cache of the last applied state for offline fallback.
    const merged = { ...DEFAULT_UI, ...serverUi };
    applyUiPrefs(merged);
    writeUiPrefsToStorage(merged);
  })
  .catch(() => {
    const localUi = readUiPrefsFromStorage();
    applyUiPrefs({ ...DEFAULT_UI, ...localUi });
  });

export { applyUiPrefs, clearUiPrefs, writeUiPrefsToStorage };
