'use client';

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { notebookImageLabel, type CompletedReceipt, type Notebook, type NotebookChange, type NotebookLink, type ProjectSnapshot } from '@mentat/contract';
import { MentatApiError, newCommandId, type MentatClient } from '@mentat/sdk';
import { workspaceHash } from './workspace-nav';
import { Icon } from './icons';
import { citationPath } from './notebook-navigation';
import { quoteMarkdown } from './notebook-reader-text';

interface ProjectNotes {
  projectId: string;
  data: Notebook | null;
  byEntry: Map<string, NotebookLink[]>;
  titles: Map<string, string>;
  error: string;
  refresh: () => Promise<void>;
  change: (change: NotebookChange) => Promise<CompletedReceipt>;
}

export const NotebookContext = createContext<ProjectNotes | null>(null);

export function notebookChanged(reason: unknown) {
  return reason instanceof MentatApiError && reason.details && 'conflictType' in reason.details && reason.details.conflictType === 'notebook_changed';
}

export function ProjectNotebook({ snapshot, client, revision, children }: {
  snapshot: ProjectSnapshot; client: MentatClient; revision?: number; children: ReactNode;
}) {
  const { projectId } = snapshot;
  const [data, setData] = useState<Notebook | null>(null);
  const [error, setError] = useState('');
  const generation = useRef(0);
  const refresh = useCallback(async () => {
    const request = ++generation.current;
    try {
      const next = await client.getNotebook(projectId);
      if (generation.current === request) { setData(next); setError(''); }
    } catch {
      if (generation.current === request) setError('Non è stato possibile aggiornare il Notebook.');
    }
  }, [client, projectId]);
  const lastEntry = snapshot.conversation?.entries.at(-1)?.entryId;
  const lastPreparation = snapshot.preparation?.entries.at(-1)?.entryId;
  useEffect(() => {
    if (snapshot.status === 'ready') void refresh();
  }, [snapshot.status, refresh, lastEntry, lastPreparation, revision]);
  const retry = useRef<{ change: NotebookChange; commandId: string } | null>(null);
  const change = useCallback(async (change: NotebookChange) => {
    const previous = retry.current;
    const request = previous && JSON.stringify(previous.change) === JSON.stringify(change) ? previous : { change, commandId: newCommandId() };
    try {
      const receipt = await client.updateNotebook(projectId, request);
      retry.current = null;
      await refresh();
      return receipt;
    } catch (reason) {
      if (!(reason instanceof MentatApiError) || reason.status >= 500) {
        retry.current = request;
        if (change.action === 'save') void refresh();
      } else if (reason.status === 409 || (reason.status === 404 && (change.action === 'mark' || change.action === 'reattach'))) void refresh();
      throw reason;
    }
  }, [client, projectId, refresh]);
  const value = useMemo(() => {
    const byEntry = new Map<string, NotebookLink[]>();
    for (const link of data?.links ?? []) {
      const links = byEntry.get(link.entryId);
      if (links) links.push(link);
      else byEntry.set(link.entryId, [link]);
    }
    const titles = new Map(data?.sources.map((item) => [item.sourceId, item.title]));
    return { data, projectId, change, error, refresh, byEntry, titles };
  }, [data, projectId, change, error, refresh]);
  return <NotebookContext.Provider value={value}>{children}</NotebookContext.Provider>;
}

export const CurrentCitation = createContext<{
  linkId: string; reveal: (anchor: HTMLAnchorElement | null) => (() => void) | undefined;
} | undefined>(undefined);

function PictureLink({ projectId, linkId, label, title }: { projectId: string; linkId: string; label: string; title: string }) {
  const [failed, setFailed] = useState(false);
  if (failed) return <span>Anteprima non disponibile</span>;
  const image = `/api/projects/${projectId}/notebook?image=${linkId}`;
  return <a href={image} target="_blank" rel="noopener noreferrer" data-testid={`notebook-picture-${linkId}`}
    aria-label={`Apri ${label} di ${title} in una nuova scheda`}>
    <img src={`${image}&thumbnail`} loading="lazy" alt={label} onError={() => setFailed(true)} />
  </a>;
}

