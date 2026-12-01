import { effect as networkEffect } from "../vendor/signals-core.js";
import { networkPolicy, loadNetworkPolicy, saveNetworkPolicy } from "./network-settings.js";
import { t } from "./i18n.js";
import { toast } from "./toast.js";
import { invalidateModelCache, setModelCache, getModelCacheGeneration } from "./sse.js";

const configOverlay = document.getElementById("config-overlay");
const configToggle = document.getElementById("config-toggle");
const configClose = document.getElementById("config-close");
const configReset = document.getElementById("config-reset");

const configBodySimple = document.getElementById("config-body-simple");
const configProvider = document.getElementById("config-provider");
const configProviderDesc = document.getElementById("config-provider-desc");
const configApikey = document.getElementById("config-apikey");
const configApikeyToggle = document.getElementById("config-apikey-toggle");
const configSaveSimple = document.getElementById("config-save-simple");
const configModelField = document.getElementById("config-model-field");
const configModelInput = document.getElementById("config-model");
const configModelList = document.getElementById("config-model-list");
const configModelRefresh = document.getElementById("config-model-refresh");
const configModelHint = document.getElementById("config-model-hint");

const configBodyAdvanced = document.getElementById("config-body-advanced");
const configEditor = document.getElementById("config-editor");
const configSave = document.getElementById("config-save");
const configFormat = document.getElementById("config-format");
const configValid = document.getElementById("config-valid");
const configInvalid = document.getElementById("config-invalid");

const configModeTabs = document.getElementById("config-mode-tabs");

let panelProviderCatalog = null;
let configMode = "simple";
let originalConfig = "";
const credentialEdits = new Map();
let inferDefaultFromKey = true;
let serverConfig = "";
let panelProviderRevision = "";
let originalApiKey = "";
let simpleProviderId = "";
let configLoadGeneration = 0;
let configReady = false;
let configSaving = false;
let configSaveOwner = -1;
const configLoadState = document.getElementById("config-load-state");
const configLoadMessage = document.getElementById("config-load-message");
const configLoadRetry = document.getElementById("config-load-retry");

const setConfigReady = (ready) => {
  configReady = ready;
  // Leave the close button available while loading or recovering from failure.
  const editingLocked = !ready || (configSaving && configSaveOwner === configLoadGeneration);
  configBodySimple.inert = editingLocked || !panelProviderCatalog;
  configBodyAdvanced.inert = editingLocked;
  configModeTabs.inert = editingLocked;
  configSave.disabled = !ready || configSaving;
  configSaveSimple.disabled = !ready || configSaving || !panelProviderCatalog || !configProvider.value;
  configModeTabs.querySelectorAll(".p-seg-item").forEach(tab => { tab.disabled = tab.dataset.mode === "simple" && !panelProviderCatalog; });
  configReset.disabled = editingLocked;
};

let providerCatalog = null;
let providerCatalogPromise = null;
let providerCatalogGeneration = 0;

const invalidateProviderCatalog = () => {
  providerCatalogGeneration++;
  providerCatalog = null;
  providerCatalogPromise = null;
  configModelRefresh?.classList.remove("loading");
};
document.addEventListener("ash:models-changed", invalidateProviderCatalog);

const PROVIDER_LABELS = {
  deepseek: "DeepSeek",
  gemini: "Google Gemini",
  zhipu: "Z.AI",
  openrouter: "OpenRouter",
  "zai-coding-plan": "Z.AI Coding Plan",
};

export const providerLabel = (id) => Object.hasOwn(PROVIDER_LABELS, id) ? PROVIDER_LABELS[id] : id;

const providerEntry = (id) =>
  (panelProviderCatalog ?? providerCatalog)?.providers?.find((p) => p.name === id) ?? null;

const providerDescription = (id) => {
  const key = `provider.desc.${id}`;
  const text = t(key);
  if (text && text !== key) return text;
  const p = providerEntry(id);
  return p?.defaultModel ? `default: ${p.defaultModel}` : "";
};

