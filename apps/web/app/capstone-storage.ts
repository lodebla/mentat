import { createContext } from 'react';
import type { MentatClient } from '@mentat/sdk';

export const CapstoneAccount = createContext<string>('');
export const capstonePrefix = 'mentat:project:';

type Project = { projectId: string };
function belongsTo(key: string, projects: readonly Project[]) {
  return projects.some(({ projectId }) => key.startsWith(`${capstonePrefix}["${projectId}",`));
}

// Login removes foreign copies without a network read. On a dashboard refresh,
// a missing project might be archived: wait for a complete list before erasing it.
export async function pruneCapstoneDrafts(accountId: string, dashboard?: { client: MentatClient; projects: readonly Project[] }) {
  try {
    const missing: string[] = [];
    for (const key of Object.keys(sessionStorage)) {
      if (!key.startsWith(capstonePrefix)) continue;
      if (!key.endsWith(`:${accountId}`)) sessionStorage.removeItem(key);
      else if (dashboard && !belongsTo(key, dashboard.projects)) missing.push(key);
    }
    if (!dashboard || !missing.length) return;
    const all = await dashboard.client.listProjects({ includeArchived: true }).catch(() => null);
    if (all) for (const key of missing) if (!belongsTo(key, all)) sessionStorage.removeItem(key);
  } catch (error) {
    if (!(error instanceof DOMException)) throw error;
  }
}
