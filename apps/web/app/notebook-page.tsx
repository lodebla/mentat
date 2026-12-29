'use client';

import { useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type PointerEvent } from 'react';
import { NOTEBOOK_LIMITS, notebookQuestion, type Conversation, type NotebookDocument, type NotebookLink, type NotebookMark, type NotebookPassage, type ProjectSnapshot } from '@mentat/contract';
import { MentatApiError, newCommandId, type MentatClient } from '@mentat/sdk';
import { Icon } from './icons';
import { citationPath, NotebookContext, SaveTutorSelection } from './notebook-context';
import { ImportSources, PersonalNotes } from './notebook-files';
import { NotebookMap } from './notebook-map';
import { NotebookReader } from './notebook-reader';
import { PreparationConversation, PreparationLog } from './preparation-conversation';
import type { ProvisionalDisplay } from './provisional-state';
import { TutorConversation, type AwayView } from './tutor-conversation';
import { projectHomeHash, workspaceHash } from './workspace-nav';
import { Tabs } from './ui';

type View = 'reading' | 'with-tutor' | 'with-source';
type PageProps = {
  snapshot: ProjectSnapshot; client: MentatClient; provisionals: readonly ProvisionalDisplay[];
  away: AwayView | null; onFollow: (stale: boolean) => void; onStudy: (nodeId: string) => Promise<string>;
};

function MarkList({ marks, notes, onRead, onReattach }: {
  marks: NotebookMark[]; notes: boolean; onRead: (mark: NotebookMark) => void; onReattach: (mark: NotebookMark) => void;
}) {
  const { titles, change, data } = useContext(NotebookContext)!;
  const appunti = data?.sources.find((source) => source.format === 'appunti');
  const [error, setError] = useState('');
  if (!marks.length) return <p className="nb-empty">{notes ? 'Per aggiungere una nota, seleziona un passaggio e scegli «Annota».' : 'Qui ritrovi i passaggi che evidenzi o sottolinei nelle fonti.'}</p>;
  return <>{error && <p role="alert">{error}</p>}<ul className="nb-list">{marks.map((mark) => {
    const historical = mark.sourceId === appunti?.sourceId && mark.version !== appunti.version;
    return <li key={mark.markId}>
      <button className="ghost" data-testid={`notebook-mark-${mark.markId}`} type="button" onClick={() => historical ? onReattach(mark) : onRead(mark)}>
        <span>{titles.get(mark.sourceId)}{mark.kind === 'underline' && ' · Sottolineato'}{historical && ' · Versione precedente'}</span>
        <q>{mark.quote.replaceAll('\uFFFC', '[immagine]')}</q>{notes && <span className="nb-note">{mark.note}</span>}
        {historical && <span className="nb-reconnect">Ricollega</span>}
      </button>
      <button type="button" className="icon-button" aria-label={notes ? 'Elimina nota' : 'Rimuovi segno'} data-testid={`notebook-unmark-${mark.markId}`}
        onClick={() => { if (!notes || window.confirm('Eliminare questa nota?')) void change({ action: 'unmark', markId: mark.markId }).catch(() => setError('Non è stato possibile rimuovere il segno.')); }}><Icon name="trash" /></button>
    </li>;
  })}</ul></>;
}

function PreviousMarks({ page, marks, home }: { page: NotebookDocument; marks: NotebookMark[]; home: string }) {
  let notes = 0;
  let signs = 0;
  for (const mark of marks) {
    if (mark.sourceId !== page.sourceId || mark.version === page.version) continue;
    if (mark.kind === 'note') notes++;
    else signs++;
  }
  if (!notes && !signs) return null;
  return <nav className="nb-previous" aria-label="Versione precedente" data-testid="notebook-previous">
    Versione precedente:
    {notes > 0 && <a href={`${home}/note`}>{notes === 1 ? '1 nota' : `${notes} note`}</a>}
    {signs > 0 && <a href={`${home}/segni`}>{signs === 1 ? '1 segno' : `${signs} segni`}</a>}
  </nav>;
}