export const loadProviderCatalog = async ({ force = false } = {}) => {
  if (force) invalidateProviderCatalog();
  if (providerCatalog) return providerCatalog;
  if (providerCatalogPromise) return providerCatalogPromise;

  const generation = providerCatalogGeneration;
  configModelRefresh?.classList.add("loading");
  const pending = (async () => {
    try {
      const r = await fetch("/api/models");
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const data = await r.json();
      if (generation !== providerCatalogGeneration) return loadProviderCatalog();
      if (!Array.isArray(data?.providers) || !data.providers.every(p =>
        typeof p?.name === "string" && Array.isArray(p.models) &&
        p.models.every(m => typeof m?.id === "string"))) {
        throw new Error("Invalid provider catalog");
      }
      providerCatalog = data;
      return providerCatalog;
    } catch (err) {
      if (generation !== providerCatalogGeneration) return loadProviderCatalog();
      console.error("[providers] catalog fetch failed:", err);
      if (configModelHint) configModelHint.textContent = t("model.load.failed");
      return null;
    }
  })().finally(() => {
    if (providerCatalogPromise === pending) {
      configModelRefresh?.classList.remove("loading");
      providerCatalogPromise = null;
    }
  });
  providerCatalogPromise = pending;
  return pending;
};

const populateProviderSelect = () => {
  if (!configProvider || !panelProviderCatalog) return;
  const ids = (panelProviderCatalog.providers ?? []).map((p) => p.name);
  const current = configProvider.value;
  configProvider.replaceChildren(...ids.map(id => {
    const option = document.createElement("option");
    option.value = id;
    option.textContent = providerLabel(id);
    return option;
  }));
  configProvider.value = current && ids.includes(current) ? current : ids[0] ?? "";
};

const renderModelDatalist = (providerId) => {
  if (!configModelList) return;
  const entry = providerEntry(providerId);
  const models = entry?.models ?? [];
  configModelList.replaceChildren(...models.map(m => {
    const option = document.createElement("option");
    option.value = m.id;
    return option;
  }));
};

// Keep explicit JSON settings separate from pending credential edits. Reverting
// an input then restores the original entry, including whether it existed.
const providerDraft = () => {
  const config = JSON.parse(originalConfig || "{}");
  for (const [id, key] of credentialEdits) {
    config.providers ??= {};
    const provider = { ...config.providers[id] };
    if (key) {
      provider.apiKey = key;
      if (inferDefaultFromKey && !config.defaultProvider) config.defaultProvider = id;
    } else {
      delete provider.apiKey;
    }
    config.providers = { ...config.providers, [id]: provider };
  }
  return config;
};

const buildConfig = (providerId = configProvider.value) => {
  if (!providerId) return null;
  const apiKey = _revealedApiKey && configApikey.value === _revealedApiKey
    ? _maskedApiKey : configApikey.value.trim();
  const base = JSON.parse(originalConfig || "{}");
  if (apiKey === (base.providers?.[providerId]?.apiKey ?? "")) credentialEdits.delete(providerId);
  else credentialEdits.set(providerId, apiKey);
  return providerDraft();
};

// Preserve undo for simple-form edits when someone changes a different
// provider or an unrelated field in the JSON editor.
const acceptAdvancedDraft = (edited) => {
  const preview = providerDraft();
  if (JSON.stringify(preview) === JSON.stringify(edited)) return;
  const previous = JSON.parse(originalConfig || "{}");
  const base = JSON.parse(JSON.stringify(edited));
  const defaultEdited = base.defaultProvider !== preview.defaultProvider;
  // Capture where the default came from before reconciling removed or edited keys.
  const inferredDefault = !defaultEdited && !previous.defaultProvider && credentialEdits.has(preview.defaultProvider);
  if (defaultEdited) inferDefaultFromKey = Boolean(base.defaultProvider);
  for (const id of credentialEdits.keys()) {
    const provider = base.providers?.[id];
    if (!provider || typeof provider !== "object" || Array.isArray(provider)) {
      credentialEdits.delete(id);
      continue;
    }
    const prior = previous.providers?.[id];
    if (provider.apiKey !== preview.providers?.[id]?.apiKey) {
      if (typeof provider.apiKey !== "string" || !provider.apiKey || provider.apiKey === prior?.apiKey) {
        credentialEdits.delete(id);
        continue;
      }
      // A replacement is still an edit to the same credential. Keep its order
      // and allow undo without making the preview's default permanent.
      credentialEdits.set(id, provider.apiKey);
    }
    if (Object.hasOwn(prior ?? {}, "apiKey")) provider.apiKey = prior.apiKey;
    else delete provider.apiKey;
    if (!Object.hasOwn(previous.providers ?? {}, id) && !Object.keys(provider).length) delete base.providers[id];
  }
  if (inferredDefault) {
    if (Object.hasOwn(previous, "defaultProvider")) base.defaultProvider = previous.defaultProvider;
    else delete base.defaultProvider;
  }
  if (credentialEdits.size && base.providers && !Object.keys(base.providers).length && !Object.hasOwn(previous, "providers")) delete base.providers;
  originalConfig = JSON.stringify(base, null, 2);
};

