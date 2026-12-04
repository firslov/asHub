const legacyId = 'ashub-project-progress';

// Registration owns placement; only the original single-resource panel is an
// implicit declaration. An absent list (old host) is distinct from an empty one.
export function selectProjectProgress(features) {
  const candidates = [];
  for (const feature of features) {
    if (!feature.enabled || feature.state !== 'active' || feature.scope !== 'application' || !feature.pluginId) continue;
    const resources = feature.projectResources;
    for (const resource of resources ?? []) {
      if (resource.placement === 'project-progress') candidates.push({ feature, resourceId: resource.id, explicit: true });
    }
    if (resources && !resources.some(r => r.id === legacyId)) continue;
    if (feature.ui?.panels.some(p => p.id === 'continuation' && p.components.length === 1 &&
      p.components[0].type === 'resource' && p.components[0].id === legacyId)) {
      candidates.push({ feature, resourceId: legacyId, explicit: false });
    }
  }
  const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;
  return candidates.sort((a, b) => Number(b.explicit) - Number(a.explicit) ||
    compare(a.feature.id, b.feature.id) || compare(a.resourceId, b.resourceId))[0];
}

// This is already a project-scoped host snapshot. Old descriptive activities
// and ordinary conversation state never authorize a workflow signal.
export function projectWorkflowCounts(project, selection) {
  let running = 0, confirmation = 0;
  if (selection && Array.isArray(project.activities)) {
    const members = new Set(project.sessionIds);
    for (const hint of project.activities) {
      const progress = hint?.progress;
      if (!progress || hint.pluginId !== selection.feature.pluginId || progress.resourceId !== selection.resourceId ||
          !members.has(hint.sessionId) || !Number.isSafeInteger(progress.running) || progress.running < 0 ||
          !Number.isSafeInteger(progress.confirmation) || progress.confirmation < 0) continue;
      running = Math.min(Number.MAX_SAFE_INTEGER, running + progress.running);
      confirmation = Math.min(Number.MAX_SAFE_INTEGER, confirmation + progress.confirmation);
    }
  }
  return { running, confirmation };
}
