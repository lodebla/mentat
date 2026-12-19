'use client';

import { useId, useState } from 'react';
import type { Notebook, NotebookLink, NotebookMark, NotebookPassage } from '../../../packages/contract/src/notebook';
import { Icon } from './icons';
import { Badge, EmptyState } from './ui';

type Source = Notebook['sources'][number];
type View = 'sources' | 'sessions';

const MARK_LABEL: Record<NotebookMark['kind'], string> = { highlight: 'Dalla tua evidenziazione', underline: 'Dalla tua sottolineatura', note: 'Dalla tua nota' };

const passageOf = ({ sourceId, version, start, end }: NotebookPassage): NotebookPassage => ({ sourceId, version, start, end });
const linkKey = (link: NotebookLink) => `${link.entryId}:${link.sourceId}:${link.version}:${link.start}:${link.end}`;
const byPosition = (a: NotebookLink, b: NotebookLink) => a.version - b.version || a.start - b.start || a.end - b.end || a.seq - b.seq;
const bySeq = (a: NotebookLink, b: NotebookLink) => a.seq - b.seq || a.start - b.start;

function groupBy<T>(items: readonly T[], key: (item: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) { const k = key(item); const list = groups.get(k); if (list) list.push(item); else groups.set(k, [item]); }
  return groups;
}