const parseConfigToSimple = (config) => {
  const knownIds = (panelProviderCatalog?.providers ?? []).map(p => p.name);
  const fallback = knownIds[0] ?? "";

  if (!config || typeof config !== "object" || Object.keys(config).length === 0) {
    configProvider.value = fallback;
    configApikey.value = "";
    simpleProviderId = configProvider.value;
    originalApiKey = "";
    return;
  }

  const dp = config.defaultProvider;
  let detectedProvider = null;
  let detectedApiKey = "";

  if (dp && knownIds.includes(dp)) {
    detectedProvider = dp;
  } else if (config.providers && typeof config.providers === "object") {
    for (const key of Object.keys(config.providers)) {
      if (knownIds.includes(key)) { detectedProvider = key; break; }
    }
  }

  if (detectedProvider) {
    configProvider.value = detectedProvider;
    if (config.providers && config.providers[detectedProvider]) {
      const p = config.providers[detectedProvider];
      if (typeof p.apiKey === "string") {
        detectedApiKey = p.apiKey;
      }
    }
  } else {
    configProvider.value = fallback;
  }

  configApikey.value = detectedApiKey;
  simpleProviderId = configProvider.value;
  originalApiKey = storedApiKey(simpleProviderId);
};

const updateProviderDesc = () => {
  if (!configProviderDesc) return;
  configProviderDesc.textContent = providerDescription(configProvider.value);
};

const updateModelField = () => {
  // Model catalog is managed automatically by each provider backend.
  // No manual model selection is needed in the settings panel.
  if (configModelField) configModelField.hidden = true;
};

const validateJson = () => {
  const val = configEditor.value;
  try {
    const parsed = JSON.parse(val);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Expected settings object");
    configValid.hidden = false;
    configInvalid.hidden = true;
    configEditor.classList.remove("config-error");
    return true;
  } catch {
    configValid.hidden = true;
    configInvalid.hidden = false;
    configEditor.classList.add("config-error");
    return false;
  }
};

const switchConfigMode = (mode) => {
  if (mode === "simple" && !panelProviderCatalog) mode = "advanced";
  // An incomplete advanced draft cannot be represented by the simple form.
  // Keep it visible until corrected; initial/retry loads already supply a valid object.
  if (configReady && configMode === "advanced" && mode === "simple" && !validateJson()) {
    configEditor.focus();
    return;
  }
  resetApiKeyReveal();
  configMode = mode;

  configModeTabs.querySelectorAll(".p-seg-item").forEach((tab) => {
    tab.classList.toggle("active", tab.dataset.mode === mode);
  });

  if (mode === "simple") {
    configBodySimple.removeAttribute("hidden");
    configBodyAdvanced.setAttribute("hidden", "");
    const edited = JSON.parse(configEditor.value || "{}");
    acceptAdvancedDraft(edited);
    parseConfigToSimple(providerDraft());
    updateProviderDesc();
    updateModelField();
    setConfigReady(configReady);
  } else {
    configBodySimple.setAttribute("hidden", "");
    configBodyAdvanced.removeAttribute("hidden");
    const config = panelProviderCatalog ? buildConfig() : null;
    configEditor.value = config
      ? JSON.stringify(config, null, 2)
      : originalConfig || "{}";
    validateJson();
    configEditor.focus();
  }
};

