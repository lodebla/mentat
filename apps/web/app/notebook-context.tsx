'use client';

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { notebookImageLabel, type CompletedReceipt, type Notebook, type NotebookChange, type NotebookLink, type ProjectSnapshot } from '@mentat/contract';
import { MentatApiError, newCommandId, type MentatClient } from '@mentat/sdk';
import { workspaceHash } from './workspace-nav';
import { Icon } from './icons';
import { citationPath } from './notebook-navigation';
import { NoteExcerpt } from './notebook-origin';
import { quoteMarkdown } from './notebook-reader-text';

interface ProjectNotes {
  projectId: string;
  data: Notebook | null;
  current: boolean;
  lessonIssue: string;
  byEntry: Map<string, NotebookLink[]>;
  sources: Map<string, Notebook['sources'][number]>;
  bookmarks: Map<string, string>;
  error: string;
  refresh: () => Promise<void>;
  change: (change: NotebookChange, commandId?: string) => Promise<CompletedReceipt>;
}

export const NotebookContext = createContext<ProjectNotes | null>(null);
export type NotebookRevision = { version: number; status: 'pending' | 'failed' | 'ready' };

export function notebookChanged(reason: unknown) {
  return reason instanceof MentatApiError && reason.details && 'conflictType' in reason.details && reason.details.conflictType === 'notebook_changed';
}

export function ProjectNotebook({ snapshot, client, revision, children }: {
  snapshot: ProjectSnapshot; client: MentatClient; revision?: NotebookRevision; children: ReactNode;
}) {
  const { projectId } = snapshot;
  const lastEntry = snapshot.conversation?.entries.at(-1)?.entryId;
  const version = revision?.version ?? 0;
  const resync = revision?.status;
  const cursor = useRef({ lastEntry, version });
  const [loaded, setLoaded] = useState<{ data: Notebook; lastEntry?: string; version: number }>();
  const data = loaded?.data ?? null;
  const current = !!loaded && loaded.lastEntry === lastEntry && loaded.version === version;
  const [error, setError] = useState('');
  const lessonIssue = resync === 'failed' ? 'Il progetto non è aggiornato. Copia le risposte e ricarica la pagina.'
    : error || (current && resync !== 'pending' ? '' : 'Aggiorno il Notebook…');
  const generation = useRef(0);
  const refresh = useCallback(async () => {
    const request = ++generation.current;
    const requested = cursor.current;
    try {
      const next = await client.getNotebook(projectId);
      if (generation.current === request) { setLoaded({ data: next, ...requested }); setError(''); }
    } catch {
      if (generation.current === request) setError('Non è stato possibile aggiornare il Notebook.');
    }
  }, [client, projectId]);
  const lastPreparation = snapshot.preparation?.entries.at(-1)?.entryId;
  useEffect(() => {
    cursor.current = { lastEntry, version };
    if (snapshot.status === 'ready') void refresh();
  }, [snapshot.status, refresh, lastEntry, lastPreparation, version]);
  const retry = useRef<{ change: NotebookChange; commandId: string } | null>(null);
  const change = useCallback(async (change: NotebookChange, commandId?: string) => {
    // A caller tracking its own intent (one per web result) must not reuse another control's retry.
    const previous = !commandId && retry.current;
    const request = previous && JSON.stringify(previous.change) === JSON.stringify(change) ? previous : { change, commandId: commandId ?? newCommandId() };
    try {
      const receipt = await client.updateNotebook(projectId, request);
      if (!commandId) retry.current = null;
      await refresh();
      return receipt;
    } catch (reason) {
      if (!(reason instanceof MentatApiError) || reason.status >= 500) {
        if (!commandId) retry.current = request;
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
    const sources = new Map<string, Notebook['sources'][number]>();
    const bookmarks = new Map<string, string>();
    for (const source of data?.sources ?? []) {
      sources.set(source.sourceId, source);
      if (source.format === 'link' && source.url) bookmarks.set(source.url, source.sourceId);
    }
    return { data, current, lessonIssue, projectId, change, error, refresh, byEntry, sources, bookmarks };
  }, [data, current, lessonIssue, projectId, change, error, refresh]);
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
  const render = (items: NotebookLink[]) => {
    if (!items.length) return null;
    const citations = items.map((link, index) => {
      const { title, format } = notes.sources.get(link.sourceId)!;
      const bookmark = format === 'link';
      const quote = link.quote.replaceAll('\uFFFC', '[immagine]');
      const selected = current?.linkId === link.linkId;
      const picture = !link.clipped && link.image;
      const label = link.clipped ? 'Salvato in' : link.explanation ? 'Brano non allegato a questa spiegazione' : link.author === 'learner' ? 'Brano inviato'
        : bookmark ? 'Scheda del link' : link.via === 'selection' ? 'Immagine indicata da te' : link.via ? 'Ricerca del Tutor' : 'Collegamento precedente';
      return <div key={link.linkId} className={picture ? 'nb-illustration' : 'notebook-reference'}>
        {picture && <PictureLink projectId={notes.projectId} linkId={link.linkId} label={picture.label} title={title} />}
        <div>
          <a className="notebook-citation" href={`${workspaceHash(notes.projectId, 'notebook')}/${citationPath(link)}`}
            aria-current={selected ? 'location' : undefined} ref={selected ? current.reveal : undefined}
            data-testid={`notebook-citation-${entryId}-${link.clipped ? 'clip-' : ''}${index}`} title={quote}>
            <Icon name="link" /><span>{items.length > 1 && `${index + 1}. `}{label} · {title}{picture && ` · ${picture.label}`}</span>
          </a>
          {picture && picture.recognized && <span>Testo riconosciuto (OCR)</span>}
          {link.author === 'tutor' && !link.clipped && !bookmark && link.quote !== '\uFFFC' && <q>{quote}</q>}
          <NoteExcerpt link={link} />
        </div>
      </div>;
    });
    if (items.length === 1) return <div className="notebook-citations">{citations}</div>;
    const clips = items[0]!.clipped;
    return <details className="notebook-citations" open={items.some((item) => item.image || item.via === 'note') || undefined}>
      <summary data-testid={`notebook-citations-${entryId}${clips ? '-clips' : ''}`}>
        {items.length} {clips ? 'salvataggi nel Notebook' : 'passaggi del Notebook'}
      </summary>
      {citations}
    </details>;
  };
  // The save confirmation opens its own resource directly in WebSuggestions.
  return <>{render(links.filter((link) => !link.clipped))}{render(links.filter((link) => link.clipped && notes.sources.get(link.sourceId)?.format !== 'link'))}</>;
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
      if (!entry?.dataset.entryId || !root.contains(entry)
          || Array.from(entry.querySelectorAll('.notebook-citations')).some((refs) => range.intersectsNode(refs))) {
        setClip(undefined);
        return;
      }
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
