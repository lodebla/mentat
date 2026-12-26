'use client';

import { createContext, useContext, useId, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import type { ExampleView, RevealExampleRequest } from '@mentat/contract';
import { MentatApiError, type MentatClient, newCommandId } from '@mentat/sdk';

type Part = RevealExampleRequest['part'];
type Submission = { request: RevealExampleRequest; status: 'sending' | 'uncertain' | 'refused' };
type Drafts = Map<string, { sessionId: string; notes: Record<Part, string> }>;
const DraftContext = createContext<RefObject<Drafts | null> | null>(null);

export function ExampleDrafts({ sessionId, children }: { sessionId: string | null | undefined; children: ReactNode }) {
  const drafts = useRef<Drafts | null>(null);
  useLayoutEffect(() => {
    if (sessionId === undefined || !drafts.current) return;
    for (const [id, draft] of drafts.current) {
      if (draft.sessionId !== sessionId) drafts.current.delete(id);
    }
  }, [sessionId]);
  return <DraftContext.Provider value={drafts}>{children}</DraftContext.Provider>;
}

function furthestView(live: ExampleView, page?: ExampleView) {
  if (!page || live.phase === 'review') return live;
  return page.phase === 'review' || live.phase === 'completion' ? page : live;
}

export function ExampleGuide({ client, projectId, sessionId, entryId, seq, version, example, older, onFollow }: {
  client: MentatClient; projectId: string; sessionId: string; entryId: string; seq: number; version: number; example: ExampleView; older: boolean;
  onFollow: (stale: boolean) => void;
}) {
  const [open, setOpen] = useState(false);
  const [practice, setPractice] = useState(false);
  const drafts = useContext(DraftContext)!;
  const [notes, setNotes] = useState(() => drafts.current?.get(entryId)?.notes ?? { completion: '', independent: '' });
  const [refreshed, setRefreshed] = useState<ExampleView>();
  const [lookup, setLookup] = useState<'loading' | 'failed'>();
  const [submission, setSubmission] = useState<Submission>();
  const modal = useRef<HTMLDialogElement>(null);
  const prompt = useRef<HTMLHeadingElement>(null);
  const retry = useRef<HTMLButtonElement>(null);
  const leave = useRef<HTMLButtonElement>(null);
  const id = useId();
  const view = furthestView(example, refreshed);
  const last = view.phase === 'review' || (view.phase === 'practice' && practice);
  const part: Part = last ? 'independent' : 'completion';
  const draft = notes[part];
  const solution = view.phase === 'review' ? view.independent : view.phase === 'practice' && !practice ? view.completion : null;
  const status = submission?.request.part === part ? submission.status : undefined;
  useLayoutEffect(() => {
    if (!open) return;
    const dialog = modal.current!;
    dialog.showModal();
    return () => dialog.close();
  }, [open]);
  useLayoutEffect(() => {
    if (!open) return;
    prompt.current?.focus({ preventScroll: true });
    modal.current?.scrollTo(0, 0);
  }, [open, part, view.phase]);
  useLayoutEffect(() => {
    if (!open || solution) return;
    if (status === 'uncertain') retry.current?.focus();
    if (status === 'refused') leave.current?.focus();
  }, [open, solution, status]);

  async function refresh() {
    const page = await client.getConversationPage(projectId, { sessionId, before: seq + 1, limit: 1 });
    const current = page.entries.find((item) => item.entryId === entryId)?.example;
    if (current) setRefreshed((previous) => furthestView(current, previous));
    return current;
  }

  async function show() {
    if (older && view.phase !== 'review') {
      setLookup('loading');
      try {
        if (!await refresh()) return setLookup('failed');
      } catch {
        setLookup('failed');
        return;
      }
      setLookup(undefined);
    }
    if (status === 'refused') setSubmission(undefined);
    setOpen(true);
  }

  async function reveal() {
    if (status === 'sending') return;
    const request = status === 'uncertain' && submission ? submission.request
      : { commandId: newCommandId(), sessionId, expectedActivationVersion: version, entryId, part };
    setSubmission({ request, status: 'sending' });
    try {
      await client.revealExample(projectId, request);
    } catch (error) {
      if (!(error instanceof MentatApiError) || error.status >= 500) {
        setSubmission({ request, status: 'uncertain' });
        return;
      }
      if (error.code === 'stale') onFollow(true);
      if (!error.details || !('conflictType' in error.details) || error.details.conflictType !== 'activity_changed') {
        setSubmission({ request, status: 'refused' });
        return;
      }
    }
    try {
      const current = await refresh();
      setSubmission(current && current.phase !== view.phase ? undefined : { request, status: 'refused' });
    } catch {
      setSubmission({ request, status: 'uncertain' });
    }
  }
  const start = view.phase === 'review' ? 'Rivedi le soluzioni' : older ? 'Apri l’esempio'
    : view.phase === 'completion' ? 'Completa il caso' : 'Riprendi l’esempio';
  return <div className="teach-actions">
    <button className="small" type="button" aria-haspopup="dialog" aria-busy={lookup === 'loading'} onClick={() => { if (lookup !== 'loading') void show(); }}>{start}</button>
    {lookup === 'failed' && <p role="alert">Non ho potuto aggiornare l’esempio. Riprova ad aprirlo.</p>}
    {open && createPortal(<dialog ref={modal} aria-label="Esempio guidato" className="study-coach teach-back worked-example" data-compact
      onClose={() => setOpen(false)} onKeyDown={(event) => { if (event.key === 'Escape') event.stopPropagation(); }}>
      <header><h2>Esempio guidato</h2><button ref={leave} className="ghost small" type="button" onClick={() => modal.current?.close()}>Torna alla chat</button></header>
      <h3 ref={prompt} tabIndex={-1}>{last ? solution ? 'Soluzione del terzo caso' : 'Terzo caso, senza aiuti'
        : solution ? 'Soluzione del secondo caso' : 'Secondo caso, manca un passo'}</h3>
      <p>{view.task}</p>
      <p className="example-value">{view.variable}: <strong>{last ? view.independent.given : view.completion.given}</strong></p>
      {!last && <p>{view.completion.step}</p>}
      {solution ? <>
        {draft.trim() && <div className="example-note"><strong>Il tuo appunto</strong><p>{draft}</p></div>}
        <p><strong>Il ragionamento del Tutor</strong></p>
        {last && <p>{solution.step}</p>}
        <p>{solution.result}</p>
        {view.phase === 'review' ? <>
          <small>Quale passaggio è rimasto uguale cambiando il dato?</small>
          <details><summary>Confronta con il secondo caso</summary>
            <p>{view.variable}: {view.completion.given}</p><p>{view.completion.step}</p><p>{view.completion.result}</p>
          </details>
        </> : <div className="teach-actions"><button type="button" className="primary" onClick={() => setPractice(true)}>Prova con altri dati</button></div>}
      </> : <>
        <label htmlFor={id}>{last ? 'Come risolvi il caso?' : 'Come concludi?'}</label>
        <textarea id={id} rows={3} autoComplete="off" spellCheck={false} aria-describedby={`${id}-help`} value={draft}
          onChange={(event) => {
            const next = { ...notes, [part]: event.target.value };
            if (next.completion || next.independent) {
              drafts.current ??= new Map();
              drafts.current.set(entryId, { sessionId, notes: next });
            } else drafts.current?.delete(entryId);
            setNotes(next);
          }} />
        <small id={`${id}-help`}>Appunto facoltativo, solo qui. Si perde se ricarichi o cambi chat. Nessun voto.</small>
        {status === 'uncertain' ? <p role="alert">Conferma non ricevuta. <button ref={retry} type="button" onClick={reveal}>Riprova</button></p>
          : status === 'refused' ? <p role="alert">Soluzione non disponibile. Torna alla chat e riapri l’esempio quando puoi riprendere lo studio.</p>
          : <div className="teach-actions"><button type="button" className="primary" disabled={status === 'sending'} onClick={reveal}>
            {status === 'sending' ? 'Apro la soluzione…' : draft.trim() ? 'Confronta' : last ? 'Mostra la soluzione' : 'Mostra il passaggio'}
          </button></div>}
      </>}
    </dialog>, document.body)}
  </div>;
}