let apiKeyVisible = false;
let apiKeyRequest = 0;
let _maskedApiKey = "";
let _revealedApiKey = "";
configApikey?.addEventListener("input", () => {
  apiKeyRequest++;
  _revealedApiKey = "";
});
configApikeyToggle?.addEventListener("click", async () => {
  const request = ++apiKeyRequest;
  apiKeyVisible = !apiKeyVisible;
  configApikey.type = apiKeyVisible ? "text" : "password";
  configApikeyToggle.classList.toggle("showing", apiKeyVisible);
  if (apiKeyVisible) {
    // GET /api/config masks API keys by design — fetch the real value on
    // demand so the "show" button actually reveals it.
    _maskedApiKey = configApikey.value;
    const providerId = configProvider.value;
    if (providerId && originalApiKey && configApikey.value === originalApiKey) {
      try {
        const r = await fetch(`/api/config/apikey?provider=${encodeURIComponent(providerId)}`);
        if (r.ok) {
          const data = await r.json();
          if (typeof data.apiKey === "string" && data.apiKey && apiKeyVisible && request === apiKeyRequest && configProvider.value === providerId) {
            _revealedApiKey = data.apiKey;
            configApikey.value = data.apiKey;
          }
        }
      } catch { /* keep masked */ }
    }
  } else {
    // Restore the masked placeholder so the real key doesn't linger in the
    // DOM after hiding — but only if the user didn't edit the revealed key.
    if (_revealedApiKey && configApikey.value === _revealedApiKey) {
      configApikey.value = _maskedApiKey;
    }
    _revealedApiKey = "";
  }
});

// Only server placeholders may be revealed. Draft values must never trigger
// a read that could restore an older credential over an edit or deletion.
const storedApiKey = (id) => {
  try {
    const key = JSON.parse(serverConfig || "{}").providers?.[id]?.apiKey;
    return typeof key === "string" ? key : "";
  } catch { return ""; }
};
const resetApiKeyReveal = () => {
  ++apiKeyRequest;
  apiKeyVisible = false;
  if (_revealedApiKey && configApikey.value === _revealedApiKey) configApikey.value = _maskedApiKey;
  _maskedApiKey = "";
  _revealedApiKey = "";
  configApikey.type = "password";
  configApikeyToggle?.classList.remove("showing");
};

configProvider?.addEventListener("change", () => {
  resetApiKeyReveal();
  // The select has already changed, but the input still belongs to the
  // previous provider. Merge it into the draft before showing the next one.
  const draft = buildConfig(simpleProviderId);
  simpleProviderId = configProvider.value;
  const key = draft?.providers?.[simpleProviderId]?.apiKey;
  configApikey.value = typeof key === "string" ? key : "";
  originalApiKey = storedApiKey(simpleProviderId);
  updateProviderDesc();
  updateModelField();
  setConfigReady(configReady);
});

let configOpener = null;
export const setConfigOpen = async (on) => {
  const wasOpen = !configOverlay.hidden;
  // Like other drawers, publish the layout state directly on the shell.
  document.querySelector('.app')?.classList.toggle('config-open', on);
  if (on && !wasOpen) {
    const active = document.activeElement;
    configOpener = active && active !== document.body && !configOverlay.contains(active) ? active : configToggle;
  }
  credentialEdits.clear();
  inferDefaultFromKey = true;
  const generation = ++configLoadGeneration;
  setConfigReady(false);
  resetApiKeyReveal();
  if (on) {
    panelProviderCatalog = null;
    configOverlay.removeAttribute("hidden");
    configToggle?.classList.add("active");
    if (!wasOpen) configClose?.focus();

    configLoadState.hidden = false;
    configLoadMessage.textContent = t("loading");
    configLoadRetry.hidden = true;
    const catalog = await loadProviderCatalog();
    if (generation !== configLoadGeneration) return;
    panelProviderCatalog = catalog;
    populateProviderSelect();

    let rawConfig, revision;
    try {
      const r = await fetch("/api/config");
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      revision = r.headers?.get("X-asHub-Provider-Revision") || "";
      rawConfig = await r.json();
      if (!rawConfig || typeof rawConfig !== "object" || Array.isArray(rawConfig)) {
        throw new Error("Invalid configuration");
      }
    } catch {
      if (generation !== configLoadGeneration) return;
      configLoadMessage.textContent = t("config.load.failed");
      configLoadRetry.hidden = false;
      return;
    }
    if (generation !== configLoadGeneration) return;
    originalConfig = JSON.stringify(rawConfig, null, 2);
    panelProviderRevision = revision;
    serverConfig = originalConfig;
    configEditor.value = originalConfig;

    switchConfigMode("simple");
    setConfigReady(true);
    configLoadState.hidden = !!catalog;
    if (!catalog) {
      configLoadMessage.textContent = t("config.catalog.failed");
      configLoadRetry.hidden = false;
    }

    // Default working directory
    const cwdInput = document.getElementById("config-default-cwd");
    if (cwdInput) {
      try { cwdInput.value = localStorage.getItem("ash.default-cwd") ?? ""; } catch {}
    }

    // Display scale
    const scaleSelect = document.getElementById("config-scale");
    if (scaleSelect) {
      try {
        const saved = localStorage.getItem("ash.scale") ?? "1";
        if (scaleSelect.querySelector(`option[value="${saved}"]`)) scaleSelect.value = saved;
      } catch {}
    }
  } else {
    const active = document.activeElement;
    const returnFocus = wasOpen && (!active || active === document.body || configOverlay.contains(active));
    configOverlay.setAttribute("hidden", "");
    configToggle?.classList.remove("active");
    const opener = configOpener;
    configOpener = null;
    if (returnFocus) {
      if (opener?.isConnected) opener.focus();
      if (document.activeElement !== opener) configToggle?.focus();
    }
  }
};

