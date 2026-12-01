const { app, BrowserWindow, Menu, ipcMain, dialog, shell, nativeTheme, screen, powerMonitor, safeStorage, net, Tray, nativeImage, powerSaveBlocker, session: electronSession, systemPreferences } = require("electron");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { createProjectReviewPolicy } = require("./antigravity-review-policy.cjs");

process.env.ASHUB_UNDER = "1";
// Legacy compat: extensions may still check the old variable name.
process.env.AGENT_SH_UNDER_HUB = "1";

// =============================================================================
// Pre-load tsx before ANY extension imports
// =============================================================================
// Register tsx CJS support so require() can load .ts/.tsx extension files.
// tsx 4.22.4's CJS transform already emits
// `define_import_meta_default = { dirname, filename, url }`, so
// `import.meta.dirname` works out of the box — a former _compile monkey
// patch that regex-replaced `import_meta.dirname` was removed: it never
// matched real transformed output but corrupted extension source whose
// string literals/comments contained the literal text `import_meta.dirname`.
// =============================================================================
require("tsx/cjs/api").register();

const Module = require("module");

// =============================================================================
// CRITICAL FIX: Patch require.resolve to fix broken symlinks in extension node_modules
// =============================================================================
// Extensions like haoai-backend have:
//   node_modules/agent-sh -> ../../../..  (relative to extension dir)
// When the extension is loaded from ~/.agent-sh/extensions/haoai-backend/,
// the symlink resolves to ~/.agent-sh/ which is NOT a node_modules directory
// and does NOT contain agent-sh. This causes require('agent-sh/...') to fail
// with MODULE_NOT_FOUND or spawn ENOTDIR.
//
// We intercept require.resolve and redirect any resolution under an extension's
// node_modules/agent-sh to the actual agent-sh package in the hub's node_modules.
// =============================================================================

const hubNodeModules = path.join(__dirname, "..", "node_modules");
const originalResolveFilename = Module._resolveFilename;

Module._resolveFilename = function (request, parent, isMain, options) {
  // Check if this is a request for agent-sh from an extension's node_modules.
  // Exact match or subpath only: "agent-sh-xxx" package names must not match.
  if ((request === "agent-sh" || request.startsWith("agent-sh/")) && parent && parent.filename) {
    const parentDir = path.dirname(parent.filename);
    // Check if the parent is inside ~/.agent-sh/extensions/
    if (parentDir.includes(path.join(".agent-sh", "extensions"))) {
      // Try to resolve from the hub's node_modules first
      try {
        return originalResolveFilename.call(this, request, {
          ...parent,
          paths: [hubNodeModules, ...(parent.paths || [])],
        }, isMain, options);
      } catch {
        // Fall through to normal resolution
      }
    }
  }
  return originalResolveFilename.call(this, request, parent, isMain, options);
};

const isDev = !app.isPackaged;
const HUB_PORT = 7878;
const { createBackgroundController, isTrustedDesktopEvent } = require('./background.cjs');
let background = null;
let remoteStatusRef = () => ({});
let remoteSettingsTargetRef = () => undefined;
let resolveArtifactRef = async () => { throw Error('Application is not ready'); };
let antigravityReviewPolicyRef = () => { throw Error('Application is not ready'); };
const browserPages = require('./browser-pages.cjs').createBrowserPages({
  electron: require('electron'),
  notify(id) {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) win.webContents.send('desktop:browser-changed', id);
    }
  },
});

const { performFileAction } = require('./files.cjs');
const desktopReady = new WeakSet();
const pendingPlugin = new WeakMap();
function showMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) createWindow();
  else {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  }
}
function openMobileAccess() {
  sendExtensionTarget(remoteSettingsTargetRef() ?? {});
}

function revealPluginResource(plugin, resource) {
  sendExtensionTarget({ plugin, resource });
}

function sendExtensionTarget(target) {
  showMainWindow();
  const contents = mainWindow.webContents;
  if (desktopReady.has(contents)) contents.send('desktop:reveal-plugin-resource', target);
  else pendingPlugin.set(contents, target);
}

// ── Update install capability ─────────────────────────────────────────
// Squirrel.Mac (and the NSIS/AppImage installers) verify that the new
// bundle satisfies the CURRENT app's designated requirement before
// replacing it.  Ad-hoc signed builds (identity: "-") have a CDHash-based
// requirement that changes on every build, so in-place auto-install can
// never succeed between two ad-hoc versions — ShipIt silently bails
// (empty ShipIt state dir, no error UI).  Detect the ad-hoc case once at
// startup and steer the update card to a manual-install flow instead.
function detectAdhocSignature() {
  if (process.platform !== "darwin") return false;
  try {
    // Synchronous is fine: runs once during startup bootstrap.
    // codesign -dv prints "Signature=adhoc" on STDERR with exit code 0,
    // so use spawnSync to read stderr on both success and failure paths.
    const r = require("child_process").spawnSync(
      "/usr/bin/codesign", ["-dv", process.execPath], { encoding: "utf8" }
    );
    return /Signature=adhoc|code object is not signed at all/i.test(r.stderr || "");
  } catch {
    // codesign missing or failed — assume signed (fail open to the normal
    // flow; a wrong guess only shows the same broken button as today).
    return false;
  }
}
const isAdhocSigned = detectAdhocSignature();