/** How many times the same words are linked at different places of one copy: «Stesso testo, 2 di 3» tells them apart. */
function repeatedQuotes(links: readonly NotebookLink[]): Map<string, { index: number; of: number }> {
  const result = new Map<string, { index: number; of: number }>();
  for (const group of groupBy(links, (link) => `${link.sourceId}:${link.version}:${link.quote.trim()}`).values()) {
    const places = [...new Set(group.map((link) => `${link.start}:${link.end}`))].sort((a, b) => Number(a.split(':')[0]) - Number(b.split(':')[0]));
    if (places.length < 2) continue;
    for (const link of group) result.set(linkKey(link), { index: places.indexOf(`${link.start}:${link.end}`) + 1, of: places.length });
  }
  return result;
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/**
 * The Notebook map: every source with the passages that the conversations cite, and every conversation with the passages its
 * messages cite. Each link puts the exact passage and its message side by side, with one command to read the passage and one to
 * open the message. The two views read the same links; the caller owns the page, the data and what the commands open.
 */
export function NotebookMap({ notebook, onRead, onSource, onChat }: {
  notebook: Notebook;
  onRead: (passage: NotebookPassage) => void;
  onSource: (sourceId: string) => void;
  onChat: (link: NotebookLink) => void;
}) {
  const [view, setView] = useState<View>('sources');
  const base = useId();
  const { sources, links, marks } = notebook;

  if (sources.length === 0 && links.length === 0) {
    return <section className="notebook-map" aria-label="Mappa del Notebook">
      <EmptyState icon="book" title="Il Notebook è vuoto">
        <p>Importa un file, un indirizzo o un testo. I brani che tu o il Tutor citate in chat compariranno qui, accanto al messaggio.</p>
      </EmptyState>
    </section>;
  }

  const sourceById = new Map(sources.map((source) => [source.sourceId, source]));
  const markById = new Map(marks.map((mark) => [mark.markId, mark]));
  const repeats = repeatedQuotes(links);
  const sessionOrder = [...new Set(links.map((link) => link.sessionId))];
  const sessionName = (sessionId: string) => sessionOrder.length > 1 ? `Chat ${sessionOrder.indexOf(sessionId) + 1}` : 'Chat';
  const ordered = [...sources].sort((a, b) => Number(b.format === 'appunti') - Number(a.format === 'appunti'));
  const missing = [...new Set(links.filter((link) => !sourceById.has(link.sourceId)).map((link) => link.sourceId))];

  const row = (link: NotebookLink, side: 'source' | 'message') => {
    const source = sourceById.get(link.sourceId);
    const repeat = repeats.get(linkKey(link));
    const mark = link.markId ? markById.get(link.markId) : undefined;
    const quoteId = `${base}-${linkKey(link)}-q`;
    const messageId = `${base}-${linkKey(link)}-m`;
    return (
      <li key={linkKey(link)} className="notebook-link" data-author={link.author}>
        <div className="notebook-link-passage">
          <p className="notebook-link-meta">
            {side === 'message' && <span className="notebook-link-source">{source ? source.title : 'Fonte rimossa'}</span>}
            <span>{source && source.version !== link.version ? `Versione ${link.version} · ` : ''}caratteri {link.start}–{link.end}</span>
            {repeat && <Badge tone="info">Stesso testo, {repeat.index} di {repeat.of}</Badge>}
            {link.markId && <Badge>{mark ? MARK_LABEL[mark.kind] : 'Dai tuoi segni'}</Badge>}
          </p>
          <blockquote id={quoteId} className="notebook-link-quote">{link.quote}</blockquote>
          <button type="button" className="small" data-testid={`notebook-passage-${link.entryId}-${link.start}`} aria-describedby={quoteId} onClick={() => onRead(passageOf(link))}>
            <Icon name="book" />Leggi il brano
          </button>
        </div>
        <div className="notebook-link-message">
          <p className="notebook-link-meta">
            <Badge tone={link.author === 'learner' ? 'accent' : 'neutral'}>{link.author === 'learner' ? 'Tua domanda' : 'Consultata dal Tutor'}</Badge>
            <span>{sessionName(link.sessionId)} · messaggio {link.seq}</span>
          </p>
          <p id={messageId} className="notebook-link-text">{link.message}</p>
          <button type="button" className="small" data-testid={`notebook-chat-${link.entryId}-${link.start}`} aria-describedby={messageId} onClick={() => onChat(link)}>
            <Icon name="chat" />Apri il messaggio
          </button>
        </div>
      </li>
    );
  };

  const sourceGroup = (sourceId: string, source: Source | undefined) => {
    const own = links.filter((link) => link.sourceId === sourceId).sort(byPosition);
    const appunti = source?.format === 'appunti';
    const headingId = `${base}-s-${sourceId}`;
    return (
      <li key={sourceId} className="notebook-group" data-format={source?.format}>
        <div className="notebook-group-head">
          <h3 id={headingId} className="notebook-group-title">
            <Icon name={appunti ? 'book' : 'archive'} />
            <span>{appunti ? 'Appunti.md' : source?.title ?? 'Fonte rimossa'}</span>
          </h3>
          <span className="notebook-group-count">{source && !appunti ? `${source.format} · ` : ''}{own.length ? plural(own.length, 'collegamento', 'collegamenti') : 'nessun collegamento'}</span>
          {appunti && <Badge tone="accent">I tuoi appunti</Badge>}
          {source && <button type="button" className="small notebook-group-open" data-testid={`notebook-source-${sourceId}`} aria-describedby={headingId} onClick={() => onSource(sourceId)}>
            <Icon name="arrowRight" />Apri la fonte
          </button>}
        </div>
        {own.length > 0 && <ul className="notebook-links">{own.map((link) => row(link, 'source'))}</ul>}
      </li>
    );
  };

  const sessionGroup = (sessionId: string) => {
    const own = links.filter((link) => link.sessionId === sessionId).sort(bySeq);
    const asked = own.filter((link) => link.author === 'learner').length;
    return (
      <li key={sessionId} className="notebook-group">
        <div className="notebook-group-head">
          <h3 className="notebook-group-title"><Icon name="chat" /><span>{sessionName(sessionId)}</span></h3>
          <span className="notebook-group-count">{plural(asked, 'tua domanda', 'tue domande')} · {plural(own.length - asked, 'consultazione del Tutor', 'consultazioni del Tutor')}</span>
        </div>
        <ul className="notebook-links">{own.map((link) => row(link, 'message'))}</ul>
      </li>
    );
  };

  return (
    <section className="notebook-map" aria-label="Mappa del Notebook">
      <div className="notebook-map-bar">
        <div className="notebook-map-views" role="group" aria-label="Ordina i collegamenti">
          <button type="button" className="small" aria-pressed={view === 'sources'} data-testid="notebook-view-sources" onClick={() => setView('sources')}>
            Per fonte <span className="notebook-map-n">{sources.length}</span>
          </button>
          <button type="button" className="small" aria-pressed={view === 'sessions'} data-testid="notebook-view-sessions" onClick={() => setView('sessions')}>
            Per chat <span className="notebook-map-n">{sessionOrder.length}</span>
          </button>
        </div>
      </div>
      {links.length === 0 && <p className="notebook-map-hint">Nessun brano citato in chat finora. Quando tu o il Tutor citate una fonte, il brano compare qui accanto al messaggio.</p>}
      {view === 'sources'
        ? <ul className="notebook-groups">{ordered.map((source) => sourceGroup(source.sourceId, source))}{missing.map((sourceId) => sourceGroup(sourceId, undefined))}</ul>
        : sessionOrder.length > 0 && <ul className="notebook-groups">{sessionOrder.map(sessionGroup)}</ul>}
    </section>
  );
}
