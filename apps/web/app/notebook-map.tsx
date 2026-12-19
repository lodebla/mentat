'use client';

import { useId, useMemo, useState } from 'react';
import type { Notebook, NotebookLink, NotebookMark, NotebookPassage } from '../../../packages/contract/src/notebook';
import { Badge, EmptyState } from './ui';
import { Icon } from './icons';

interface PassageNode { key: string; passage: NotebookPassage; quote: string; twins: number; links: NotebookLink[] }
interface SourceNode {
  sourceId: string;
  title: string;
  format: string | null;
  version: number | null;
  passages: PassageNode[];
  messages: number;
}

const MARK_LABEL: Record<NotebookMark['kind'], string> = { highlight: 'Evidenziato', underline: 'Sottolineato', note: 'Con nota' };
const LONG_MESSAGE = 220;

const passageKey = (p: NotebookPassage) => `${p.sourceId}/${p.version}/${p.start}/${p.end}`;
const linkKey = (link: NotebookLink) => `${link.entryId}-${link.start}`;
const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** Every source of the notebook, each opening onto the passages cited in a chat and, under each passage, the messages that cite it. */
function buildTree(notebook: Notebook): { sources: SourceNode[]; sessions: Map<string, number>; passages: number; messages: number } {
  const sessions = new Map<string, number>();
  for (const link of notebook.links) if (!sessions.has(link.sessionId)) sessions.set(link.sessionId, sessions.size + 1);

  const byPassage = new Map<string, PassageNode>();
  for (const link of notebook.links) {
    const key = passageKey(link);
    const node = byPassage.get(key);
    if (node) node.links.push(link);
    else byPassage.set(key, {
      key, quote: link.quote, twins: 0, links: [link],
      passage: { sourceId: link.sourceId, version: link.version, start: link.start, end: link.end },
    });
  }

  const sources = new Map<string, SourceNode>();
  for (const source of notebook.sources) {
    if (!sources.has(source.sourceId)) {
      sources.set(source.sourceId, { sourceId: source.sourceId, title: source.title, format: source.format, version: source.version, passages: [], messages: 0 });
    }
  }
  for (const node of byPassage.values()) {
    let source = sources.get(node.passage.sourceId);
    if (!source) {
      source = { sourceId: node.passage.sourceId, title: 'Fonte non più nel Notebook', format: null, version: null, passages: [], messages: 0 };
      sources.set(source.sourceId, source);
    }
    source.passages.push(node);
    source.messages += node.links.length;
  }
  for (const source of sources.values()) {
    source.passages.sort((a, b) => a.passage.start - b.passage.start || a.passage.end - b.passage.end || b.passage.version - a.passage.version);
    const sameText = new Map<string, number>();
    for (const node of source.passages) sameText.set(node.quote.trim(), (sameText.get(node.quote.trim()) ?? 0) + 1);
    for (const node of source.passages) {
      node.twins = (sameText.get(node.quote.trim()) ?? 1) - 1;
      node.links.sort((a, b) => sessions.get(a.sessionId)! - sessions.get(b.sessionId)! || a.seq - b.seq);
    }
  }
  return {
    sources: [...sources.values()],
    sessions,
    passages: byPassage.size,
    messages: new Set(notebook.links.map((link) => link.entryId)).size,
  };
}