const fs = require("fs");

// ── Download mirror ────────────────────────────────────────────────────
// Route auto-updater traffic through a mirror for faster GitHub access.
// Falls back to GitHub directly if the mirror is unreachable.
const MIRROR_URL = "https://mirror.aihao.world";
const GITHUB_OWNER = "firslov";
const GITHUB_REPO = "ashub";

let mirrorFailed = false;

// Activity reporting has no effect on update checks, downloads or sessions.
let usageReporter = null;
let appIsSuspended = false;
let mirrorFailedAt = 0;
function syncUsageHeaders() {
  autoUpdater.requestHeaders = { ...(autoUpdater.requestHeaders || {}),
    "X-Ashub-Stats": usageReporter?.enabled ? "activity" : "off" };
}
function checkForUpdatesWithRecovery() {
  // Retry the mirror on a later user check, never switch an in-flight download.
  if (mirrorFailed && Date.now() - mirrorFailedAt >= 15 * 60 * 1000 &&
      !updateDownloadInProgress && !hasDownloadedUpdate()) setupMirrorFeed();
  return autoUpdater.checkForUpdates();
}
let updateDownloadInProgress = false;

function setupMirrorFeed() {
  if (!MIRROR_URL || isDev) return;
  mirrorFailed = false;
  const feedUrl = MIRROR_URL;
  syncUsageHeaders();
  autoUpdater.setFeedURL({
    provider: "generic",
    url: feedUrl,
  });
  console.log("[updater] using mirror:", MIRROR_URL);
}

function fallbackToGitHub() {
  if (mirrorFailed) return; // already on GitHub
  mirrorFailed = true;
  mirrorFailedAt = Date.now();
  autoUpdater.setFeedURL({
    provider: "github",
    owner: GITHUB_OWNER,
    repo: GITHUB_REPO,
  });
  console.log("[updater] mirror unreachable, fell back to GitHub");
  autoUpdater.checkForUpdates().catch((err) => {
    console.error("[updater] GitHub fallback check failed:", err.message);
  });
}

let mainWindow = null;
let _shuttingDown = false;
let _installOnQuit = false;
let shutdownHubRef = null;
let shutdownPromise = null;
let restartHubRef = null;
function prepareShutdown() {
  return shutdownPromise ??= Promise.resolve().then(() => shutdownHubRef?.());
}
// Path of the last downloaded update archive (macOS ad-hoc manual-install
// flow).  Set on update-downloaded, cleared when the download cache is.
let cachedUpdateFile = null;

// Single source of truth for "an update archive is downloaded and ready
// to install": the path recorded on update-downloaded, or electron-updater's
// own downloadedUpdateHelper as a fallback (the helper survives restarts of
// the update flow where the update-downloaded event does not re-fire).
// A cached path whose file has since been removed (download cache wiped
// between runs) does not count and is cleared so later checks — quit-and-
// install's gate and before-quit's fast path — don't keep trusting it.
function hasDownloadedUpdate() {
  if (cachedUpdateFile) {
    if (fs.existsSync(cachedUpdateFile)) return true;
    cachedUpdateFile = null;
  }
  try { return !!autoUpdater.downloadedUpdateHelper?.file; } catch { return false; }
}

// If an update is found before the renderer's update card is subscribed,
// buffer the version and deliver it once the page signals readiness
// (updater.js's notifyUpdaterReady) or on did-finish-load fallback.
let pendingUpdateVersion = null;
let updaterReady = false;

// MRU order so cross-window drag hit-tests pick the topmost window.
const windowZOrder = [];
function trackWindow(win) {
  background?.trackWindow(win);
  win.webContents.on('did-start-navigation', (_event, _url, inPlace, isMainFrame) => {
    // Session switches use history.pushState and keep the existing IPC listeners.
    if (isMainFrame && !inPlace) desktopReady.delete(win.webContents);
  });
  windowZOrder.unshift(win);
  win.on("focus", () => {
    const i = windowZOrder.indexOf(win);
    if (i >= 0) windowZOrder.splice(i, 1);
    windowZOrder.unshift(win);
  });
  win.on("closed", () => {
    const i = windowZOrder.indexOf(win);
    if (i >= 0) windowZOrder.splice(i, 1);
  });
}

function resolveWebRoot() {
  if (isDev) {
    return path.join(__dirname, "..", "web");
  }
  return path.join(process.resourcesPath, "web");
}

// Apply the shared palette to both the main window and detached tabs.
function applyWindowTheme(win, isDark) {
  if (!win || win.isDestroyed()) return;
  const color = isDark ? "#272824" : "#f3f0e8";
  win.setBackgroundColor(color);
  if (process.platform === "darwin") {
    try {
      win.setTitleBarOverlay?.({ color, symbolColor: isDark ? "#ebe7dc" : "#343630" });
    } catch {}
  }
}

