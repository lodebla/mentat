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

export function announceProjects(projects: readonly ShellProject[]): void {
  window.dispatchEvent(new CustomEvent<readonly ShellProject[]>(PROJECTS_EVENT, { detail: projects }));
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
  const [navOpen, setNavOpen] = useState(false);

  useEffect(() => {
    const listener = (event: Event) => setProjects((event as CustomEvent<readonly ShellProject[]>).detail);
    window.addEventListener(PROJECTS_EVENT, listener);
    return () => window.removeEventListener(PROJECTS_EVENT, listener);
  }, []);

  const current = (path: string) => (pathname === path ? 'page' : undefined);
  const close = () => setNavOpen(false);

  return (
    <div className="shell" data-nav-open={navOpen || undefined}>
      <header className="titlebar">
        <button type="button" className="icon-button nav-toggle" aria-expanded={navOpen} aria-controls="shell-sidebar"
          aria-label={navOpen ? 'Chiudi il menu' : 'Apri il menu'} onClick={() => setNavOpen((open) => !open)}>
          <Icon name="menu" />
        </button>
        <a className="wordmark" href="/"><Icon name="mark" />Mentat</a>
        <ThemeSwitch initial={theme} />
      </header>
      <nav id="shell-sidebar" className="sidebar" aria-label="Navigazione principale" onClick={(event) => { if ((event.target as HTMLElement).closest('a')) close(); }}>
        {/* Plain links, no list items: the page's own lists (projects, sessions, accounts) stay the only list items on screen. */}
        <div className="nav-list">
          <a href="/#today" className="nav-row"><Icon name="today" />Oggi</a>
          <a href="/#new-project" className="nav-row"><Icon name="plus" />Nuovo progetto</a>
        </div>
        <p className="nav-heading">Progetti <span className="nav-count">{projects.length}</span></p>
        {projects.length === 0
          ? <p className="nav-empty">Ancora nessun progetto. Inizia da «Nuovo progetto».</p>
          : (
            <div className="nav-list nav-projects">
              {projects.map((project) => (
                <a key={project.projectId} href={`/#project-${project.projectId}`} className="nav-row" title={`${project.topic} (${STATUS_LABEL[project.status] ?? project.status})`}>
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
          <span className="nav-label">Accesso effettuato come {account.email}</span>
        </p>
      </nav>
      <div className="scrim" aria-hidden="true" onClick={close} />
      <div className="workarea">{children}</div>
    </div>
  );
}