export function NotebookMap({ notebook, onRead, onSource, onChat }: {
  notebook: Notebook;
  onRead: (passage: NotebookPassage) => void;
  onSource: (sourceId: string) => void;
  onChat: (link: NotebookLink) => void;
}) {
  const idBase = useId().replaceAll(':', '');
  const tree = useMemo(() => buildTree(notebook), [notebook]);
  const marks = useMemo(() => new Map(notebook.marks.map((mark) => [mark.markId, mark])), [notebook.marks]);
  const [closed, setClosed] = useState<ReadonlySet<string>>(() => new Set());
  const [whole, setWhole] = useState<ReadonlySet<string>>(() => new Set());
  const flip = (set: ReadonlySet<string>, key: string) => {
    const next = new Set(set);
    if (!next.delete(key)) next.add(key);
    return next;
  };

  if (tree.sources.length === 0) {
    return (
      <div className="nbmap">
        <EmptyState icon="book" title="Nessuna fonte nel Notebook">
          <p>Importa un file, un indirizzo o un testo. Quando tu o il Tutor citate un brano in chat, qui trovi il collegamento fra il brano e il messaggio.</p>
        </EmptyState>
      </div>
    );
  }

  return (
    <div className="nbmap">
      <p className="nbmap-summary">
        {count(tree.sources.length, 'fonte', 'fonti')}
        {tree.passages > 0
          ? ` · ${count(tree.passages, 'brano citato', 'brani citati')} in ${count(tree.messages, 'messaggio', 'messaggi')}`
          : ' · nessun brano citato in chat finora. Cita una fonte scrivendo al Tutor: il collegamento comparirà qui.'}
      </p>
      <ul className="nbmap-sources">
        {tree.sources.map((source) => {
          const panelId = `${idBase}-${source.sourceId}`;
          const open = !closed.has(source.sourceId);
          const appunti = source.format === 'appunti';
          return (
            <li key={source.sourceId} className="nbmap-source" data-appunti={appunti || undefined}>
              <div className="nbmap-source-row">
                {source.passages.length > 0 ? (
                  <button type="button" className="nbmap-toggle ghost" aria-expanded={open} aria-controls={panelId}
                    data-testid={`notebook-toggle-${source.sourceId}`} onClick={() => setClosed((set) => flip(set, source.sourceId))}>
                    <Icon name={open ? 'chevronDown' : 'chevronRight'} />
                    <span className="nbmap-source-title">{source.title}</span>
                    <span className="nbmap-count">{count(source.passages.length, 'brano', 'brani')} · {count(source.messages, 'messaggio', 'messaggi')}</span>
                  </button>
                ) : (
                  <span className="nbmap-toggle nbmap-toggle-static">
                    <Icon name={appunti ? 'book' : 'link'} />
                    <span className="nbmap-source-title">{source.title}</span>
                    <span className="nbmap-count">nessun brano citato</span>
                  </span>
                )}
                <span className="nbmap-source-meta">
                  {appunti ? <Badge tone="info">I tuoi appunti</Badge> : source.format ? <Badge>{source.format}</Badge> : <Badge tone="warning">Rimossa</Badge>}
                  {source.format !== null && (
                    <button type="button" className="small" data-testid={`notebook-source-${source.sourceId}`} onClick={() => onSource(source.sourceId)}>
                      Apri<span className="visually-hidden"> {source.title}</span>
                    </button>
                  )}
                </span>
              </div>
              {source.passages.length > 0 && (
                <ul className="nbmap-passages" id={panelId} hidden={!open}>
                  {source.passages.map((node) => (
                    <li key={node.key} className="nbmap-passage">
                      <blockquote className="nbmap-quote">{node.quote}</blockquote>
                      <p className="nbmap-where">
                        Caratteri {node.passage.start}–{node.passage.end}
                        {source.version !== null && node.passage.version !== source.version && ` · versione ${node.passage.version}`}
                        {node.twins > 0 && ` · stesso testo anche in ${count(node.twins, 'altro punto', 'altri punti')}`}
                      </p>
                      <ul className="nbmap-links">
                        {node.links.map((link) => {
                          const key = linkKey(link);
                          const mark = link.markId ? marks.get(link.markId) : undefined;
                          const long = link.message.length > LONG_MESSAGE;
                          const expanded = whole.has(key);
                          const where = `sessione ${tree.sessions.get(link.sessionId)}, messaggio ${link.seq}`;
                          return (
                            <li key={key} className="nbmap-link" data-author={link.author}>
                              <p className="nbmap-link-head">
                                {link.author === 'learner' ? <Badge tone="accent">La tua domanda</Badge> : <Badge>Consultata dal Tutor</Badge>}
                                <span className="nbmap-count">Sessione {tree.sessions.get(link.sessionId)} · messaggio {link.seq}</span>
                                {mark && <Badge>{MARK_LABEL[mark.kind]}</Badge>}
                              </p>
                              <p className="nbmap-message" data-clamped={long && !expanded ? true : undefined}>{link.message}</p>
                              <div className="nbmap-actions">
                                {long && (
                                  <button type="button" className="ghost small" aria-expanded={expanded}
                                    data-testid={`notebook-more-${key}`} onClick={() => setWhole((set) => flip(set, key))}>
                                    {expanded ? 'Mostra meno' : 'Mostra tutto'}<span className="visually-hidden"> il messaggio, {where}</span>
                                  </button>
                                )}
                                <button type="button" className="small" data-testid={`notebook-passage-${key}`}
                                  onClick={() => onRead({ sourceId: link.sourceId, version: link.version, start: link.start, end: link.end })}>
                                  <Icon name="book" />Leggi nel testo<span className="visually-hidden">, {source.title}, {where}</span>
                                </button>
                                <button type="button" className="small" data-testid={`notebook-chat-${key}`} onClick={() => onChat(link)}>
                                  <Icon name="chat" />Apri in chat<span className="visually-hidden">, {where}</span>
                                </button>
                              </div>
                            </li>
                          );
                        })}
                      </ul>
                    </li>
                  ))}
                </ul>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}