configLoadRetry?.addEventListener("click", async () => {
  if (!configReady) return setConfigOpen(true);
  // Catalog-only retry must not replace the editable advanced draft.
  const generation = configLoadGeneration;
  configLoadRetry.disabled = true;
  try {
    const catalog = await loadProviderCatalog({ force: true });
    if (generation !== configLoadGeneration || !catalog) return;
    panelProviderCatalog = catalog;
    populateProviderSelect();
    setConfigReady(configReady);
    configLoadState.hidden = true;
  } finally { configLoadRetry.disabled = false; }
});

configModeTabs?.addEventListener("click", (ev) => {
  if (!configReady) return;
  const tab = ev.target.closest(".p-seg-item");
  if (!tab || tab.dataset.mode === configMode) return;
  switchConfigMode(tab.dataset.mode);
});

configEditor?.addEventListener("input", () => { resetApiKeyReveal(); validateJson(); });

configEditor?.addEventListener("keydown", (ev) => {
  if (ev.key === "Tab") {
    ev.preventDefault();
    const start = configEditor.selectionStart;
    const end = configEditor.selectionEnd;
    configEditor.value = configEditor.value.substring(0, start) + "  " + configEditor.value.substring(end);
    configEditor.selectionStart = configEditor.selectionEnd = start + 2;
  }
  if (ev.key === "s" && (ev.metaKey || ev.ctrlKey)) {
    ev.preventDefault();
    configSave?.click();
  }
});

let doSave = async (jsonStr, revision = "") => {
  try {
    const r = await fetch("/api/config", {
      method: "PUT",
      headers: { "Content-Type": "application/json", ...(revision ? { "X-asHub-Provider-Revision": revision } : {}) },
      body: jsonStr,
    });
    if (!r.ok) throw new Error(await r.text());
    const generation = invalidateModelCache();
    // Broadcast so other model-catalog consumers (subagent-panel.js keeps
    // its own copy — sse.js exposes no getter) can drop their caches too.
    document.dispatchEvent(new CustomEvent("ash:models-changed"));
    // OpenRouter fetches models asynchronously after re-registration.
    // Poll for up to 12 seconds, then cache whatever is available.
    let attempts = 0;
    const pollModels = async () => {
      if (generation !== getModelCacheGeneration()) return;
      if (attempts++ > 12) {
        // Final fetch to pick up current state
        try {
          const r = await fetch("/api/models");
          if (r.ok) setModelCache(await r.json(), generation);
        } catch { /* ignore */ }
        return;
      }
      try {
        const r = await fetch("/api/models");
        if (!r.ok) return;
        const data = await r.json();
        if (generation !== getModelCacheGeneration()) return;
        const hasOpenRouter = (data.providers || []).some((p) => p.name === "openrouter" && (p.models?.length || 0) > 1);
        if (hasOpenRouter && setModelCache(data, generation)) return;
      } catch { /* ignore */ }
      setTimeout(pollModels, 1000);
    };
    setTimeout(pollModels, 1500);
    toast(t("config.save.done"), { type: "success" });
    // Surface the risky state after every settings save.
    if (autoApproveToggle?.checked) {
      toast(t("permission.auto_approve.on"), { type: "info" });
    }
    return true;
  } catch (e) {
    toast(t("config.save.failed", { msg: e.message ?? e }), { type: "error" });
    return false;
  }
};

