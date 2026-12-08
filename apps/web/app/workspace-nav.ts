/** The project workspace's tabs, in reading order. «Obiettivi» joins the tabs once the roadmap is approved: before, it leads «Percorso».
 *  «Progressi» has three views (reading, experience, costs): `esperienza` and `costi` are views of that tab, with their own address. */
export type WorkspaceTab = 'percorso' | 'ripasso' | 'progressi' | 'esperienza' | 'costi' | 'obiettivi' | 'repository' | 'sessioni';

/** The address of a workspace view: `#project-<id>` for «Percorso», `#repository-<id>`, `#project-<id>-<tab>` for the others. */
export function workspaceHash(projectId: string, tab: WorkspaceTab = 'percorso'): string {
  if (tab === 'percorso') return `#project-${projectId}`;
  if (tab === 'repository') return `#repository-${projectId}`;
  return `#project-${projectId}-${tab}`;
}

/**
 * Where a project opens from the menu, from «Oggi» and from the palette: its conversation, the view `:studio` over «Percorso». A project
 * still in preparation has no conversation yet: the same address shows its preparation, and the conversation opens once the roadmap is approved.
 */
export function projectHomeHash(projectId: string): string {
  return `${workspaceHash(projectId)}:studio`;
}

/** Shows a project's tab from anywhere on the page, as a history entry (Back returns to the previous view); every hash reader follows.
 *  Away from the home page the browser navigates there with the address. */
export function openWorkspace(projectId: string, tab: WorkspaceTab = 'percorso'): void {
  const hash = workspaceHash(projectId, tab);
  if (window.location.pathname !== '/') { window.location.assign(`/${hash}`); return; }
  if (window.location.hash !== hash) window.history.pushState(null, '', `${window.location.pathname}${window.location.search}${hash}`);
  window.dispatchEvent(new HashChangeEvent('hashchange'));
}

/**
 * The full-window view open over «Percorso», as the address names it after the project: `:studio`, `:mappa`, `:nodo/<id>`; '' when the
 * address is the project page itself or another page. With it Back goes one level up and a reload opens the same view.
 */
export function workspaceScreen(projectId: string): string {
  const base = `${workspaceHash(projectId)}:`;
  return window.location.hash.startsWith(base) ? window.location.hash.slice(base.length) : '';
}

/** The address of a project's «Percorso» with a view open over it ('' for none). */
export function workspaceScreenUrl(projectId: string, screen: string): string {
  return `${window.location.pathname}${window.location.search}${workspaceHash(projectId)}${screen ? `:${screen}` : ''}`;
}

/** The views open over «Percorso» down to the project page, as the current history entry records them (see `RoadmapMap`). */
export function screenTrail(): string[] {
  const trail: unknown = (window.history.state as { mentatTrail?: unknown } | null)?.mentatTrail;
  return Array.isArray(trail) ? trail.filter((screen): screen is string => typeof screen === 'string') : [];
}
