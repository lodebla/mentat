'use client';

import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { Icon, type IconName } from './icons';
import { openWorkspace, projectHomeHash, type WorkspaceTab } from './workspace-nav';

export interface PaletteNode {
  readonly nodeId: string;
  readonly title: string;
}

interface PaletteProject {
  readonly projectId: string;
  readonly topic: string;
}

interface Command {
  readonly id: string;
  readonly section: string;
  readonly label: string;
  readonly hint?: string;
  readonly icon: IconName;
  readonly run: () => void;
}

const TABS: readonly { tab: WorkspaceTab; label: string; icon: IconName }[] = [
  { tab: 'percorso', label: 'Roadmap', icon: 'map' },
  { tab: 'notebook', label: 'Notebook · Fonti e appunti', icon: 'book' },
  { tab: 'ripasso', label: 'Ripasso', icon: 'repeat' },
  { tab: 'progressi', label: 'Progressi · Lettura', icon: 'chart' },
  { tab: 'esperienza', label: 'Progressi · Esperienza e affidabilità', icon: 'pulse' },
  { tab: 'costi', label: 'Progressi · Consumi', icon: 'bolt' },
  { tab: 'obiettivi', label: 'Competenze', icon: 'target' },
  { tab: 'repository', label: 'Repository', icon: 'branch' },
  { tab: 'sessioni', label: 'Sessioni', icon: 'clock' },
];

/** Lower case without accents, so «perche» finds «perché». */
const fold = (text: string) => text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();

function go(href: string): void {
  const url = new URL(href, window.location.href);
  if (url.pathname === window.location.pathname && url.hash) {
    window.history.pushState(null, '', `${url.pathname}${url.search}${url.hash}`);
    window.dispatchEvent(new HashChangeEvent('hashchange'));
    return;
  }
  window.location.assign(url.toString());
}

/** The theme switch owns the choice (cookie and root attribute): the palette presses its button. */
function chooseTheme(value: 'system' | 'light' | 'dark'): void {
  document.querySelector<HTMLButtonElement>(`[data-testid="theme-${value}"]`)?.click();
}

/**
 * Ctrl+K: one field to reach any place, project, tab or node of the project in view, and the theme. Every entry is a link or an
 * action the page already offers; the palette only shortens the way there.
 */