// Minimal save for the first-run onboarding: merge provider + apiKey into
// the current server config (GET then merged PUT), leaving other fields —
// and other providers' settings — untouched.
export const saveProviderApiKey = async (providerId, apiKey) => {
  let existing, revision;
  try {
    const r = await fetch("/api/config");
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    revision = r.headers?.get("X-asHub-Provider-Revision") || "";
    existing = await r.json();
  } catch (e) {
    toast(t("config.save.failed", { msg: e.message ?? e }), { type: "error" });
    return false;
  }
  if (!existing || typeof existing !== "object") existing = {};
  const prev =
    existing.providers && typeof existing.providers[providerId] === "object"
      ? existing.providers[providerId]
      : {};
  const config = {
    ...existing,
    providers: {
      ...(existing.providers ?? {}),
      [providerId]: { ...prev, apiKey },
    },
    defaultProvider: existing.defaultProvider || providerId,
  };
  return doSave(JSON.stringify(config, null, 2) + "\n", revision);
};

// A save belongs to the opening that started it. Its eventual completion
// must not replace or close a later draft (including onboarding saves).
const savePanelConfig = async (jsonStr) => {
  if (!configReady || configSaving) return false;
  const owner = configLoadGeneration;
  configSaveOwner = owner;
  configSaving = true;
  setConfigReady(configReady);
  try {
    const ok = await doSave(jsonStr, panelProviderRevision);
    if (ok && owner === configLoadGeneration) {
      originalConfig = jsonStr;
      setConfigOpen(false);
    }
    return ok;
  } finally {
    configSaving = false;
    setConfigReady(configReady);
  }
};

configSave?.addEventListener("click", async () => {
  if (!configReady || configSaving) return;
  if (!validateJson()) return;
  await savePanelConfig(configEditor.value);
});

configSaveSimple?.addEventListener("click", async () => {
  if (!configReady || configSaving || !panelProviderCatalog) return;
  const config = buildConfig();
  if (!config) { toast(t("config.provider.required"), { type: "error" }); return; }

  // Save default working directory
  const cwdInput = document.getElementById("config-default-cwd");
  if (cwdInput) {
    const val = cwdInput.value.trim();
    try {
      if (val) localStorage.setItem("ash.default-cwd", val);
      else localStorage.removeItem("ash.default-cwd");
    } catch {}
  }

  // Save display scale
  const scaleSelect = document.getElementById("config-scale");
  if (scaleSelect) {
    try { localStorage.setItem("ash.scale", scaleSelect.value); } catch {}
    applyScale(scaleSelect.value);
  }

  await savePanelConfig(JSON.stringify(config, null, 2) + "\n");
});

configFormat?.addEventListener("click", () => {
  try {
    const parsed = JSON.parse(configEditor.value);
    configEditor.value = JSON.stringify(parsed, null, 2);
    validateJson();
  } catch {}
});

configReset?.addEventListener("click", () => {
  if (!configReady) return;
  credentialEdits.clear();
  inferDefaultFromKey = true;
  resetApiKeyReveal();
  if (configMode === "advanced") {
    configEditor.value = serverConfig;
    originalConfig = serverConfig;
    validateJson();
  } else {
    originalConfig = serverConfig;
    configEditor.value = serverConfig;
    parseConfigToSimple(JSON.parse(serverConfig || "{}"));
    updateProviderDesc();
  }
});

configClose?.addEventListener("click", () => setConfigOpen(false));

configModelRefresh?.addEventListener("click", async () => {
  const generation = configLoadGeneration;
  const catalog = await loadProviderCatalog({ force: true });
  if (generation !== configLoadGeneration || !catalog) return;
  panelProviderCatalog = catalog;
  populateProviderSelect();
  updateModelField();
});

document.addEventListener("langchange", () => {
  updateNotifyLabels();
  if (autoApproveArmed && autoApproveToggleLabel) {
    autoApproveToggleLabel.textContent = t("permission.auto_approve.confirm");
  }
  if (autoApproveRiskEl && !autoApproveRiskEl.hidden) {
    autoApproveRiskEl.textContent = t("permission.auto_approve.risk");
  }
  if (configOverlay && !configOverlay.hasAttribute("hidden")) {
    updateProviderDesc();
    if (configModelHint && !configModelField?.hidden) {
      configModelHint.textContent = t("model.hint");
    }
  }
});

// Directory picker for default cwd
document.getElementById("config-cwd-pick")?.addEventListener("click", async () => {
  const input = document.getElementById("config-default-cwd");
  if (!input) return;
  try {
    if (window.electronAPI?.pickDirectory) {
      const result = await window.electronAPI.pickDirectory();
      if (result?.cwd) input.value = result.cwd;
    }
  } catch {}
});