function HistoryMessage({ link, projectId, client, onReturn }: { link: NotebookLink; projectId: string; client: MentatClient; onReturn: () => void }) {
  const [page, setPage] = useState<Conversation>();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let current = true;
    void client.getConversationPage(projectId, { sessionId: link.sessionId, before: link.seq + 2, limit: 12 }).then((conversation) => {
      if (!current) return;
      if (conversation.entries.some((entry) => entry.entryId === link.entryId)) setPage(conversation);
      else setFailed(true);
    }, () => { if (current) setFailed(true); });
    return () => { current = false; };
  }, [client, projectId, link]);
  return <section className="nb-history" aria-label="Messaggio nella conversazione originale">
    <div className="nb-row"><h3>Conversazione originale</h3><button type="button" className="small" data-testid="notebook-return-chat" onClick={onReturn}>Torna alla chat attiva</button></div>
    <SaveTutorSelection />
    {failed ? <p role="alert">Il messaggio non è più disponibile.</p> : page ? <PreparationLog conversation={page} projectId={projectId} client={client} /> : <p role="status">Apro la conversazione…</p>}
  </section>;
}

export function NotebookPage({ snapshot, client, provisionals, away, onFollow, onStudy }: PageProps) {
  const { data, projectId, change, error, refresh } = useContext(NotebookContext)!;
  const home = workspaceHash(projectId, 'notebook');
  const path = window.location.hash.slice(home.length + 1);
  const [section, key, from, to] = path.split('/');
  const linked = section === 'r' ? data?.links.find((link) => link.linkId === key) : undefined;
  const editing = section === 'appunti';
  const selected = editing ? data?.sources.find((s) => s.format === 'appunti') : data?.sources.find((s) => s.sourceId === (linked?.sourceId ?? section));
  const sourceId = selected?.sourceId;
  const reattaching = key === 'ricollega';
  const requested = reattaching || key === 'segno' ? data?.marks.find((mark) => mark.sourceId === sourceId && mark.markId === from) : undefined;
  const historical = reattaching && requested?.version === Number(to) && requested.version !== selected?.version ? requested : undefined;
  // A mark follows its own revisions. A chat citation always follows its separate link.
  const target = key === 'segno' ? requested : linked;
  const [jump, setJump] = useState(0);
  const version = target?.version ?? Number(key);
  const start = target?.start ?? Number(from);
  const end = target?.end ?? Number(to);
  const focus = useMemo(() => sourceId && version && Number.isInteger(start) && end > start ? { sourceId, version, start, end } : null, [sourceId, version, start, end, key]);
  const [view, setView] = useState<View>(section === 'r' ? 'with-source' : 'reading');
  useEffect(() => {
    if (linked) setView((current) => current === 'reading' ? 'with-source' : current);
  }, [linked?.linkId]);
  const [requestedShare, setShare] = useState<number>();
  const share = requestedShare ?? (window.innerWidth < 700 && view === 'with-tutor' ? 38 : 62);
  const [importing, setImporting] = useState(false);
  const [message, setMessage] = useState('');
  const [creating, setCreating] = useState(false);
  const [document, setDocument] = useState<NotebookDocument>();
  const [loadError, setLoadError] = useState(false);
  const [question, setQuestion] = useState<{ passage: NotebookPassage; text: string }>();
  const [choosing, setChoosing] = useState(false);
  const [retry, setRetry] = useState(0);
  const dialog = useRef<HTMLDialogElement>(null);
  const panes = useRef<HTMLDivElement>(null);
  const chat = useRef<HTMLElement>(null);
  const page = document?.sourceId === sourceId ? document : undefined;
  const editorPage = editing && document?.format === 'appunti' ? document : undefined;
  const preparing = snapshot.roadmap?.status !== 'approved' && !snapshot.focus.sessions.length;
  const visibleChat = preparing ? snapshot.preparation : away?.conversation ?? snapshot.conversation;
  const history = linked && !visibleChat?.entries.some((entry) => entry.entryId === linked.entryId) ? linked : undefined;
  const appunti = data?.sources.find((s) => s.format === 'appunti');
  const annotations = useMemo(() => data?.marks.filter((mark) => mark.kind === 'note') ?? [], [data]);
  const highlights = useMemo(() => data?.marks.filter((mark) => mark.kind !== 'note') ?? [], [data]);
  const go = (to: string) => { window.location.hash = to ? `${home}/${to}` : home; };
  const openPassage = (passage: NotebookPassage) => go(`${passage.sourceId}/${passage.version}/${passage.start}/${passage.end}`);
  const openMark = (mark: NotebookMark) => go(`${mark.sourceId}/segno/${mark.markId}`);
  const returnToList = () => go(requested?.kind === 'note' ? 'note' : 'segni');
  const openChat = (link?: NotebookLink) => {
    if (link) {
      if (citationPath(link) === path) setJump((current) => current + 1);
      else go(citationPath(link));
    } else if (history && focus) openPassage(focus);
    if (view === 'reading') setView('with-tutor');
  };
  useLayoutEffect(() => {
    const modal = dialog.current!;
    modal.showModal();
    return () => modal.close();
  }, []);
  useEffect(() => {
    setMessage('');
    setLoadError(false);
    if (!sourceId) { if (!editing) setDocument(undefined); return; }
    let current = true;
    void client.getNotebookDocument(projectId, sourceId).then((doc) => {
      if (current) setDocument(doc);
    }, () => { if (current) setLoadError(true); });
    return () => { current = false; };
  }, [client, projectId, sourceId, editing, selected?.version, retry]);
  useEffect(() => {
    const root = chat.current;
    if (!root || !linked || view === 'reading') return;
    const reveal = () => {
      const target = root.querySelector<HTMLElement>(`[data-entry-id="${linked.entryId}"]`);
      if (!target) return false;
      target.setAttribute('data-notebook-target', '');
      target.focus({ preventScroll: true });
      target.scrollIntoView({ block: 'center' });
      return true;
    };
    const observer = new MutationObserver(() => { if (reveal()) observer.disconnect(); });
    const frame = requestAnimationFrame(() => { if (!reveal()) observer.observe(root, { subtree: true, childList: true }); });
    return () => { cancelAnimationFrame(frame); observer.disconnect(); root.querySelector('[data-notebook-target]')?.removeAttribute('data-notebook-target'); };
  }, [linked?.entryId, view, history?.entryId, jump]);

  async function editNotes() {
    if (!appunti) {
      setCreating(true);
      try { await change({ action: 'save', expectedVersion: 0, markdown: '' }); }
      catch { setMessage('Non è stato possibile creare Appunti.md. Riprova.'); return; }
      finally { setCreating(false); }
    }
    go('appunti');
  }
  async function remove() {
    if (!selected || !window.confirm(`Eliminare «${selected.title}», i suoi segni, le note e i collegamenti? I messaggi già inviati e le copie in altri documenti restano.`)) return;
    try {
      await change({ action: 'remove', sourceId: selected.sourceId, version: selected.version });
      go('');
    } catch { setMessage('Non è stato possibile rimuovere la fonte. Riaprila e riprova.'); }
  }
  const failedQuestion = useRef<{ key: string; commandId: string } | undefined>(undefined);
  async function send(passage: NotebookPassage, text: string, project: ProjectSnapshot) {
    const { activationVersion: expectedActivationVersion, activeSessionId: sessionId } = project.focus;
    const key = `${sessionId}/${expectedActivationVersion}/${passage.sourceId}/${passage.version}/${passage.start}/${passage.end}`;
    const commandId = failedQuestion.current?.key === key ? failedQuestion.current.commandId : newCommandId();
    const command = { commandId, text, passage, expectedActivationVersion };
    try {
      if (sessionId) await client.sendTutorMessage(projectId, { ...command, sessionId });
      else await client.sendPreparationMessage(projectId, command);
      failedQuestion.current = undefined;
      setQuestion(undefined);
      openChat();
    } catch (reason) {
      if (!(reason instanceof MentatApiError) || reason.status >= 500) failedQuestion.current = { key, commandId };
      throw new Error(reason instanceof MentatApiError && reason.status === 409 ? 'La conversazione o la fonte è cambiata. Riapri il passaggio.' : 'Passaggio non inviato. Riprova.');
    }
  }
  async function ask(passage: NotebookPassage, quote: string) {
    const text = notebookQuestion(quote);
    if (text.length > NOTEBOOK_LIMITS.passage) throw new Error('Seleziona un passaggio più breve per il Tutor.');
    if (away) throw new Error('Apri la chat attiva per inviare il passaggio.');
    if (!preparing && !snapshot.focus.activeSessionId) {
      setQuestion({ passage, text });
      openChat();
      return 'Scegli un nodo nella chat per inviare il passaggio.';
    }
    await send(passage, text, snapshot);
    return 'Passaggio inviato al Tutor.';
  }
  async function choose(nodeId: string) {
    setChoosing(true);
    try {
      const outcome = await onStudy(nodeId);
      const project = await client.getProject(projectId);
      if (!project.focus.activeSessionId) { setMessage(outcome); return; }
      if (question) await send(question.passage, question.text, project);
    } catch { setMessage('Non è stato possibile aprire la chat. Riprova.'); }
    finally { setChoosing(false); }
  }
  function resize(event: PointerEvent<HTMLDivElement>) {
    if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
    const rect = panes.current!.getBoundingClientRect();
    const fraction = rect.width < 700 ? (event.clientY - rect.top) / rect.height : (event.clientX - rect.left) / rect.width;
    setShare(Math.max(28, Math.min(72, Math.round(100 * fraction))));
  }
  const tabs = [
    { id: 'mappa', label: 'Mappa', testId: 'notebook-map' },
    { id: 'segni', label: 'Evidenziazioni', testId: 'notebook-highlights' },
    { id: 'note', label: 'Note', testId: 'notebook-notes' },
  ];
  const activeSection = section === 'note' || section === 'segni' ? section : 'mappa';
  const questionNodes = snapshot.roadmap?.proposal?.concepts ?? [];
  const obsolete = focus && selected && focus.version !== selected.version;
  const matchesFocus = (item: NotebookPassage) => focus && item.sourceId === focus.sourceId && item.version === focus.version && item.start === focus.start && item.end === focus.end;
  const original = obsolete ? target ?? data?.links.find(matchesFocus) ?? data?.marks.find(matchesFocus) : null;
  const leave = () => { window.location.hash = projectHomeHash(projectId); };
  return <dialog ref={dialog} className="notebook-page" data-testid="notebook-page" aria-label="Notebook personale" onCancel={(event) => {
    event.preventDefault();
    if (historical) returnToList();
    else if (selected) go('');
    else leave();
  }}>
    <header className="nb-head">
      <button type="button" className="ghost" data-testid="notebook-back" onClick={() => selected || section ? go('') : leave()}><Icon name="arrowLeft" />{selected || section ? 'Notebook' : 'Progetto'}</button>
      <h2>{selected?.title ?? editorPage?.title ?? `Notebook · ${snapshot.topic}`}</h2>
      {selected?.url && <a className="nb-origin" data-testid="notebook-origin" href={selected.url} target="_blank" rel="noopener noreferrer">Originale <Icon name="link" /></a>}
      {selected && !editing && <button type="button" className="icon-button" data-testid="notebook-remove" aria-label="Elimina fonte" onClick={() => void remove()}><Icon name="trash" /></button>}
      <div className="nb-tools">
        {!selected && !editorPage && <button className="primary" type="button" data-testid="notebook-add" onClick={() => setImporting(true)}><Icon name="plus" />Aggiungi fonte</button>}
        {!editing && <button className="ghost" type="button" data-testid="notebook-appunti" disabled={creating || !data} onClick={() => void editNotes()}><Icon name="book" />{appunti ? (appunti === selected ? 'Modifica' : 'Appunti') : 'Crea Appunti'}</button>}
        {view !== 'reading' && <button type="button" className="ghost" data-testid="notebook-swap" onClick={() => setView(view === 'with-tutor' ? 'with-source' : 'with-tutor')}><Icon name="repeat" />Scambia</button>}
        <button type="button" className="ghost" data-testid="notebook-tutor" aria-pressed={view !== 'reading'} onClick={() => view === 'reading' ? openChat() : setView('reading')}><Icon name={view === 'reading' ? 'chat' : 'book'} />{view === 'reading' ? 'Tutor' : 'Solo lettura'}</button>
      </div>
    </header>
    {message && <p role="status" className="nb-status">{message}</p>}
    {error && <p role="alert" className="nb-status">{error} <button type="button" data-testid="notebook-retry" onClick={() => void refresh()}>Riprova</button></p>}
    <div className="nb-panes" ref={panes} data-layout={view} style={{ '--nb-share': `${share}%` } as CSSProperties}>
      <section className="nb-paper" aria-label="Fonti e lettura">
        {loadError && <p role="alert">Non posso aprire la fonte. <button data-testid="notebook-retry-source" type="button" onClick={() => setRetry(retry + 1)}>Riprova</button></p>}
        {!data ? <p role="status">Apro il Notebook…</p> : editorPage ? <PersonalNotes page={editorPage} version={appunti?.version} onSaved={() => go(appunti?.sourceId ?? '')} />
          : selected ? <>
          {!page ? !loadError && <p role="status">Apro la fonte…</p>
            : reattaching && !historical ? <div className="nb-status" role="status">
              {!requested ? 'Il segno è stato rimosso.' : requested.version === selected.version
                ? <>Il segno è già stato ricollegato. <button type="button" className="ghost" onClick={() => openMark(requested)}>Vai al passaggio</button></>
                : <>Il segno è cambiato. <button type="button" className="ghost" onClick={returnToList}>Torna all’elenco</button></>}
            </div>
            : <>{obsolete && <div className="nb-status" role="status">Questo brano appartiene a una versione precedente.{original && <blockquote>{original.quote.replaceAll('\uFFFC', '[immagine]')}</blockquote>}</div>}
              {page.format === 'appunti' && page.version === selected.version && !focus && !historical && <PreviousMarks page={page} marks={data.marks} home={home} />}
              <NotebookReader key={historical?.markId ?? page.sourceId} document={page} marks={data.marks} links={data.links}
                focus={obsolete || page.version !== selected.version ? null : focus} focusRequest={jump} onAsk={ask} onChat={openChat}
                reattach={historical && { mark: historical, cancel: returnToList }}
                onChange={async (update) => {
                  await change(update);
                  if (update.action === 'reattach' && historical && window.location.hash === `${home}/${path}`) openMark(historical);
                }} /></>}
        </> : <div className="nb-index">
          <Tabs idBase="nb-index" label="Viste del Notebook" items={tabs} value={activeSection} onChange={(id) => go(id === 'mappa' ? '' : id)} />
          {section && activeSection === 'mappa' && <p role="status">Questa fonte non è più disponibile.</p>}
          {activeSection === 'mappa' ? <NotebookMap notebook={data} onRead={openPassage} onChat={openChat} onSource={go} />
            : <MarkList marks={activeSection === 'note' ? annotations : highlights} notes={activeSection === 'note'} onRead={openMark}
                onReattach={(mark) => { setView('reading'); go(`${mark.sourceId}/ricollega/${mark.markId}/${mark.version}`); }} />}
          <p className="nb-privacy"><Icon name="info" />Il Tutor può inviare al provider i brani pertinenti di fonti, note e Appunti. Se il modello legge le immagini, può ricevere anche la figura o la pagina collegata.</p>
        </div>}
      </section>
      {view !== 'reading' && <div role="separator" aria-label="Ridimensiona la vista principale" data-testid="notebook-resize" tabIndex={0} aria-valuenow={share} aria-valuemin={28} aria-valuemax={72} aria-orientation={window.innerWidth < 700 ? 'horizontal' : 'vertical'}
        className="nb-resize" onPointerDown={(event) => event.currentTarget.setPointerCapture(event.pointerId)} onPointerMove={resize}
        onKeyDown={(event) => {
          const increment = event.key === 'ArrowLeft' || event.key === 'ArrowUp' ? -4 : event.key === 'ArrowRight' || event.key === 'ArrowDown' ? 4 : 0;
          if (increment) { event.preventDefault(); setShare(Math.max(28, Math.min(72, share + increment))); }
        }} />}
      <aside ref={chat} aria-label="Tutor" className="nb-chat roadmap-study-main" hidden={view === 'reading'}
        onClick={(event) => {
          if ((event.target as Element).closest<HTMLAnchorElement>('.notebook-citation')?.hash === window.location.hash) setJump((current) => current + 1);
        }}>
        {history ? <HistoryMessage key={history.entryId} link={history} projectId={projectId} client={client} onReturn={() => openPassage(history)} />
          : preparing ? <PreparationConversation snapshot={snapshot} provisionals={provisionals} />
            : <TutorConversation key={away?.sessionId ?? snapshot.focus.activeSessionId ?? ''} snapshot={snapshot} provisionals={provisionals} holdStart away={away} onFollow={onFollow}
                start={<div className="nb-choose"><h3>Scegli il nodo della conversazione</h3>{question && <><p>Il Tutor riceverà questo passaggio:</p><blockquote>{question.text}</blockquote><button className="small" data-testid="notebook-cancel-question" type="button" onClick={() => setQuestion(undefined)}>Annulla invio</button></>}
                  {questionNodes.map((node) => <button key={node.id} type="button" data-testid={`notebook-study-${node.id}`} disabled={choosing} onClick={() => void choose(node.id)}>{node.title}{question && ' · Invia'}</button>)}</div>} />}
      </aside>
    </div>
    {importing && <ImportSources onOpen={go} onClose={() => setImporting(false)} />}
  </dialog>;
}
