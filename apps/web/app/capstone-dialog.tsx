'use client';

import { useContext, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { assignment, competencies, draftKey, workNotes, type Assignment } from './capstone';
import { CapstoneAccount } from './capstone-storage';
import { CapstoneEditor } from './capstone-editor';
import { advanceWork, restoreWork, startWork, type Work, type WorkEvent } from './capstone-work';
import type { DashboardSnapshot } from './dashboard-events';
import { TOPIC_MAX_LENGTH } from './tutor-commands';
import { markKey, type VerifyAnchor } from './verify-concept';
import { reserveMark } from './verify-concept-dialog';

function readDraft(key: string, ready: boolean) {
  try {
    if (!ready) return key in sessionStorage ? 'hidden' : null;
    const raw = sessionStorage.getItem(key);
    return raw === null ? null : restoreWork(raw) ?? 'damaged';
  } catch (error) {
    if (!(error instanceof DOMException)) throw error;
    return 'unavailable';
  }
}

function store(key: string, work: Work | null) {
  try {
    if (work) sessionStorage.setItem(key, JSON.stringify(work));
    else sessionStorage.removeItem(key);
    return true;
  } catch (error) {
    if (!(error instanceof DOMException)) throw error;
    return false;
  }
}

function download(name: string, text: string) {
  const link = document.createElement('a');
  link.href = URL.createObjectURL(new Blob([text], { type: 'text/plain;charset=utf-8' }));
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}

function Panel({ close, step, children }: { close: () => void; step: string; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  useLayoutEffect(() => {
    const dialog = ref.current!;
    dialog.scrollTop = 0;
    const first = dialog.querySelector<HTMLElement>('[data-first]');
    first?.focus({ preventScroll: true });
    if (first && first.getBoundingClientRect().bottom > dialog.getBoundingClientRect().bottom) first.scrollIntoView({ block: 'nearest' });
  }, [step]);
  return createPortal(<dialog ref={ref} aria-label="Compito finale" className="study-coach teach-back capstone" data-compact
    onCancel={(event) => { event.preventDefault(); close(); }} onKeyDown={(event) => { if (event.key === 'Escape') event.stopPropagation(); }}>
    <header><h2>Compito finale</h2><button className="ghost small" type="button" onClick={close}>Chiudi</button></header>
    {children}
  </dialog>, document.body);
}

function Criteria({ task }: { task: Assignment }) {
  return <>
    <p>Il destinatario deve poter agire, capire perché hai scelto così e controllare il risultato. Mostra dove usi questi obiettivi.</p>
    <ul>{task.nodes.map((node) => <li key={node.id}><strong>{node.title}</strong>
      {!node.ready && (node.reconfirm.length ? ' · Da riconfermare' : ' · Da completare')}
      <ul>{node.targets.map(({ id, statement }) => <li key={id}>{statement}{node.reconfirm.includes(id) && ' · Da riconfermare'}</li>)}</ul>
    </li>)}</ul>
  </>;
}

type Session = { work: Work; saving: 'temporary' | 'saved' | 'failed' };

function Task({ task, anchor, pending, close, back }: {
  task: Assignment; anchor: VerifyAnchor; pending: 'turn' | 'contestation' | null; close: () => void; back: () => void;
}) {
  const accountId = useContext(CapstoneAccount);
  const key = `${draftKey(anchor, task.goal.id)}:${accountId}`;
  const [keep, setKeep] = useState(false);
  const [session, setSession] = useState<Session>();
  const draft = useMemo(() => pending || session ? null : readDraft(key, task.ready), [key, pending, session, task.ready]);
  const [confirmation, setConfirmation] = useState<'leave' | 'erase'>();
  const [eraseFailed, setEraseFailed] = useState(false);
  const saved = typeof draft === 'object' && draft;
  function begin() {
    for (const node of task.nodes) reserveMark(markKey(anchor, { kind: 'node', id: node.id }), anchor.afterTurnId);
    const work = saved || startWork();
    setSession({ work, saving: saved ? 'saved' : !keep ? 'temporary' : store(key, work) ? 'saved' : 'failed' });
  }
  function leave() {
    if (confirmation) {
      setEraseFailed(false);
      setConfirmation(undefined);
    } else if (session?.saving === 'failed' || (session?.saving === 'temporary' && (session.work.product || session.work.prediction))) {
      setConfirmation('leave');
    } else close();
  }
  function erase() {
    if (session?.saving !== 'temporary' && !store(key, null)) {
      setEraseFailed(true);
      return;
    }
    back();
  }
  if (confirmation) return <Panel close={leave} step={confirmation}>
    <h3 data-first tabIndex={-1}>{confirmation === 'leave' ? 'Chiudere senza salvare?' : 'Eliminare questo lavoro?'}</h3>
    {confirmation === 'leave'
      ? <p>Perderai le modifiche non salvate.{session?.saving === 'failed' && ' Nella scheda può restare una versione precedente.'}</p>
      : <p>Perderai i testi di questa competenza e la sua eventuale copia nella scheda.</p>}
    <div className="teach-actions">
      <button type="button" onClick={leave}>Annulla</button>
      {confirmation === 'leave' ? <button type="button" className="danger" onClick={close}>Chiudi senza salvare</button>
        : <button type="button" className="danger" onClick={erase}>Elimina il lavoro</button>}
    </div>
    {eraseFailed && <p role="alert">Non posso eliminare la copia. Controlla i permessi della scheda e riprova.</p>}
  </Panel>;
  if (pending) return <Panel close={leave} step="pending">
    <h3 data-first tabIndex={-1}>{task.goal.description}</h3>
    <p role="status">{pending === 'turn' ? 'Il Tutor sta rispondendo. Il compito riprenderà alla fine del turno.'
      : 'Controllo i requisiti dopo una contestazione. Se l’attesa continua, ricarica la pagina.'}</p>
    {session && session.saving !== 'saved' && <p>Se ricarichi, perdi le modifiche non salvate.</p>}
  </Panel>;
  if (!task.ready) return <Panel close={close} step="blocked">
    <h3 data-first tabIndex={-1}>{task.goal.description}</h3>
    <p className="study-advice">Prima completa i nodi indicati. Aprili dalla Mappa e usa /practice per fare una prova valutata sugli obiettivi mancanti.</p>
    <Criteria task={task} />
    {draft === 'hidden' && <>
      <p>La copia nella scheda rimane nascosta finché i requisiti non sono confermati.</p>
      <button type="button" onClick={() => setConfirmation('erase')}>Elimina la copia</button>
    </>}
    {draft === 'unavailable' && <p role="alert">Non posso accedere alle copie di questa scheda. Controlla i permessi.</p>}
    <button type="button" onClick={back}>Cambia competenza</button>
  </Panel>;
  if (!session) return <Panel close={close} step="plan">
    <h3 data-first tabIndex={-1}>{task.goal.description}</h3>
    <Criteria task={task} />
    <p>Prepara un piano, un calcolo o un testo da consegnare. Poi adattalo a un nuovo vincolo. Puoi usare gli appunti. Nessun voto o modifica al ripasso.</p>
    {draft === 'damaged' ? <>
      <p role="alert">Non riesco a leggere il lavoro in questa scheda. Prima di ricominciare elimina la copia danneggiata.</p>
      <button type="button" onClick={() => setConfirmation('erase')}>Elimina copia danneggiata</button>
    </> : <>
      {draft === 'unavailable' ? <p role="alert">La scheda non permette il salvataggio. Scarica gli appunti prima di chiudere.</p>
        : saved ? <p>Hai un lavoro salvato in questa scheda.</p>
        : <label className="study-toggle"><input type="checkbox" checked={keep} onChange={(event) => setKeep(event.target.checked)} />Conserva in questa scheda</label>}
      <small>{saved || keep ? 'Puoi riprendere dopo una ricarica. Se duplichi la scheda, il browser può copiare anche il testo.'
        : 'Perdi il testo se chiudi, ricarichi o cambi attività.'} Il Tutor non riceve i testi.</small>
      <div className="teach-actions"><button type="button" className="primary" onClick={begin}>{saved ? 'Riprendi il compito' : 'Inizia il compito'}</button></div>
    </>}
    <button className="ghost" type="button" onClick={back}>Cambia competenza</button>
  </Panel>;

  const { work, saving } = session;
  function dispatch(event: WorkEvent) {
    const next = advanceWork(work, event);
    if (next === work) return false;
    setSession({ work: next, saving: saving === 'saved' && !store(key, next) ? 'failed' : saving });
    return true;
  }
  const deliverable = work.phase === 'compose' ? null : work.phase === 'adapt' ? work.product : work.adaptation;
  return <Panel close={leave} step={work.phase}>
    <p><strong>{task.goal.description}</strong></p>
    <details><summary>Criteri e obiettivi</summary><Criteria task={task} /></details>
    {saving === 'failed' && <>
      <p role="alert">Modifiche non salvate. La copia nella scheda può essere incompleta. Scarica gli appunti o libera spazio.</p>
      <button type="button" onClick={() => { if (store(key, work)) setSession({ work, saving: 'saved' }); }}>Riprova a salvare</button>
    </>}
    <CapstoneEditor key={work.phase} work={work} dispatch={dispatch} />
    <div className="capstone-files">
      <small role="status">{saving === 'saved' ? 'Lavoro salvato in questa scheda.' : 'Scarica gli appunti per conservare i testi.'}</small>
      <div className="teach-actions">
        {deliverable && <button type="button" onClick={() => download('elaborato.txt', deliverable)}>Scarica per il destinatario</button>}
        <button type="button" onClick={() => download('compito-finale.txt', workNotes(task, work))}>Scarica gli appunti</button>
        <button type="button" className="ghost" onClick={() => { setEraseFailed(false); setConfirmation('erase'); }}>Ricomincia</button>
      </div>
    </div>
  </Panel>;
}

export function CapstoneDialog({ snapshot, anchor, topic, close }: {
  snapshot: DashboardSnapshot; anchor: VerifyAnchor; topic?: string; close: () => void;
}) {
  const id = useId();
  const [query, setQuery] = useState(topic ?? '');
  const [selected, setSelected] = useState<string>();
  const { roadmap, focus } = snapshot;
  const task = useMemo(() => selected && assignment(roadmap, focus.availability, selected), [roadmap, focus.availability, selected]);
  if (task) {
    const contested = focus.pendingContestations?.some((id) => task.nodes.some((node) => node.targets.some((target) => target.id === id)));
    const pending = contested ? 'contestation' : snapshot.conversation?.status === 'responding' ? 'turn' : null;
    return <Task key={task.ready ? 'ready' : 'blocked'} task={task} anchor={anchor} pending={pending}
      back={() => setSelected(undefined)} close={close} />;
  }
  const matches = competencies(roadmap, query);
  return <Panel close={close} step="choose">
    <label htmlFor={id}>Cerca una competenza</label>
    <input id={id} type="search" data-first autoComplete="off" spellCheck={false} autoCorrect="off" maxLength={TOPIC_MAX_LENGTH}
      value={query} onChange={(event) => setQuery(event.target.value)} />
    {matches.length ? <ul className="verify-options">{matches.map((item) => <li key={item.id}>
      <button type="button" onClick={() => setSelected(item.id)}>{item.description}<small>Competenza {item.number} · {item.nodes.join(', ')}</small></button>
    </li>)}</ul> : <p role="status">{query ? 'Nessuna corrispondenza.' : 'Nessuna competenza nella roadmap approvata.'}
      {query && <button type="button" onClick={() => setQuery('')}>Mostra tutte</button>}</p>}
  </Panel>;
}
