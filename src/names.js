/**
 * This tool is to become overlook-tracker, and claude-core overlook-core. Until
 * every machine has moved, either name is understood wherever one is read back:
 * a peer's reply, a saved setting, a path. What it sends and writes stays the
 * old name, which a tracker not yet updated knows. A setting in the environment
 * may be given as OVERLOOK_TRACKER_*, which wins over CLAUDE_TRACKER_*: this
 * file is loaded before any that reads one.
 */
export const APPS = ['claude-tracker', 'overlook-tracker'];
export const CORES = ['claude-core', 'overlook-core'];

/** Whether an /api/health answer came from a tracker, by either name. */
export const isTracker = (health) => APPS.includes(health?.app);

/** A project's other name, for the owner's rank set under it; null for any other project. */
export function otherName(project) {
  for (const pair of [APPS, CORES]) if (pair.includes(project)) return pair.find((n) => n !== project);
  return null;
}

for (const [k, v] of Object.entries(process.env)) {
  if (k.startsWith('OVERLOOK_TRACKER_')) process.env[k.replace('OVERLOOK', 'CLAUDE')] = v;
}
