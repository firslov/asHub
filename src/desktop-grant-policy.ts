// Host-private policy for grants embedded in legacy desktop settings. Unknown
// keys can make the whole profile inactive. Until grants have a separate store
// or an explicit validity contract, ignoring those keys could revive consent.
const configObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);

function desktopAppList(value: unknown): value is string[] {
  return Array.isArray(value) && value.length <= 100 && value.every(id => typeof id === 'string'
    && id.length <= 200 && /^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/.test(id));
}

function desktopGrantScope(config: Record<string, unknown>): string[] {
  // Match the extension's effective scope; a malformed scope cannot carry consent.
  return config.enabled === true && desktopAppList(config.allowedApps)
    && (config.captureBackend === undefined || config.captureBackend === 'legacy' || config.captureBackend === 'screencapturekit')
    && Object.keys(config).every(key => ['enabled', 'allowedApps', 'approvedApps', 'captureBackend'].includes(key))
    ? config.allowedApps : [];
}

export function saveDesktopGrantScope(config: Record<string, unknown>, previous: unknown): Record<string, unknown> {
  const { approvedApps, ...next } = config;
  // The editor can remove grants, but only explicit desktop approval can add
  // one. An omitted list leaves existing consent subject to the new scope.
  if (configObject(previous) && desktopAppList(previous.approvedApps)) {
    const oldScope = new Set(desktopGrantScope(previous));
    const newScope = new Set(desktopGrantScope(next));
    const requested = new Set(approvedApps === undefined ? previous.approvedApps : desktopAppList(approvedApps) ? approvedApps : []);
    const retained = [...new Set(previous.approvedApps)].filter(id => oldScope.has(id) && newScope.has(id) && requested.has(id));
    if (retained.length) next.approvedApps = retained;
  }
  return next;
}