function createTearOutWindow(loadPath, screenPos) {
  const isDark = nativeTheme.shouldUseDarkColors;
  const opts = {
    width: 1200,
    height: 800,
    minWidth: 900,
    minHeight: 600,
    title: "asHub",
    backgroundColor: isDark ? "#272824" : "#f3f0e8",
    // Same chrome policy as the main window: frameless on Windows so the
    // in-page custom title bar is the only one; hiddenInset on macOS.
    frame: process.platform !== "win32",
    titleBarStyle: process.platform === "darwin" ? "hiddenInset" : "default",
    trafficLightPosition: process.platform === "darwin" ? { x: 14, y: 19 } : undefined,
    titleBarOverlay: process.platform === "darwin" ? {
      color: isDark ? "#272824" : "#f3f0e8",
      symbolColor: isDark ? "#ebe7dc" : "#343630",
    } : undefined,
    acceptFirstMouse: true,
    show: false,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      preload: path.join(__dirname, "preload.cjs"),
    },
  };
  if (screenPos && Number.isFinite(screenPos.x) && Number.isFinite(screenPos.y)) {
    // Offset so the title-bar lands roughly under the cursor where the drop happened.
    // Clamp into the nearest display's work area so the window can't spawn
    // off-screen (negative coordinates or past the right/bottom edge).
    const wa = screen.getDisplayNearestPoint(screenPos).workArea;
    const maxX = Math.max(wa.x, wa.x + wa.width - opts.width);
    const maxY = Math.max(wa.y, wa.y + wa.height - opts.height);
    opts.x = Math.min(Math.max(Math.round(screenPos.x - 80), wa.x), maxX);
    opts.y = Math.min(Math.max(Math.round(screenPos.y - 20), wa.y), maxY);
  }
  const win = new BrowserWindow(opts);
  trackWindow(win);
  win.setMenuBarVisibility(false);
  win.once("ready-to-show", () => win.show());
  win.loadURL(`http://127.0.0.1:${HUB_PORT}${loadPath}`);
  return win;
}

function createWindow() {
  const isDark = nativeTheme.shouldUseDarkColors;
  mainWindow = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 900,
    minHeight: 600,
    title: "asHub",
    backgroundColor: isDark ? "#272824" : "#f3f0e8",
    // hiddenInset: traffic-light buttons overlay content; titleBarOverlay
    // lets us style the native toolbar background through CSS.
    // Windows: frameless + custom title bar for theme integration.
    frame: process.platform !== "win32",
    titleBarStyle: process.platform === "darwin" ? "hiddenInset" : "default",
    trafficLightPosition: process.platform === "darwin" ? { x: 14, y: 19 } : undefined,
    titleBarOverlay: process.platform === "darwin" ? {
      color: isDark ? "#272824" : "#f3f0e8",
      symbolColor: isDark ? "#ebe7dc" : "#343630",
    } : undefined,
    acceptFirstMouse: true,
    show: false,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      preload: path.join(__dirname, "preload.cjs"),
    },
  });

  trackWindow(mainWindow);
  mainWindow.setMenuBarVisibility(false);

  mainWindow.once("ready-to-show", () => {
    mainWindow.show();
  });

  mainWindow.on("closed", () => {
    mainWindow = null;
  });

  mainWindow.loadURL(`http://127.0.0.1:${HUB_PORT}/`);

  // Deliver an update-available found before this window existed or
  // before the page subscribed (fallback if updater-ready IPC never came).
  mainWindow.webContents.on("did-finish-load", () => {
    if (pendingUpdateVersion && mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send("update-available", pendingUpdateVersion);
      pendingUpdateVersion = null;
    }
  });

  if (isDev) {
    // DevTools available via Cmd+Opt+I — auto-opening triggers
    // C++-level protocol errors (Autofill) that can't be suppressed.
  }
}

const { autoUpdater } = require("electron-updater");

function setupAutoUpdater() {
  autoUpdater.autoDownload = false;
  // Ad-hoc macOS builds cannot pass Squirrel's cross-version signature check.
  // Keep the verified ZIP in the updater cache without invoking native install.
  autoUpdater.autoInstallOnAppQuit = !isAdhocSigned;
  autoUpdater.logger = { info: console.log, warn: console.warn, error: console.error, debug: console.log };

  autoUpdater.on("update-available", (info) => {
    console.log("[updater] update available:", info.version);
    if (updaterReady && mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send("update-available", info.version);
    } else {
      // Window missing or page not yet subscribed — buffer for delivery
      // once the renderer signals updater-ready (or did-finish-load).
      pendingUpdateVersion = info.version;
    }
  });

  autoUpdater.on("download-progress", (progress) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.setProgressBar(progress.percent / 100);
      mainWindow.webContents.send("update-download-progress", {
        percent: progress.percent,
        transferred: progress.transferred,
        total: progress.total,
        bytesPerSecond: progress.bytesPerSecond,
      });
    }
  });

  autoUpdater.on("update-downloaded", (info) => {
    console.log("[updater] update downloaded:", info.version);
    // Remember the downloaded archive for the ad-hoc manual-install flow
    // (shell.showItemInFolder needs a concrete path; the download cache
    // dir is stable per app but the file name carries the version).
    try { cachedUpdateFile = autoUpdater.downloadedUpdateHelper?.file || null; } catch { cachedUpdateFile = null; }
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.setProgressBar(-1);
      mainWindow.webContents.send("update-downloaded", info.version);
    }
  });

  autoUpdater.on("update-not-available", () => {
    console.log("[updater] already up to date");
  });

	autoUpdater.on("error", (err) => {
	    console.error("[updater] error:", err.message);
	    // If mirror fails, silently fall back to GitHub and retry
	    if (!mirrorFailed && MIRROR_URL && !updateDownloadInProgress && !hasDownloadedUpdate()) {
	      fallbackToGitHub();
	      return;
	    }
	    if (mainWindow && !mainWindow.isDestroyed()) {
	      mainWindow.webContents.send("update-error", err.message);
	    }
	  });
}

