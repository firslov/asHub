import { openResourceDialog } from './resource-dialog.js';
import { openTab } from '../session-manager.js';
import { mountToolMenu } from './tool-menu.js';
import { registerPanel, closePanel } from '../panel-manager.js';
import { bundledFeatures, features, featureEnabled, loadFeature, featuresReady, refreshFeatures, refreshFeaturesForNavigation } from './feature-state.js';
import { panelKey } from './declarative-schema.js';
import { selectProjectProgress } from './project-progress.js';
import { mountDeclarativeUI } from './declarative-ui.js';

let initialized = false;
export function initializeFeatureUI() {
  if (initialized) return;
  initialized = true;
  mountToolMenu(document.getElementById('toolbar'));
  const contributions = new Map();
  const drafts = new Map();
  for (const feature of bundledFeatures) {
    if (!feature.panel) continue;
    registerPanel(feature.panel, {
      toggleBtnId: feature.toggle, panelId: feature.element,
      enabled: () => featureEnabled(feature.id), load: () => loadFeature(feature.id),
    });
  }
  let revealed;
  features.subscribe(snapshot => {
    for (const feature of bundledFeatures) {
      const enabled = featureEnabled(feature.id);
      const trigger = document.getElementById(feature.toggle);
      if (trigger) { trigger.hidden = !enabled; trigger.disabled = !enabled; }
      if (!enabled && feature.panel) closePanel(feature.panel);
    }
    const selection = selectProjectProgress(snapshot.features);
    if (revealed && (selection?.feature.pluginId !== revealed.plugin || selection?.resourceId !== revealed.resource)) revealed.dialog.close();
    const present = new Set();
    const menuHost = document.getElementById('prompt-toggle')?.parentElement;
    if (!menuHost) return;
    for (const feature of snapshot.features) {
      if (!feature.enabled || !feature.ui || bundledFeatures.some(builtin => builtin.id === feature.id)) continue;
      const projectResource = feature === selection?.feature ? selection.resourceId : undefined;
      const signature = JSON.stringify([feature.ui, feature.pluginId, feature.configNamespaces, feature.capabilities, projectResource]);
      present.add(feature.id);
      if (contributions.get(feature.id)?.signature === signature) continue;
      contributions.get(feature.id)?.dispose();
      try {
        const dispose = mountDeclarativeUI(feature, { menuHost, panelHost: document.querySelector('.app') || document.body, drafts, projectResource });
        contributions.set(feature.id, { signature, dispose });
      } catch { contributions.delete(feature.id); }
    }
    for (const [id, contribution] of contributions) {
      if (!present.has(id)) { contribution.dispose(); contributions.delete(id); }
    }
  });
  let revealRequest = 0;
  window.electronAPI?.onRevealPluginResource?.(async ({ plugin, resource, feature: featureId }) => {
    const request = ++revealRequest;
    revealed?.dialog.close();
    await refreshFeaturesForNavigation();
    if (request !== revealRequest) return;
    const catalog = features.snapshot().features;
    const feature = plugin && resource && catalog.find(f => f.pluginId === plugin && f.enabled);
    const panel = feature?.ui?.panels.find(p => p.components.some(c => c.type === 'resource' && c.id === resource));
    const selection = selectProjectProgress(catalog);
    if (panel && selection?.feature === feature && selection.resourceId === resource) {
      const dialog = openResourceDialog(feature, resource, panel.title, closed => {
        if (revealed?.dialog === closed) revealed = undefined;
      }, { openConversation: openTab });
      revealed = { dialog, plugin, resource };
      return;
    }
    if (panel) { contributions.get(feature.id)?.dispose(); contributions.delete(feature.id); features.emit(); }
    const key = panel && panelKey(feature.id, panel.id);
    const trigger = key && document.getElementById(key + '-toggle');
    if (!trigger) {
      const controls = featureId ? await import('../plugins-panel.js') : undefined;
      if (request !== revealRequest) return;
      const fallback = document.getElementById('plugins-toggle');
      if (!fallback?.classList.contains('active')) fallback?.click();
      controls?.focusFeatureControl(featureId);
      return;
    }
    // Remount a visible panel as well: its resource may have navigated to a form.
    closePanel(key);
    trigger.click();
  });
  window.electronAPI?.notifyDesktopReady?.();
  void featuresReady();
  document.addEventListener('ash:extensions-changed', () => { void refreshFeatures(); });
  document.addEventListener('ash:host-state-changed', event => {
    if (!event.detail?.domains || event.detail.domains.includes('extensions')) void refreshFeatures();
  });
  document.addEventListener('visibilitychange', () => { if (!document.hidden) void refreshFeatures(); });
  window.addEventListener('focus', () => { void refreshFeatures(); });
}
