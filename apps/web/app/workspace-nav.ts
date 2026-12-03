/** The project workspace's tabs, in reading order. «Obiettivi» joins the tabs once the roadmap is approved: before, it leads «Percorso».
 *  «Progressi» has three views (reading, experience, costs): `esperienza` and `costi` are views of that tab, with their own address. */
export type WorkspaceTab = 'percorso' | 'ripasso' | 'progressi' | 'esperienza' | 'costi' | 'obiettivi' | 'repository' | 'sessioni';

/** The address of a workspace view: `#project-<id>` for «Percorso», `#repository-<id>`, `#project-<id>-<tab>` for the others. */
export function workspaceHash(projectId: string, tab: WorkspaceTab = 'percorso'): string {
  if (tab === 'percorso') return `#project-${projectId}`;
  if (tab === 'repository') return `#repository-${projectId}`;
  return `#project-${projectId}-${tab}`;
}

/** Shows a project's tab from anywhere on the page, as a history entry (Back returns to the previous view); every hash reader follows.
 *  Away from the home page the browser navigates there with the address. */
export function openWorkspace(projectId: string, tab: WorkspaceTab = 'percorso'): void {
  const hash = workspaceHash(projectId, tab);
  if (window.location.pathname !== '/') { window.location.assign(`/${hash}`); return; }
  if (window.location.hash !== hash) window.history.pushState(null, '', `${window.location.pathname}${window.location.search}${hash}`);
  window.dispatchEvent(new HashChangeEvent('hashchange'));
}