function setupIPC() {
  const trustedDesktop = event => isTrustedDesktopEvent(event, BrowserWindow, `http://127.0.0.1:${HUB_PORT}`);
  // Native controls use DIP coordinates; the page reports its actual title-bar height.
  ipcMain.on('desktop:titlebar-height', (event, height) => {
    if (process.platform !== 'darwin' || !trustedDesktop(event) ||
        typeof height !== 'number' || !Number.isFinite(height) || height < 28 || height > 128) return;
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win || win.isDestroyed()) return;
    const y = Math.max(8, Math.round((height * event.sender.getZoomFactor() - 14) / 2));
    if (win.getWindowButtonPosition()?.y !== y) win.setWindowButtonPosition({ x: 14, y });
  });
  ipcMain.handle('desktop:browser-status', (event, id) => trustedDesktop(event) ? browserPages.status(id) : null);
  ipcMain.on('desktop:browser-layout', (event, id, bounds) => {
    if (trustedDesktop(event)) browserPages.mount(BrowserWindow.fromWebContents(event.sender), id, bounds);
  });
  ipcMain.on('desktop:browser-control', (event, id, action, pageId) => {
    if (trustedDesktop(event)) browserPages.control(id, action, pageId);
  });
  ipcMain.handle('desktop:file', (event, request) => performFileAction({trusted:trustedDesktop, resolve:resolveArtifactRef, shell}, event, request));
  ipcMain.handle('desktop:antigravity-review-policy', createProjectReviewPolicy({
    trusted: trustedDesktop, owner: event => BrowserWindow.fromWebContents(event.sender),
    policy: () => antigravityReviewPolicyRef,
  }));
  ipcMain.handle('desktop:background:get', event => {
    if (!trustedDesktop(event)) throw new Error('Untrusted desktop sender');
    return background.snapshot();
  });
  ipcMain.handle('desktop:background:set', (event, patch) => {
    if (!trustedDesktop(event)) throw new Error('Untrusted desktop sender');
    return background.update(patch);
  });
  ipcMain.on('desktop:ready', event => {
    if (!trustedDesktop(event)) return;
    desktopReady.add(event.sender);
    const target = pendingPlugin.get(event.sender);
    if (target) { pendingPlugin.delete(event.sender); event.sender.send('desktop:reveal-plugin-resource', target); }
  });
  ipcMain.handle("pick-directory", async (event) => {
    const owner = BrowserWindow.fromWebContents(event.sender);
    if (!owner || owner.isDestroyed()) return { cancelled: true };
    const result = await dialog.showOpenDialog(owner, {
      properties: ["openDirectory", "createDirectory"],
      title: "Select working directory",
    });
    if (result.canceled || result.filePaths.length === 0) {
      return { cancelled: true };
    }
    return { cwd: result.filePaths[0] };
  });

  ipcMain.handle("check-for-update", async () => {
    try {
      const result = await checkForUpdatesWithRecovery();
      return { updateAvailable: !!result?.updateInfo, version: result?.updateInfo?.version };
    } catch (err) {
      return { error: err.message };
    }
  });

  ipcMain.handle("start-update-download", async () => {
    try {
      updateDownloadInProgress = true;
      await autoUpdater.downloadUpdate();
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err.message };
    } finally {
      updateDownloadInProgress = false;
    }
  });

  ipcMain.handle("quit-and-install", async () => {
    // Without a downloaded update, electron-updater's quitAndInstall silently
    // returns false and never quits — the user gets no feedback, and a stale
    // _installOnQuit flag would make the next normal Cmd+Q skip the graceful
    // hub shutdown.  Refuse early instead.
    if (!hasDownloadedUpdate()) {
      console.warn("[updater] quit-and-install requested but no update is downloaded");
      return { ok: false, error: "No downloaded update to install" };
    }
    // Ad-hoc signed builds can never pass Squirrel's designated-requirement
    // check across versions (CDHash differs per build), so quitAndInstall
    // would silently do nothing.  Redirect to the manual-install flow
    // instead — reveal the downloaded dmg (or the releases page) and let
    // the user drag the new app into /Applications.
    if (isAdhocSigned) {
      console.log("[updater] ad-hoc build: redirecting quit-and-install to manual install");
      const res = await openUpdateDownload();
      if (res.ok) return { ok: true, manual: true };
      return { ok: false, manual: true, error: res.error };
    }
    try {
      // Save before handing control to the native update installer.
      await prepareShutdown();
      _installOnQuit = true;
      console.log("[updater] quit-and-install requested");
      // quitAndInstall is fire-and-forget: on success the app begins quitting
      // (will-quit fires); on failure it returns silently — no quit, no throw.
      // Detect the silent case via will-quit instead of trusting the call, so
      // a failed install doesn't leave _installOnQuit stuck and skip the
      // graceful shutdown on the next normal Cmd+Q.  The 250ms grace covers
      // the native hand-off; on success the process is quitting anyway, so
      // this continuation (and its reply) simply never matters.
      let quitStarted = false;
      const onWillQuit = () => { quitStarted = true; };
      app.once("will-quit", onWillQuit);
      autoUpdater.quitAndInstall();
      await new Promise((resolve) => setTimeout(resolve, 250));
      if (!quitStarted) {
        app.removeListener("will-quit", onWillQuit);
        _installOnQuit = false;
        console.error("[updater] quitAndInstall returned without quitting");
        restartHubRef?.();
        return { ok: false, error: "Update installer did not start" };
      }
      return { ok: true };
    } catch (err) {
      console.error("[updater] quit-and-install failed:", err.message);
      try { if (shutdownPromise) restartHubRef?.(); } catch (restartError) { console.error("[updater] backend recovery failed:", restartError); }
      _installOnQuit = false;
      return { ok: false, error: err.message };
    }
  });

  // Manual-install helper for ad-hoc builds: reveal the downloaded update
  // archive in Finder, falling back to the releases page when no download
  // is cached.  Returns { ok, target } so the renderer can explain what
  // was opened.
  async function openUpdateDownload() {
    try {
      const file = cachedUpdateFile || autoUpdater.downloadedUpdateHelper?.file;
      if (file && fs.existsSync(file)) {
        shell.showItemInFolder(file);
        return { ok: true, target: "file" };
      }
    } catch (err) {
      console.error("[updater] reveal update file failed:", err.message);
    }
    try {
      await shell.openExternal(`https://github.com/${GITHUB_OWNER}/${GITHUB_REPO}/releases/latest`);
      return { ok: true, target: "releases" };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  }

  ipcMain.handle("open-update-download", () => openUpdateDownload());

  // Ad-hoc signature flag for the renderer: the update card switches to a
  // manual-install flow instead of the (permanently broken) in-place one.
  ipcMain.handle("get-update-mode", () => ({ manual: isAdhocSigned }));

  // Renderer signals that its update card listeners are registered; flush
  // any update-available buffered during the startup race.
  ipcMain.on("updater-ready", () => {
    updaterReady = true;
    if (pendingUpdateVersion && mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send("update-available", pendingUpdateVersion);
      pendingUpdateVersion = null;
    }
  });

  ipcMain.handle("open-session-window", (_event, sessionId, screenPos) => {
    if (typeof sessionId !== "string" || !/^[0-9a-f]{4,32}$/i.test(sessionId)) {
      return { ok: false };
    }
    createTearOutWindow(`/${sessionId}/`, screenPos);
    return { ok: true };
  });

  const isValidSessionId = (s) => typeof s === "string" && /^[0-9a-f]{4,32}$/i.test(s);
  let dragHoverWin = null;
  let dragPoll = null;
  let dragSender = null;
  let dragWatchdog = null;
  let dragLabel = "";
  let lastSentX = NaN, lastSentY = NaN;
  const findWinAt = (sender, x, y) => {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
    for (const w of windowZOrder) {
      try {
        if (!w || w.isDestroyed() || w.webContents === sender) continue;
        if (!w.isVisible() || w.isMinimized()) continue;
        const b = w.getBounds();
        if (x >= b.x && x <= b.x + b.width && y >= b.y && y <= b.y + b.height) return w;
      } catch { /* destroyed mid-iteration */ }
    }
    return null;
  };
  const sendHover = (win, payload) => {
    if (!win || win.isDestroyed()) return;
    win.webContents.send("tab-drag-hover", payload);
  };
  const stopDragPoll = () => {
    if (dragPoll) { clearInterval(dragPoll); dragPoll = null; }
    if (dragWatchdog) { clearTimeout(dragWatchdog); dragWatchdog = null; }
    if (dragSender) {
      dragSender.removeListener("destroyed", stopDragPoll);
      dragSender = null;
    }
    if (dragHoverWin) { sendHover(dragHoverWin, { hovering: false }); dragHoverWin = null; }
    lastSentX = lastSentY = NaN;
  };
  // Safety net: if the renderer reloads/crashes or its window closes mid-drag,
  // the "end" phase never arrives.  The sender's destroyed event covers that;
  // the watchdog additionally stops a drag with no sign of life for 60s.
  const armDragWatchdog = () => {
    if (dragWatchdog) clearTimeout(dragWatchdog);
    dragWatchdog = setTimeout(() => {
      console.warn("[tab-drag] no update for 60s, stopping poll");
      stopDragPoll();
    }, 60000);
  };
  ipcMain.on("tab-drag-update", (event, payload, phase) => {
    if (phase === "end") { stopDragPoll(); dragLabel = ""; return; }
    if (phase === "start") {
      stopDragPoll();
      dragSender = event.sender;
      dragSender.once("destroyed", stopDragPoll);
      dragLabel = typeof payload?.label === "string" ? payload.label : "";
      armDragWatchdog();
      dragPoll = setInterval(() => {
        try {
          const pt = screen.getCursorScreenPoint();
          const target = findWinAt(dragSender, pt.x, pt.y);
          if (target !== dragHoverWin) {
            if (dragHoverWin) sendHover(dragHoverWin, { hovering: false });
            dragHoverWin = target;
            lastSentX = lastSentY = NaN;
          }
          if (target && (pt.x !== lastSentX || pt.y !== lastSentY)) {
            sendHover(target, { hovering: true, screenPos: pt, label: dragLabel });
            lastSentX = pt.x; lastSentY = pt.y;
          }
        } catch (err) {
          console.error("[tab-drag poll]", err);
          stopDragPoll();
        }
      }, 50);
    } else if (dragPoll) {
      // Intermediate move/update message: signs of life — re-arm the watchdog.
      armDragWatchdog();
    }
  });

  ipcMain.handle("move-tab-to-window-at", (event, sessionId, kind) => {
    if (!["agent", "terminal", "ash-terminal"].includes(kind) || !isValidSessionId(sessionId)) return { ok: false, moved: false };
    const pt = screen.getCursorScreenPoint();
    const target = findWinAt(event.sender, pt.x, pt.y);
    if (!target) return { ok: true, moved: false };
    target.webContents.send("accept-tab", { sessionId, kind });
    target.focus();
    return { ok: true, moved: true };
  });

  ipcMain.handle("open-external", async (_event, url) => {
    // Block dangerous protocols, allow everything else (http, https, mailto, etc.)
    const BLOCKED = new Set(["javascript:", "file:", "data:", "vbscript:"]);
    try {
      const parsed = new URL(url);
      if (!BLOCKED.has(parsed.protocol)) {
        await shell.openExternal(url);
      }
    } catch {
      // Invalid URL — ignore
    }
  });

  // Resolve the window that sent the IPC so tear-out windows control
  // themselves instead of the main window; fall back to the main window.
  const senderWindow = (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    return win && !win.isDestroyed() ? win : mainWindow;
  };

  ipcMain.handle("focus-window", (event) => {
    const win = senderWindow(event);
    if (win) {
      if (win.isMinimized()) win.restore();
      win.show();
      win.focus();
      win.webContents.focus();
    }
  });

  // Windows custom title bar controls
  ipcMain.handle("window-minimize", (event) => {
    const win = senderWindow(event);
    if (win) win.minimize();
  });
  ipcMain.handle("window-maximize", (event) => {
    const win = senderWindow(event);
    if (win) win.isMaximized() ? win.unmaximize() : win.maximize();
  });
  ipcMain.handle("window-close", (event) => {
    const win = senderWindow(event);
    if (win) win.close();
  });

  // Sync native title bar with web UI theme changes
  ipcMain.on("theme-changed", (event, theme) => {
    if (theme !== "light" && theme !== "dark") return;
    nativeTheme.themeSource = theme;
    applyWindowTheme(BrowserWindow.fromWebContents(event.sender), theme === "dark");
  });
}