export function NotebookCitations({ entryId }: { entryId: string }) {
  const notes = useContext(NotebookContext);
  const current = useContext(CurrentCitation);
  const links = notes?.byEntry.get(entryId);
  if (!notes || !links?.length) return null;
  const render = (items: NotebookLink[], label: string) => {
    if (!items.length) return null;
    const citations = items.map((link, index) => {
      const title = notes.titles.get(link.sourceId);
      const quote = link.quote.replaceAll('\uFFFC', '[immagine]');
      const selected = current?.linkId === link.linkId;
      const source = <a className="notebook-citation" href={`${workspaceHash(notes.projectId, 'notebook')}/${citationPath(link)}`}
        aria-current={selected ? 'location' : undefined} ref={selected ? current.reveal : undefined}
        data-testid={`notebook-citation-${entryId}-${link.clipped ? 'clip-' : ''}${index}`} title={quote}>
        <Icon name="link" /><span>{items.length > 1 && `${index + 1}. `}{title}{link.markId && ' · nota'}{link.image ? ` · ${link.image.label}` : items.length > 1 && ` · ${quote.slice(0, 60)}${quote.length > 60 ? '…' : ''}`}</span>
      </a>;
      if (!link.image || link.clipped) return <span key={link.linkId}>{source}</span>;
      return <div key={link.linkId} className="nb-illustration">
        <PictureLink projectId={notes.projectId} linkId={link.linkId} label={link.image.label} title={title!} />
        <div>{source}
          {link.image.recognized && <span>Testo riconosciuto (OCR)</span>}
          {link.author === 'tutor' && link.quote !== '\uFFFC' && <q>{quote}</q>}
        </div>
      </div>;
    });
    return items.length === 1 ? <div className="notebook-citations">{label} {citations}</div>
      : <details className="notebook-citations" open={items.some((item) => item.image) || undefined}><summary data-testid={`notebook-citations-${entryId}${items[0]!.clipped ? '-clips' : ''}`}>
        {items.length} {items[0]!.clipped ? 'salvataggi nel Notebook' : 'passaggi consultati'}</summary>{citations}</details>;
  };
  return <>{render(links.filter((link) => !link.clipped), links[0]!.author === 'tutor' ? 'Consultato' : 'Dal brano')}
    {render(links.filter((link) => link.clipped), 'Salvato in')}</>;
}

function AppuntiAction({ read, entryId, testId, children, revision }: {
  read: (button: HTMLButtonElement) => Promise<string>; entryId?: string; testId: string; children: ReactNode; revision?: string;
}) {
  const notes = useContext(NotebookContext);
  const [status, setStatus] = useState<'pending' | 'done' | 'idle'>('idle');
  const [submitted, setSubmitted] = useState(revision);
  const [error, setError] = useState('');
  if (!notes) return null;
  if (status === 'done' && submitted === revision) return <a role="status" data-testid={`${testId}-saved`} href={`${workspaceHash(notes.projectId, 'notebook')}/appunti`}>Salvato · Apri Appunti</a>;
  return <><button type="button" className="small" data-testid={testId} disabled={status === 'pending'} onMouseDown={(event) => event.preventDefault()}
    onClick={async (event) => {
      setSubmitted(revision);
      setStatus('pending');
      setError('');
      try {
        const tutorEntryId = entryId ?? event.currentTarget.closest<HTMLElement>('.tutor-entry')?.dataset.entryId;
        const markdown = await read(event.currentTarget);
        await notes.change({ action: 'append', markdown, ...(tutorEntryId ? { tutorEntryId } : {}) });
        setStatus('done');
      } catch (reason) {
        setError(reason instanceof MentatApiError && reason.status < 500 ? reason.message : 'Manca la conferma. Controlla Appunti.md prima di riprovare.');
        setStatus('idle');
      }
    }}><Icon name="book" />{status === 'pending' && revision !== undefined ? 'Salvo…' : children}</button>
    {error && <span role="alert">{submitted !== revision && 'Scelte precedenti: '}{error}</span>}</>;
}

