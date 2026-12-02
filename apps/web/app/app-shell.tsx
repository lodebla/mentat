'use client';

import { useEffect, useState } from 'react';
import { usePathname } from 'next/navigation';
import { Icon } from './icons';
import { ThemeSwitch, type ThemeChoice } from './theme-switch';

export interface ShellProject {
  readonly projectId: string;
  readonly topic: string;
  readonly status: string;
}

export interface ShellAccount {
  readonly email: string;
  readonly isAdmin: boolean;
  readonly isTestAccount: boolean;
}

/** The dashboard announces its live project list, so the sidebar follows creations and archivings without a reload. */
export const PROJECTS_EVENT = 'mentat:projects';
/** The dashboard announces the project in view, so the sidebar marks it. */
export const CURRENT_PROJECT_EVENT = 'mentat:current-project';

export function announceProjects(projects: readonly ShellProject[]): void {
  window.dispatchEvent(new CustomEvent<readonly ShellProject[]>(PROJECTS_EVENT, { detail: projects }));
}

export function announceCurrentProject(projectId: string | null): void {
  window.dispatchEvent(new CustomEvent<string | null>(CURRENT_PROJECT_EVENT, { detail: projectId }));
}

const STATUS_LABEL: Record<string, string> = { ready: 'pronto', creating: 'in creazione', failed: 'creazione non riuscita' };

export function AppShell({ account, projects: initialProjects, theme, children }: {
  account: ShellAccount;
  projects: readonly ShellProject[];
  theme: ThemeChoice;
  children: React.ReactNode;
}) {
  const pathname = usePathname();
  const [projects, setProjects] = useState(initialProjects);
  const [currentProjectId, setCurrentProjectId] = useState<string | null>(null);
  const [navOpen, setNavOpen] = useState(false);

  useEffect(() => {
    const onProjects = (event: Event) => setProjects((event as CustomEvent<readonly ShellProject[]>).detail);
    const onCurrent = (event: Event) => setCurrentProjectId((event as CustomEvent<string | null>).detail);
    window.addEventListener(PROJECTS_EVENT, onProjects);
    window.addEventListener(CURRENT_PROJECT_EVENT, onCurrent);
    return () => {
      window.removeEventListener(PROJECTS_EVENT, onProjects);
      window.removeEventListener(CURRENT_PROJECT_EVENT, onCurrent);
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
        {/* Plain links, no list items: the page's own lists (projects, sessions, accounts) stay the only list items on screen. */}
        <div className="nav-list">
          <a href="/#today" className="nav-row" data-testid="nav-today"><Icon name="today" />Oggi</a>
        </div>
        <p className="nav-heading">Progetti <span className="nav-count">{projects.length}</span></p>
        {projects.length === 0
          ? <p className="nav-empty">Ancora nessun progetto: inizia da «Nuovo progetto».</p>
          : (
            <div className="nav-list nav-projects">
              {projects.map((project) => (
                <a key={project.projectId} href={`/#project-${project.projectId}`} className="nav-row" data-testid={`nav-project-${project.projectId}`}
                  aria-current={pathname === '/' && project.projectId === currentProjectId ? 'page' : undefined}
                  title={`${project.topic} (${STATUS_LABEL[project.status] ?? project.status})`}>
                  <span className="status-dot" data-status={project.status} aria-hidden="true" />
                  <span className="nav-label">{project.topic}</span>
                </a>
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
      <div className="workarea">{children}</div>
    </div>
  );
}