export function CommandPalette({ isAdmin, projects, currentProjectId, nodes, onClose }: {
  isAdmin: boolean;
  projects: readonly PaletteProject[];
  currentProjectId: string | null;
  nodes: readonly PaletteNode[];
  onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const baseId = useId();

  const commands = useMemo<Command[]>(() => {
    const current = projects.find((project) => project.projectId === currentProjectId);
    return [
      { id: 'oggi', section: 'Vai a', label: 'Oggi', icon: 'today', run: () => go('/#today') },
      { id: 'nuovo-progetto', section: 'Vai a', label: 'Nuovo progetto', icon: 'plus', run: () => go('/#new-project') },
      { id: 'percorsi-condivisi', section: 'Vai a', label: 'Percorsi condivisi', icon: 'map', run: () => go('/marketplace') },
      ...(current ? TABS.map(({ tab, label, icon }) => ({
        id: `scheda-${tab}`, section: current.topic, label, hint: 'Scheda', icon, run: () => openWorkspace(current.projectId, tab),
      })) : []),
      ...(current ? nodes.map((node) => ({
        id: `nodo-${node.nodeId}`, section: 'Nodi', label: node.title, hint: 'Apri il nodo', icon: 'target' as const,
        run: () => {
          openWorkspace(current.projectId, 'percorso');
          window.requestAnimationFrame(() => { window.location.hash = `#nodo/${current.projectId}/${encodeURIComponent(node.nodeId)}`; });
        },
      })) : []),
      ...projects.map((project) => ({
        id: `progetto-${project.projectId}`, section: 'Progetti', label: project.topic, hint: 'Progetto', icon: 'book' as const,
        run: () => go(`/${projectHomeHash(project.projectId)}`),
      })),
      { id: 'account', section: 'Impostazioni', label: 'Account e accessi', icon: 'person', run: () => go('/account') },
      { id: 'chatgpt', section: 'Impostazioni', label: 'Modelli e provider (collega ChatGPT)', icon: 'cpu', run: () => go('/account#provider') },
      { id: 'telemetria', section: 'Impostazioni', label: 'Preferenze telemetriche', icon: 'pulse', run: () => go('/telemetry') },
      ...(isAdmin ? [
        { id: 'admin', section: 'Impostazioni', label: 'Amministrazione', icon: 'gear' as const, run: () => go('/admin') },
        { id: 'admin-modelli', section: 'Impostazioni', label: 'Modelli dell’istanza', hint: 'Amministrazione', icon: 'cpu' as const, run: () => go('/admin#modelli') },
      ] : []),
      { id: 'tema-chiaro', section: 'Tema', label: 'Tema chiaro', icon: 'sun', run: () => chooseTheme('light') },
      { id: 'tema-scuro', section: 'Tema', label: 'Tema scuro', icon: 'moon', run: () => chooseTheme('dark') },
      { id: 'tema-sistema', section: 'Tema', label: 'Tema del sistema', icon: 'monitor', run: () => chooseTheme('system') },
    ];
  }, [currentProjectId, isAdmin, nodes, projects]);

  const shown = useMemo(() => {
    const words = fold(query).split(/\s+/).filter(Boolean);
    if (words.length === 0) return commands;
    return commands.filter((command) => {
      const haystack = fold(`${command.label} ${command.section} ${command.hint ?? ''}`);
      return words.every((word) => haystack.includes(word));
    });
  }, [commands, query]);

  useEffect(() => {
    const element = dialog.current;
    if (element && !element.open) element.showModal();
  }, []);
  useEffect(() => { setActive(0); }, [query]);
  useEffect(() => {
    list.current?.querySelector(`[data-index="${active}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [active]);

  const run = (command: Command | undefined) => {
    if (!command) return;
    onClose();
    command.run();
  };
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'ArrowDown') { event.preventDefault(); setActive((index) => (shown.length === 0 ? 0 : (index + 1) % shown.length)); }
    else if (event.key === 'ArrowUp') { event.preventDefault(); setActive((index) => (shown.length === 0 ? 0 : (index - 1 + shown.length) % shown.length)); }
    else if (event.key === 'Home') { event.preventDefault(); setActive(0); }
    else if (event.key === 'End') { event.preventDefault(); setActive(Math.max(0, shown.length - 1)); }
    else if (event.key === 'Enter') { event.preventDefault(); run(shown[active]); }
  };

  const optionId = (index: number) => `${baseId}-option-${index}`;
  // Commands arrive grouped by section; each group keeps the running index the keyboard moves through.
  const sections: { section: string; items: { command: Command; index: number }[] }[] = [];
  shown.forEach((command, index) => {
    const last = sections.at(-1);
    if (last?.section === command.section) last.items.push({ command, index });
    else sections.push({ section: command.section, items: [{ command, index }] });
  });
  return (
    <dialog ref={dialog} className="palette" aria-label="Comandi" data-testid="command-palette"
      onClose={onClose} onClick={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <div className="palette-field">
        <Icon name="search" />
        <label htmlFor={`${baseId}-input`} className="visually-hidden">Cerca un progetto, una scheda, un nodo o un’impostazione</label>
        <input id={`${baseId}-input`} data-testid="palette-input" role="combobox" aria-expanded="true" aria-autocomplete="list"
          aria-controls={`${baseId}-list`} aria-activedescendant={shown[active] ? optionId(active) : undefined}
          placeholder="Cerca progetti, schede, nodi, impostazioni…" autoComplete="off" spellCheck={false}
          value={query} onChange={(event) => setQuery(event.target.value)} onKeyDown={onKeyDown} />
        <kbd className="palette-esc" aria-hidden="true">Esc</kbd>
      </div>
      <div ref={list} id={`${baseId}-list`} className="palette-list" role="listbox" aria-label="Risultati">
        {sections.map(({ section, items }, groupIndex) => (
          <div key={section} role="group" aria-labelledby={`${baseId}-section-${groupIndex}`} className="palette-group">
            <div id={`${baseId}-section-${groupIndex}`} className="palette-section" role="presentation">{section}</div>
            {items.map(({ command, index }) => (
              <div key={command.id} id={optionId(index)} role="option" aria-selected={index === active} data-index={index}
                data-testid={`palette-item-${command.id}`}
                onMouseMove={() => { if (index !== active) setActive(index); }} onClick={() => run(command)}>
                <Icon name={command.icon} />
                <span className="palette-label">{command.label}</span>
                {command.hint && <span className="palette-hint">{command.hint}</span>}
              </div>
            ))}
          </div>
        ))}
      </div>
      {shown.length === 0 && <p className="palette-empty" role="status">Nessun risultato per «{query}».</p>}
      <p className="palette-foot" aria-hidden="true"><kbd>↑</kbd><kbd>↓</kbd> per scegliere · <kbd>Invio</kbd> per aprire · <kbd>Esc</kbd> per chiudere</p>
    </dialog>
  );
}