// Display scale — applied at boot by client.js (this module is lazy-loaded)
// and re-applied here on settings save.
const applyScale = (val) => {
  const scale = parseFloat(val) || 1;
  document.documentElement.style.fontSize = `${scale * 100}%`;
};

import { registerPanel } from './panel-manager.js';
// Auto-approve toggle — load when config panel opens
const autoApproveToggle = document.getElementById("config-auto-approve");
const autoApproveToggleLabel = autoApproveToggle
  ?.closest(".config-toggle")
  ?.querySelector(".config-toggle-label");

let autoApproveSeq = 0;
let autoApproveSaving = false;
let autoApproveConfirmed = null;
const loadAutoApprove = async () => {
  if (autoApproveSaving) return;
  const request = ++autoApproveSeq;
  try {
    const r = await fetch("/api/settings/auto-approve");
    if (r.ok) {
      const { autoApprove } = await r.json();
      if (request !== autoApproveSeq || autoApproveSaving) return;
      autoApproveConfirmed = !!autoApprove;
      if (autoApproveToggle) autoApproveToggle.checked = autoApproveConfirmed;
    }
  } catch {}
};

const putAutoApprove = async (on) => {
  if (autoApproveSaving) return;
  ++autoApproveSeq;
  autoApproveSaving = true;
  if (autoApproveToggle) autoApproveToggle.disabled = true;
  const fail = (msg, detail) => {
    // Revert the optimistic toggle — the setting was not persisted.
    if (autoApproveToggle) autoApproveToggle.checked = autoApproveConfirmed ?? !on;
    toast(t("config.save.failed", { msg }), { type: "error", detail });
  };
  try {
    const r = await fetch("/api/settings/auto-approve", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ autoApprove: on }),
    });
    if (!r.ok) {
      const text = await r.text();
      fail(`HTTP ${r.status}`, text || undefined);
      return;
    }
    autoApproveConfirmed = on;
    if (autoApproveToggle) autoApproveToggle.checked = on;
    if (on) toast(t("permission.auto_approve.on"), { type: "info" });
  } catch (e) {
    fail(String(e?.message ?? e));
  } finally {
    autoApproveSaving = false;
    if (autoApproveToggle) autoApproveToggle.disabled = false;
  }
};

// Risk note shown next to the confirm copy while arming auto-approve.
let autoApproveRiskEl = null;
const ensureAutoApproveRisk = () => {
  if (autoApproveRiskEl) return autoApproveRiskEl;
  const field = autoApproveToggle?.closest(".config-field");
  if (!field) return null;
  autoApproveRiskEl = document.createElement("span");
  autoApproveRiskEl.className = "config-hint";
  autoApproveRiskEl.style.color = "var(--warning)";
  autoApproveRiskEl.textContent = t("permission.auto_approve.risk");
  autoApproveRiskEl.hidden = true;
  field.appendChild(autoApproveRiskEl);
  return autoApproveRiskEl;
};

// Two-step confirm for enabling auto-approve: first click only arms a
// ~3s confirm window (state unchanged); a second click within it really
// enables + PUTs.  Disabling needs no confirmation.
let autoApproveArmed = false;
let autoApproveConfirmTimer = null;

const disarmAutoApprove = () => {
  autoApproveArmed = false;
  if (autoApproveConfirmTimer) {
    clearTimeout(autoApproveConfirmTimer);
    autoApproveConfirmTimer = null;
  }
  if (autoApproveToggleLabel) {
    autoApproveToggleLabel.textContent = t("permission.auto_approve_desc");
    autoApproveToggleLabel.classList.remove("armed");
  }
  if (autoApproveRiskEl) autoApproveRiskEl.hidden = true;
};

autoApproveToggle?.addEventListener("change", async () => {
  if (!autoApproveToggle.checked) {
    disarmAutoApprove();
    await putAutoApprove(false);
    return;
  }
  if (!autoApproveArmed) {
    // First click: revert the checkbox and arm the confirm window.
    autoApproveToggle.checked = false;
    autoApproveArmed = true;
    if (autoApproveToggleLabel) {
      autoApproveToggleLabel.textContent = t("permission.auto_approve.confirm");
      autoApproveToggleLabel.classList.add("armed");
    }
    const risk = ensureAutoApproveRisk();
    if (risk) {
      risk.textContent = t("permission.auto_approve.risk");
      risk.hidden = false;
    }
    autoApproveConfirmTimer = setTimeout(disarmAutoApprove, 3000);
    return;
  }
  disarmAutoApprove();
  await putAutoApprove(true);
});

