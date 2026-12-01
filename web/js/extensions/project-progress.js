// This resource has a project-dialog entry on new clients. Its existing
// declarative panel still gives older clients a working unscoped fallback.
export const projectProgressResource = 'ashub-project-progress';
export function projectProgressPanel(feature) {
  if (!feature?.pluginId || feature.scope !== 'application') return undefined;
  return feature.ui?.panels.find(panel => panel.id === 'continuation' && panel.components.length === 1 &&
    panel.components[0].type === 'resource' && panel.components[0].id === projectProgressResource);
}