export function SaveTutorSelection() {
  const anchor = useRef<HTMLSpanElement>(null);
  const [clip, setClip] = useState<{ text: string; entryId: string; left: number; top: number }>();
  useEffect(() => {
    const root = anchor.current!.parentElement!;
    const capture = () => {
      const selection = window.getSelection();
      if (!selection?.rangeCount || selection.isCollapsed) { setClip(undefined); return; }
      const range = selection.getRangeAt(0);
      const node = range.commonAncestorContainer;
      const entry = (node instanceof Element ? node : node.parentElement)?.closest<HTMLElement>('.tutor-entry[data-author="tutor"]');
      if (!entry?.dataset.entryId || !root.contains(entry)) { setClip(undefined); return; }
      const text = selection.toString().trim();
      if (!text) { setClip(undefined); return; }
      const bounds = range.getBoundingClientRect();
      setClip({ text, entryId: entry.dataset.entryId, left: Math.max(8, Math.min(window.innerWidth - 214, bounds.left)), top: bounds.top > 56 ? bounds.top - 48 : Math.min(bounds.bottom + 5, window.innerHeight - 52) });
    };
    document.addEventListener('selectionchange', capture);
    document.addEventListener('scroll', capture, true);
    return () => { document.removeEventListener('selectionchange', capture); document.removeEventListener('scroll', capture, true); };
  }, []);
  return <span ref={anchor} className="notebook-clip" hidden={!clip} style={clip && { left: clip.left, top: clip.top }}>
    {clip && <AppuntiAction key={`${clip.entryId}:${clip.text}`} entryId={clip.entryId} testId="tutor-clip" read={async () => quoteMarkdown(clip, new Map(), { start: 0, end: clip.text.length })}>Salva in Appunti</AppuntiAction>}
  </span>;
}

async function captureDrawing(button: HTMLButtonElement): Promise<string> {
  const svg = button.closest('figure')!.querySelector<SVGSVGElement>('[role="img"] svg')!;
  const bounds = svg.getBoundingClientRect();
  const scale = Math.min(2, 2048 / Math.max(bounds.width, bounds.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.ceil(bounds.width * scale);
  canvas.height = Math.ceil(bounds.height * scale);
  const image = new Image();
  const copy = svg.cloneNode(true) as SVGSVGElement;
  copy.setAttribute('width', String(canvas.width));
  const elements = svg.querySelectorAll('*');
  const copies = copy.querySelectorAll('*');
  for (const [index, node] of elements.entries()) {
    const style = getComputedStyle(node);
    for (const property of ['fill', 'stroke', 'stroke-width', 'font-size', 'font-family', 'font-weight', 'text-anchor']) {
      copies[index]!.setAttribute(property, style.getPropertyValue(property));
    }
  }
  copy.setAttribute('height', String(canvas.height));
  image.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(new XMLSerializer().serializeToString(copy))}`;
  await image.decode();
  canvas.getContext('2d')!.drawImage(image, 0, 0, canvas.width, canvas.height);
  const alt = svg.parentElement?.getAttribute('aria-label') || 'Diagramma del Tutor';
  return `![${notebookImageLabel(alt)}](${canvas.toDataURL('image/png')})\n\n— Tutor`;
}

export function SaveTutorDrawing() {
  return <AppuntiAction testId="tutor-save-image" read={captureDrawing}>Salva immagine in Appunti</AppuntiAction>;
}

/** Never take pixels or markup from the frame. The worker's PNG predates every choice. */
export function SaveLabPreview({ preview, choices }: { preview: string; choices: string }) {
  return <AppuntiAction testId="tutor-save-lab" revision={choices} read={async () => {
    const png = /<image [^>]*href="(data:image\/png;base64,[a-zA-Z0-9+/]+=*)"\s*\/>/.exec(preview)?.[1];
    if (!png) throw new Error('Anteprima non disponibile');
    // Each line starts with a validated field name. Indent as literal Markdown, including learner-entered links.
    const selected = choices ? `\n\nScelte al salvataggio:\n\n    ${choices.replaceAll('\n', '\n    ')}` : '';
    return `Immagine iniziale\n\n![Laboratorio, stato iniziale](${png})${selected}\n\n— Tutor`;
  }}>{choices ? 'Salva immagine iniziale e scelte in Appunti' : 'Salva immagine iniziale in Appunti'}</AppuntiAction>;
}