// ── System notification toggle (dynamically injected) ────────────
// Mirrors the auto-approve row's class structure; hidden entirely when
// the Notification API is unavailable.  State in localStorage
// "ash.notify" ("1" = on, default off).
const NOTIFY_LS_KEY = "ash.notify";
const notifySupported = typeof Notification !== "undefined";
let notifyToggleEl = null;
let notifyLabelEl = null;
let notifyToggleLabelEl = null;

const updateNotifyLabels = () => {
  if (notifyLabelEl) notifyLabelEl.textContent = t("notify.settings");
  if (notifyToggleLabelEl) notifyToggleLabelEl.textContent = t("notify.settings.desc");
};

const createNotifyField = () => {
  if (!notifySupported || !autoApproveToggle) return;
  const anchor = autoApproveToggle.closest(".config-field");
  if (!anchor?.parentNode) return;

  const field = document.createElement("div");
  field.className = "config-field";

  notifyLabelEl = document.createElement("label");
  notifyLabelEl.className = "config-label";
  notifyLabelEl.htmlFor = "config-notify";

  const wrap = document.createElement("div");
  wrap.className = "config-toggle-wrap";
  const toggle = document.createElement("label");
  toggle.className = "config-toggle";
  notifyToggleEl = document.createElement("input");
  notifyToggleEl.type = "checkbox";
  notifyToggleEl.id = "config-notify";
  const slider = document.createElement("span");
  slider.className = "config-toggle-slider";
  notifyToggleLabelEl = document.createElement("span");
  notifyToggleLabelEl.className = "config-toggle-label";
  toggle.append(notifyToggleEl, slider, notifyToggleLabelEl);
  wrap.appendChild(toggle);

  field.append(notifyLabelEl, wrap);
  anchor.after(field);
  updateNotifyLabels();

  try { notifyToggleEl.checked = localStorage.getItem(NOTIFY_LS_KEY) === "1"; } catch {}
  // Permission revoked since it was stored — reflect the real state.
  if (notifyToggleEl.checked && Notification.permission !== "granted") {
    notifyToggleEl.checked = false;
    try { localStorage.setItem(NOTIFY_LS_KEY, "0"); } catch {}
  }

  notifyToggleEl.addEventListener("change", async () => {
    if (!notifyToggleEl.checked) {
      try { localStorage.setItem(NOTIFY_LS_KEY, "0"); } catch {}
      return;
    }
    try {
      const perm = Notification.permission === "granted"
        ? "granted"
        : await Notification.requestPermission();
      if (perm === "granted") {
        try { localStorage.setItem(NOTIFY_LS_KEY, "1"); } catch {}
      } else {
        notifyToggleEl.checked = false;
        try { localStorage.setItem(NOTIFY_LS_KEY, "0"); } catch {}
        toast(t("notify.denied"), { type: "error" });
      }
    } catch {
      notifyToggleEl.checked = false;
      try { localStorage.setItem(NOTIFY_LS_KEY, "0"); } catch {}
    }
  });
};

createNotifyField();

registerPanel('config', { toggleBtnId: 'config-toggle', panelId: 'config-overlay', open: () => { setConfigOpen(true).then(loadAutoApprove); void loadNetworkPolicy(); }, close: () => setConfigOpen(false) });

// Network preferences save immediately, like the other system toggles.
const proxyToggle = document.getElementById("config-network-proxy");
let proxySaving = false;
networkEffect(() => {
  const policy = networkPolicy.value;
  if (proxyToggle && policy && !proxySaving) { proxyToggle.checked = policy.proxyEnabled; proxyToggle.disabled = false; }
});
proxyToggle?.addEventListener("change", async () => {
  if (proxySaving) return;
  proxySaving = true; proxyToggle.disabled = true;
  try { await saveNetworkPolicy(proxyToggle.checked); }
  catch (e) { toast(t("network.failed"), { type: "error", detail: String(e) }); }
  finally { proxySaving = false; proxyToggle.checked = networkPolicy.peek()?.proxyEnabled ?? true; proxyToggle.disabled = false; }
});
