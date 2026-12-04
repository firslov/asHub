import type { PluginEntry } from './plugins.js';

const brokerPackage = 'ashub-project-management';

/** Host binding, shared by session and application entries. The caller supplies
 * the installed runtime id, never an id or capability from a tool request. */
export function isProjectManagementBroker(id: string, entry: PluginEntry | undefined): boolean {
  return entry?.id === id && entry.enabled && entry.sessionEnabled && !entry.compatibilityError &&
    entry.packageName === brokerPackage && entry.manifest?.id === brokerPackage;
}