async function startServer() {
  const webRoot = resolveWebRoot();
  const distRoot = path.join(__dirname, "..", "dist");

  let startHub, AshBridge, TerminalBridge, conversationBackends;
  try {
    await import(pathToFileURL(path.join(distRoot, "windows-bootstrap.js")).href);
    await import(pathToFileURL(path.join(distRoot, "network-bootstrap.js")).href);
    const { createPolicyFetch } = await import(pathToFileURL(path.join(distRoot, "network-policy.js")).href);
    const { nodeFetch } = await import(pathToFileURL(path.join(distRoot, "network.js")).href);
    globalThis.fetch = createPolicyFetch(require("./network.cjs").createDesktopFetch(net.fetch.bind(net), nodeFetch), nodeFetch);
    const hubMod = await import(pathToFileURL(path.join(distRoot, "hub.js")).href);
    startHub = hubMod.startHub;
    ({ AshBridge } = await import(pathToFileURL(path.join(distRoot, "bridges", "ash.js")).href));
    ({ TerminalBridge } = await import(pathToFileURL(path.join(distRoot, "bridges", "terminal.js")).href));
    const { desktopConversationBackends } = await import(pathToFileURL(path.join(distRoot, "integrations.js")).href);
    conversationBackends = await desktopConversationBackends(url => electronSession.defaultSession?.resolveProxy?.(url));
  } catch (err) {
    console.error("[electron] failed to import dist modules:", err);
    dialog.showErrorBox(
      "Startup Error",
      `Failed to load application modules:\n\n${err.message}\n\nDist path: ${distRoot}`
    );
    app.quit();
    return;
  }

  let server;
  try {
    const credentialFile = path.join(app.getPath("userData"), "mobile-access.bin");
    const secureStorage = safeStorage.isEncryptionAvailable()
      && (process.platform !== "linux" || safeStorage.getSelectedStorageBackend() !== "basic_text");
    const remoteSecretStore = secureStorage ? {
      read() { return fs.existsSync(credentialFile) ? safeStorage.decryptString(fs.readFileSync(credentialFile)) : null; },
      write(value) {
        if (value === null) { fs.rmSync(credentialFile, { force: true }); return; }
        const temp = credentialFile + ".tmp";
        fs.writeFileSync(temp, safeStorage.encryptString(value), { mode: 0o600 });
        fs.renameSync(temp, credentialFile);
      },
    } : undefined;
    const backendWindows = new Map();
    const pluginSecretsDir = path.join(app.getPath("userData"), "plugin-secrets");
    const pluginSecretStore = secureStorage ? {
      read(key) {
        if (!/^[a-f0-9]{64}$/.test(key)) throw Error('Invalid credential key');
        const file=path.join(pluginSecretsDir,key+'.bin');
        return fs.existsSync(file)?safeStorage.decryptString(fs.readFileSync(file)):null;
      },
      write(key,value) {
        if (!/^[a-f0-9]{64}$/.test(key)) throw Error('Invalid credential key');
        fs.mkdirSync(pluginSecretsDir,{recursive:true,mode:0o700});const file=path.join(pluginSecretsDir,key+'.bin');
        if(value===null){fs.rmSync(file,{force:true});return;}
        fs.writeFileSync(file+'.tmp',safeStorage.encryptString(value),{mode:0o600});fs.renameSync(file+'.tmp',file);
      },
    } : undefined;
    const hubOptions = {
      remoteSecretStore, pluginSecretStore, revealPluginResource,
      async openBackendWorkspace(id,label) {
        if(!/^[a-f0-9]{32}$/.test(id))throw Error('Invalid backend');
        const old=backendWindows.get(id);if(old&&!old.isDestroyed()){if(old.isMinimized())old.restore();old.show();old.focus();return;}
        // Trusted local UI only, without the native file/browser/admin preload.
        const win=new BrowserWindow({width:1280,height:860,minWidth:760,minHeight:560,title:label+' · asHub',backgroundColor:nativeTheme.shouldUseDarkColors?'#272824':'#f3f0e8',webPreferences:{nodeIntegration:false,contextIsolation:true,sandbox:true}});
        backendWindows.set(id,win);win.on('closed',()=>backendWindows.delete(id));
        const url=`http://127.0.0.1:${HUB_PORT}/backend.html?connection=${id}`;
        win.webContents.on('will-navigate',(event,target)=>{if(target!==url)event.preventDefault();});
        win.webContents.setWindowOpenHandler(({url:target})=>{try{const parsed=new URL(target);if(['http:','https:'].includes(parsed.protocol)&&!['127.0.0.1','localhost','[::1]'].includes(parsed.hostname))void shell.openExternal(target);}catch{}return {action:'deny'};});
        try { await win.loadURL(url); } catch (error) { if (!win.isDestroyed()) win.destroy(); throw error; }
      },
      enableBrowserPages: browserPages.enable,
      onConversationTurnSettled: browserPages.turnSettled,
      port: HUB_PORT,
      host: "127.0.0.1",
      webRoot,
      conversationBackends,
      makeBridge: (opts) => opts.kind === "terminal" ? new TerminalBridge(opts) : new AshBridge({
        ...opts, bindBrowserPages: opts.kind === 'agent' && opts.sessionId
          ? (plugin, approve) => browserPages.bind(opts.sessionId, plugin, approve, opts.cwd) : undefined,
      }),
    };
    const hub = startHub(hubOptions);
    restartHubRef = () => {
      const recovered = startHub(hubOptions);
      server = recovered.server;
      shutdownHubRef = recovered.shutdown;
      remoteStatusRef = recovered.remoteStatus;
      remoteSettingsTargetRef = recovered.remoteSettingsTarget;
      resolveArtifactRef = recovered.resolveArtifact;
      antigravityReviewPolicyRef = recovered.antigravityReviewPolicy;
      shutdownPromise = null;
      _shuttingDown = false;
      server.on("error", err => dialog.showErrorBox("Server Error", String(err)));
      server.on("listening", () => {
        for (const win of BrowserWindow.getAllWindows()) if (!win.isDestroyed()) win.webContents.reload();
      });
    };
    server = hub.server;
    shutdownHubRef = hub.shutdown;
    remoteStatusRef = hub.remoteStatus;
    remoteSettingsTargetRef = hub.remoteSettingsTarget;
    resolveArtifactRef = hub.resolveArtifact;
    antigravityReviewPolicyRef = hub.antigravityReviewPolicy;
  } catch (err) {
    console.error("[electron] failed to start hub:", err);
    dialog.showErrorBox(
      "Startup Error",
      `Failed to start hub server:\n\n${err.message}`
    );
    app.quit();
    return;
  }

  server.on("error", (err) => {
    console.error("[electron] hub server error:", err);
    dialog.showErrorBox(
      "Server Error",
      `Hub server encountered an error:\n\n${err.message}`
    );
    app.quit();
  });

  server.on("listening", () => {
    // The 10s fallback below may have already created the window.
    // Tray actions may open the UI, so expose them only once the Hub is reachable.
    background.start();
    if (mainWindow) return;
    createWindow();
  });

  const fallbackTimeout = setTimeout(() => {
    if (!mainWindow) {
      console.warn("[electron] listening event not received after 10s, creating window anyway");
      createWindow();
    }
  }, 10000);

  const origCreate = createWindow;
  createWindow = function () {
    clearTimeout(fallbackTimeout);
    origCreate();
  };
}

