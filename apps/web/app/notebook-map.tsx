'use client';

import { useId, useState } from 'react';
import type { Notebook, NotebookLink } from '@mentat/contract';
import { Icon } from './icons';
import { linkOrigin, NoteExcerpt } from './notebook-origin';
import { Badge, EmptyState } from './ui';

type Source = Notebook['sources'][number];
type View = 'sources' | 'sessions';

const byPosition = (a: NotebookLink, b: NotebookLink) => a.version - b.version || a.start - b.start || a.end - b.end || a.seq - b.seq;
const bySeq = (a: NotebookLink, b: NotebookLink) => a.seq - b.seq || a.start - b.start;

function groupBy<T>(items: readonly T[], key: (item: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const k = key(item);
    const list = groups.get(k);
    if (list) list.push(item);
    else groups.set(k, [item]);
  }
  return groups;
}

function repeatedQuotes(links: readonly NotebookLink[]): Map<string, { index: number; of: number }> {
  const result = new Map<string, { index: number; of: number }>();
  for (const group of groupBy(links, (link) => `${link.sourceId}:${link.version}:${link.quote.trim()}`).values()) {
    const places = new Map<number, number>();
    for (const link of group.sort(byPosition)) {
      if (!places.has(link.start)) places.set(link.start, places.size + 1);
    }
    if (places.size < 2) continue;
    for (const link of group) result.set(link.linkId, { index: places.get(link.start)!, of: places.size });
  }
  return result;
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

function Connections({ id, label, children }: { id: string; label: string; children: React.ReactNode }) {
  const [open, setOpen] = useState(true);
  return <>
    <button type="button" className="small ghost notebook-group-count" aria-expanded={open} data-testid={`notebook-toggle-${id}`} onClick={() => setOpen(!open)}>
      {label}<Icon name={open ? 'chevronDown' : 'chevronRight'} />
    </button>
    {open && <ul className="notebook-links">{children}</ul>}
  </>;
}

export function NotebookMap({ notebook, onRead, onSource, onChat }: {
  notebook: Notebook;
  onRead: (link: NotebookLink) => void;
  onSource: (sourceId: string) => void;
  onChat: (link: NotebookLink) => void;
}) {
  const [view, setView] = useState<View>('sources');
  const base = useId();
  const { sources, links } = notebook;

  if (!sources.length) {
    return <section className="notebook-map" aria-label="Mappa del Notebook">
      <EmptyState icon="book" title="Il Notebook è vuoto">
        <p>Importa un file, un indirizzo o un testo. I brani che tu o il Tutor citate in chat compariranno qui, accanto al messaggio.</p>
      </EmptyState>
    </section>;
  }

  const sourceById = new Map(sources.map((source) => [source.sourceId, source]));
  const byTitle = groupBy(sources, (source) => source.title);
  const repeats = repeatedQuotes(links);
  const bySource = groupBy(links, (link) => link.sourceId);
  const bySession = groupBy([...links].sort(bySeq), (link) => link.sessionId);
  const sessionOrder = [...bySession.keys()];
  const sessionNames = new Map(sessionOrder.map((id, index) => [id, sessionOrder.length > 1 ? `Chat ${index + 1}` : 'Chat']));
  const buttonIds = groupBy(links, (link) => `${link.entryId}-${link.start}`);

  const row = (link: NotebookLink, side: 'source' | 'message') => {
    const source = sourceById.get(link.sourceId)!;
    const bookmark = source.format === 'link';
    const id = `${link.entryId}-${link.start}`;
    const buttonId = buttonIds.get(id)!.length === 1 ? id : `${id}-${link.linkId}`;
    const repeat = repeats.get(link.linkId);
    const quoteId = `${base}-${link.linkId}-q`;
    const messageId = `${base}-${link.linkId}-m`;
    return (
      <li key={link.linkId} className="notebook-link" data-author={link.author}>
        <div className="notebook-link-passage">
          <p className="notebook-link-meta">
            {side === 'message' && <span className="notebook-link-source">{source.title}</span>}
            {source.version !== link.version && <span>Versione precedente</span>}
            {repeat && <Badge tone="info">Stesso testo, {repeat.index} di {repeat.of}</Badge>}
          </p>
          <blockquote id={quoteId} className="notebook-link-quote">{link.quote.replaceAll('\uFFFC', '[immagine]')}</blockquote>
          <NoteExcerpt link={link} />
          <button type="button" className="small" data-testid={`notebook-passage-${buttonId}`} aria-describedby={quoteId} onClick={() => onRead(link)}>
            <Icon name="book" />{bookmark ? 'Apri la scheda' : 'Leggi il brano'}
          </button>
        </div>
        <div className="notebook-link-message">
          <p className="notebook-link-meta">
            <Badge tone={link.author === 'learner' ? 'accent' : 'neutral'}>{linkOrigin(link, source.format)}</Badge>
            <span>{sessionNames.get(link.sessionId)} · messaggio {link.seq}</span>
          </p>
          <p id={messageId} className="notebook-link-text">{link.author === 'learner' && !link.explanation ? 'Spiegami questo passaggio' : link.message}</p>
          <button type="button" className="small" data-testid={`notebook-chat-${buttonId}`} aria-describedby={messageId} onClick={() => onChat(link)}>
            <Icon name="chat" />Apri il messaggio
          </button>
        </div>
      </li>
    );
  };

  const sourceGroup = ({ sourceId, title, format, url, figures, recognized, searchable }: Source) => {
    const own = bySource.get(sourceId);
    const appunti = format === 'appunti';
    const address = format === 'link' && url
      ? byTitle.get(title)!.length > 1 ? url.slice('https://'.length) : new URL(url).host
      : null;
    const headingId = `${base}-s-${sourceId}`;
    return (
      <li key={sourceId} className="notebook-group" data-format={format}>
        <div className="notebook-group-head">
          <h3 id={headingId} className="notebook-group-title">
            <Icon name={appunti ? 'book' : 'archive'} />
            <span>{title}{address && <span className="notebook-group-count"> · {address}</span>}</span>
          </h3>
          {address ? <span className="notebook-group-count">Solo link · pagina non importata</span>
            : !appunti && <span className="notebook-group-count">{format === 'image' ? 'Immagine' : format.toUpperCase()} · {!searchable ? 'Testo non cercabile'
            : !figures ? 'Testo cercabile' : recognized === figures ? 'Testo delle immagini cercabile'
              : recognized ? `Testo cercabile in ${recognized} immagini su ${figures}` : 'Solo il testo originale è cercabile'}</span>}
          <button type="button" className="small notebook-group-open" data-testid={`notebook-source-${sourceId}`} aria-describedby={headingId} onClick={() => onSource(sourceId)}>
            <Icon name="arrowRight" />{address ? 'Apri la scheda' : 'Apri la fonte'}
          </button>
        </div>
        {own && <Connections id={sourceId} label={plural(own.length, 'collegamento', 'collegamenti')}>
          {own.sort(byPosition).map((link) => row(link, 'source'))}
        </Connections>}
      </li>
    );
  };

  const sessionGroup = (sessionId: string) => {
    const own = bySession.get(sessionId)!;
    let asked = 0, searched = 0, selected = 0, clipped = 0, previous = 0, explained = 0;
    for (const link of own) {
      if (link.explanation) explained++;
      else if (link.author === 'learner') asked++;
      else if (link.clipped) clipped++;
      else if (link.via === 'selection') selected++;
      else if (link.via) searched++;
      else previous++;
    }
    const label = [
      asked && plural(asked, 'tua domanda', 'tue domande'),
      explained && plural(explained, 'tua spiegazione', 'tue spiegazioni'),
      selected && plural(selected, 'immagine indicata', 'immagini indicate'),
      searched && plural(searched, 'risultato del Tutor', 'risultati del Tutor'),
      clipped && plural(clipped, 'ritaglio', 'ritagli'),
      previous && plural(previous, 'collegamento precedente', 'collegamenti precedenti'),
    ].filter(Boolean).join(' · ');
    return (
      <li key={sessionId} className="notebook-group">
        <div className="notebook-group-head">
          <h3 className="notebook-group-title"><Icon name="chat" /><span>{sessionNames.get(sessionId)}</span></h3>
        </div>
        <Connections id={sessionId} label={label}>
          {own.map((link) => row(link, 'message'))}
        </Connections>
      </li>
    );
  };

  return (
    <section className="notebook-map" aria-label="Mappa del Notebook">
      {links.length > 0 && <div className="notebook-map-bar">
        <div className="notebook-map-views" role="group" aria-label="Ordina i collegamenti">
          <button type="button" className="small" aria-pressed={view === 'sources'} data-testid="notebook-view-sources" onClick={() => setView('sources')}>
            Per fonte <span className="notebook-map-n">{sources.length}</span>
          </button>
          <button type="button" className="small" aria-pressed={view === 'sessions'} data-testid="notebook-view-sessions" onClick={() => setView('sessions')}>
            Per chat <span className="notebook-map-n">{sessionOrder.length}</span>
          </button>
        </div>
      </div>}
      {links.length === 0 && <p className="notebook-map-hint">Quando tu o il Tutor usate un brano, qui trovi il collegamento al messaggio.</p>}
      {view === 'sources' || !links.length
        ? <ul className="notebook-groups">{sources.map(sourceGroup)}</ul>
        : sessionOrder.length > 0 && <ul className="notebook-groups">{sessionOrder.map(sessionGroup)}</ul>}
    </section>
  );
}
