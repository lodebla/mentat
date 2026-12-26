'use client';

import { useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { CommandPalette, type PaletteNode } from './command-palette';
import { Icon } from './icons';
import { ThemeSwitch, type ThemeChoice } from './theme-switch';
import { projectHomeHash } from './workspace-nav';
import { BrowserTimeZoneSaved, saveBrowserTimeZone } from './time-zone-settings';

export interface ShellProject {
  readonly projectId: string;
  readonly topic: string;
  readonly status: string;
}

export interface ShellAccount {
  readonly email: string;
  readonly isAdmin: boolean;
  readonly isTestAccount: boolean;
  /** TZ: the account's time zone; null until the browser's is saved at first access or the learner chooses one in the profile. */
  readonly timeZone: string | null;
}

/** The dashboard announces its live project list, so the sidebar follows creations and archivings without a reload. */
export const PROJECTS_EVENT = 'mentat:projects';
/** The dashboard announces the project in view, so the sidebar marks it. */
export const CURRENT_PROJECT_EVENT = 'mentat:current-project';
/** The dashboard announces the nodes of the project in view, so the command palette can open them. */
export const CURRENT_NODES_EVENT = 'mentat:current-nodes';

/** The last announcement of each kind: React runs the dashboard's effects before the shell's, so the shell reads what it missed on mount. */
const latest: { projects?: readonly ShellProject[]; currentProjectId?: string | null; nodes?: readonly PaletteNode[] } = {};

export function announceProjects(projects: readonly ShellProject[]): void {
  latest.projects = projects;
  window.dispatchEvent(new CustomEvent<readonly ShellProject[]>(PROJECTS_EVENT, { detail: projects }));
}

export function announceCurrentProject(projectId: string | null): void {
  latest.currentProjectId = projectId;
  window.dispatchEvent(new CustomEvent<string | null>(CURRENT_PROJECT_EVENT, { detail: projectId }));
}

export function announceCurrentNodes(nodes: readonly PaletteNode[]): void {
  latest.nodes = nodes;
  window.dispatchEvent(new CustomEvent<readonly PaletteNode[]>(CURRENT_NODES_EVENT, { detail: nodes }));
}

/** The conversation covers the title bar on a phone: its own menu button opens the navigation through here. */
const OPEN_NAVIGATION_EVENT = 'mentat:open-navigation';

export function openNavigation(): void {
  window.dispatchEvent(new Event(OPEN_NAVIGATION_EVENT));
}

// Said only while it matters: a created project is the normal case, and «pronto» beside one still to prepare contradicted its page.
const STATUS_LABEL: Record<string, string> = { creating: 'in creazione', failed: 'creazione non riuscita' };

export function AppShell({ account, projects: initialProjects, theme, children }: {
  account: ShellAccount;
  projects: readonly ShellProject[];
  theme: ThemeChoice;
  children: React.ReactNode;
}) {
  const pathname = usePathname();
  // On the dashboard the native hashchange drives the workspace. Elsewhere keep the shell across the route change.
  const ProjectLink = pathname === '/' ? 'a' : Link;
  const [projects, setProjects] = useState(initialProjects);
  // Projects arrive newest first. Count backwards so adding a namesake leaves the others' numbers alone.
  const namedProjects = useMemo(() => {
    const counts = new Map<string, number>();
    for (const { topic } of projects) counts.set(topic, (counts.get(topic) ?? 0) + 1);
    if (counts.size === projects.length) return projects;
    const ordinals = new Map<string, number>();
    return projects.map((project) => {
      const total = counts.get(project.topic)!;
      if (total === 1) return project;
      const ordinal = ordinals.get(project.topic) ?? total;
      ordinals.set(project.topic, ordinal - 1);
      return { ...project, topic: `${ordinal} · ${project.topic}` };
    });
  }, [projects]);
  const [currentProjectId, setCurrentProjectId] = useState<string | null>(null);
  const [navOpen, setNavOpen] = useState(false);
  const [nodes, setNodes] = useState<readonly PaletteNode[]>([]);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [shortcut, setShortcut] = useState('Ctrl K');
  // Read after hydration: the server cannot know the platform. Apple keyboards say ⌘K.
  useEffect(() => { if (/Mac|iPhone|iPad/.test(navigator.platform)) setShortcut('⌘K'); }, []);
  // TZ: an account without a time zone takes the browser's, once and without asking (`saveBrowserTimeZone`). Sent while the shell first
  // renders in the browser, before any child's effect, and handed to the page: what reads the plan at load waits for it.
  const [zoneSaved] = useState(() => (account.timeZone === null && typeof window !== 'undefined' ? saveBrowserTimeZone() : Promise.resolve()));

  useEffect(() => {
    const onProjects = (event: Event) => setProjects((event as CustomEvent<readonly ShellProject[]>).detail);
    const onCurrent = (event: Event) => setCurrentProjectId((event as CustomEvent<string | null>).detail);
    const onNodes = (event: Event) => setNodes((event as CustomEvent<readonly PaletteNode[]>).detail);
    // Ctrl+K / ⌘K opens the palette from anywhere, as in every editor.
    const onKey = (event: KeyboardEvent) => {
      if (event.key.toLowerCase() === 'k' && (event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey) {
        event.preventDefault();
        setPaletteOpen((open) => !open);
      }
    };
    const onOpenNavigation = () => setNavOpen(true);
    window.addEventListener(PROJECTS_EVENT, onProjects);
    window.addEventListener(OPEN_NAVIGATION_EVENT, onOpenNavigation);
    window.addEventListener(CURRENT_PROJECT_EVENT, onCurrent);
    window.addEventListener(CURRENT_NODES_EVENT, onNodes);
    window.addEventListener('keydown', onKey);
    if (latest.projects) setProjects(latest.projects);
    if (latest.currentProjectId !== undefined) setCurrentProjectId(latest.currentProjectId);
    if (latest.nodes) setNodes(latest.nodes);
    return () => {
      window.removeEventListener(PROJECTS_EVENT, onProjects);
      window.removeEventListener(OPEN_NAVIGATION_EVENT, onOpenNavigation);
      window.removeEventListener(CURRENT_PROJECT_EVENT, onCurrent);
      window.removeEventListener(CURRENT_NODES_EVENT, onNodes);
      window.removeEventListener('keydown', onKey);
    };
  }, []);

  const current = (path: string) => (pathname === path ? 'page' : undefined);
  const close = () => setNavOpen(false);

  return (
    <div className="shell" data-nav-open={navOpen || undefined}>
      <header className="titlebar">
        <button type="button" className="icon-button nav-toggle" data-testid="nav-toggle" aria-expanded={navOpen} aria-controls="shell-sidebar"
          aria-label={navOpen ? 'Chiudi il menu' : 'Apri il menu'} onClick={() => setNavOpen((open) => !open)}>
          <Icon name="menu" />
        </button>
        <a className="wordmark" href="/" data-testid="titlebar-home"><Icon name="mark" />Mentat</a>
      </header>
      <nav id="shell-sidebar" className="sidebar" aria-label="Navigazione principale" onClick={(event) => { if ((event.target as HTMLElement).closest('a')) close(); }}>
        <div className="sidebar-head">
          <a className="wordmark" href="/" data-testid="sidebar-home"><Icon name="mark" />Mentat</a>
          <ThemeSwitch initial={theme} />
          <button type="button" className="icon-button nav-close" data-testid="nav-close" aria-label="Chiudi la navigazione" title="Chiudi la navigazione" onClick={close}>
            <Icon name="x" />
          </button>
        </div>
        <a href="/#new-project" className="nav-new" data-testid="nav-new-project"><Icon name="plus" />Nuovo progetto</a>
        <button type="button" className="nav-search" data-testid="palette-open" aria-haspopup="dialog" onClick={() => { close(); setPaletteOpen(true); }}>
          <Icon name="search" /><span className="nav-search-label">Cerca e vai a…</span><kbd className="nav-search-kbd" aria-hidden="true">{shortcut}</kbd>
        </button>
        {/* Plain links, no list items: the page's own lists (projects, sessions, accounts) stay the only list items on screen. */}
        <div className="nav-list">
          <a href="/#today" className="nav-row" data-testid="nav-today" aria-current={pathname === '/' && currentProjectId === null ? 'page' : undefined}><Icon name="today" />Oggi</a>
          <a data-testid="nav-marketplace" href="/marketplace" className="nav-row" aria-current={pathname === '/marketplace' ? 'page' : undefined}><Icon name="map" />Percorsi condivisi</a>
        </div>
        <p className="nav-heading">Progetti <span className="nav-count">{projects.length}</span></p>
        {projects.length === 0
          ? <p className="nav-empty">Ancora nessun progetto: inizia da «Nuovo progetto».</p>
          : (
            <div className="nav-list nav-projects">
              {namedProjects.map((project) => (
                <ProjectLink key={project.projectId} href={`/${projectHomeHash(project.projectId)}`} className="nav-row" data-testid={`nav-project-${project.projectId}`}
                  aria-current={pathname === '/' && project.projectId === currentProjectId ? 'page' : undefined}
                  title={STATUS_LABEL[project.status] ? `${project.topic} (${STATUS_LABEL[project.status]})` : project.topic}>
                  <span className="status-dot" data-status={project.status} aria-hidden="true" />
                  <span className="nav-label">{project.topic}</span>
                </ProjectLink>
              ))}
            </div>
          )}
        <div className="nav-list nav-footer">
          <a href="/telemetry" className="nav-row" aria-current={current('/telemetry')} data-testid="telemetry-link"><Icon name="pulse" />Preferenze telemetriche</a>
          <a href="/account" className="nav-row" aria-current={current('/account')} data-testid="account-link"><Icon name="person" />Account e accessi</a>
          {account.isAdmin && <a href="/admin" className="nav-row" aria-current={current('/admin')} data-testid="admin-link"><Icon name="gear" />Amministrazione</a>}
        </div>
        <p className="nav-identity">
          <span className="avatar" aria-hidden="true">{account.email.slice(0, 1).toUpperCase()}</span>
          <span className="nav-label" title={account.email}><span className="visually-hidden">Accesso effettuato come </span>{account.email}</span>
        </p>
      </nav>
      <div className="scrim" aria-hidden="true" onClick={close} />
      <div className="workarea"><BrowserTimeZoneSaved.Provider value={zoneSaved}>{children}</BrowserTimeZoneSaved.Provider></div>
      {paletteOpen && (
        <CommandPalette isAdmin={account.isAdmin} projects={namedProjects} currentProjectId={pathname === '/' ? currentProjectId : null}
          nodes={pathname === '/' ? nodes : []} onClose={() => setPaletteOpen(false)} />
      )}
    </div>
  );
}