const gotTheLock = app.requestSingleInstanceLock();

if (!gotTheLock) {
  app.quit();
} else {
  app.on("second-instance", () => {
    if (app.isReady()) showMainWindow();
  });

  app.whenReady().then(() => {
    require('./media-permissions.cjs').installMediaPermissions(electronSession.defaultSession, {origin:`http://127.0.0.1:${HUB_PORT}`,BrowserWindow,systemPreferences});
    // Custom menu omits Cmd+W so the renderer can intercept it for tab close.
    const isMac = process.platform === "darwin";
    if (!isDev) {
      const { createUsageReporter } = require("./usage.cjs");
      usageReporter = createUsageReporter({
        userData: app.getPath("userData"), version: app.getVersion(),
        disabled: process.env.ASHUB_USAGE_STATS === "0",
        isActive: () => {
          try { return !appIsSuspended && !!BrowserWindow.getFocusedWindow() && powerMonitor.getSystemIdleTime() < 300; }
          catch { return false; }
        },
      });
    }
    const template = [
      ...(isMac ? [{ role: "appMenu" }] : []),
      { role: "editMenu" },
      { role: "viewMenu" },
      ...(!isDev ? [{ label: "隐私 / Privacy", submenu: [
        { label: "分享安装活跃统计 / Share installation activity", type: "checkbox", checked: usageReporter.enabled,
          click(item) {
            const result = usageReporter.setEnabled(item.checked);
            item.checked = result.enabled;
            syncUsageHeaders();
            if (!result.ok) dialog.showErrorBox("无法保存设置 / Could not save preference", "请检查应用数据目录的写入权限 / Check permission to write app data");
          } },
        { label: "统计说明 / About usage statistics", click() {
          dialog.showMessageBox({ type: "info", title: "使用统计 / Usage statistics",
            message: "仅统计安装活跃情况 / Installation activity only",
            detail: "应用在前台且近期有操作时，通常每小时最多发送一次随机安装标识、应用版本及系统平台，跨北京时间日期可补报一次。不收集对话、文件内容、模型输入或 API 密钥。可在此菜单关闭，更新功能不受影响。\nWhen the app is focused and recently used, it sends a random installation ID, app version and platform at most hourly, with an extra report across a Shanghai date boundary. No conversations, files, prompts or API keys. Disabling this does not affect updates." });
        } },
      ] }] : []),
      {
        label: "Window",
        submenu: [
          { role: "minimize" },
          { role: "zoom" },
          ...(isMac ? [{ type: "separator" }, { role: "front" }] : []),
        ],
      },
    ];
    Menu.setApplicationMenu(Menu.buildFromTemplate(template));
    background = createBackgroundController({
      app, Tray, Menu, nativeImage, dialog, powerSaveBlocker,
      getWindows: () => BrowserWindow.getAllWindows(), showWindow: showMainWindow,
      openMobile: openMobileAccess, getRemoteStatus: () => remoteStatusRef(),
      isQuitting: () => _shuttingDown || _installOnQuit,
      onChange: settings => {
        for (const win of BrowserWindow.getAllWindows()) {
          if (!win.isDestroyed()) win.webContents.send('desktop:background:changed', settings);
        }
      },
    });
    app.once('will-quit', () => background.dispose());
    setupIPC();
    startServer();

    // Sync window background with system theme
    nativeTheme.on("updated", () => {
      for (const win of BrowserWindow.getAllWindows()) {
        applyWindowTheme(win, nativeTheme.shouldUseDarkColors);
      }
    });

    if (!isDev) {
      setupAutoUpdater();
      setupMirrorFeed();
      usageReporter.start();
      usageReporter.tick();
      app.on("browser-window-focus", () => usageReporter.tick());
      app.once("will-quit", () => usageReporter.stop());
      autoUpdater.checkForUpdates().catch((err) => {
        console.error("[updater] initial check failed:", err.message);
      });
    }

    // Pause / resume SSE and rendering when the system sleeps or wakes.
    powerMonitor.on("suspend", () => {
      appIsSuspended = true;
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send("app:suspend");
      }
    });
    powerMonitor.on("resume", () => {
      appIsSuspended = false;
      usageReporter?.tick();
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send("app:resume");
      }
    });
  });

  app.on("window-all-closed", () => {
    if (!background?.shouldHide()) app.quit();
  });

  // macOS: clicking the Dock icon while the main window is closed (but
  // tear-out windows keep the app alive) recreates the main window.
  app.on("activate", () => {
    if (app.isReady()) showMainWindow();
  });

  app.on("before-quit", (event) => {
    if (mainWindow) mainWindow.removeAllListeners("closed");
    if (_shuttingDown) return;
    _shuttingDown = true;
    if (!shutdownHubRef) return;
    event.preventDefault();
    prepareShutdown()
      .catch((err) => console.error("[electron] shutdown failed:", err))
      // app.quit() (not app.exit) so the normal will-quit/quit flow runs —
      // electron-updater installs the pending update there.
      .finally(() => app.quit());
  });
}
