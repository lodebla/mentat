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

const STAGE: Record<ExampleView['phase'], number> = { completion: 0, contrast: 0, practice: 1, review: 2, compared: 2 };

function furthestView(live: ExampleView, page?: ExampleView) {
  return page && STAGE[page.phase] > STAGE[live.phase] ? page : live;
}

export function ExampleGuide({ client, projectId, sessionId, entryId, seq, version, example, older, onFollow }: {
  client: MentatClient; projectId: string; sessionId: string; entryId: string; seq: number; version: number; example: ExampleView; older: boolean;
  onFollow: (stale: boolean) => void;
}) {
  const [open, setOpen] = useState(false);
  const [practice, setPractice] = useState(false);
  const drafts = useContext(DraftContext)!;
  const [notes, setNotes] = useState(() => drafts.current?.get(entryId)?.notes ?? { completion: '', independent: '', contrast: '' });
  const [refreshed, setRefreshed] = useState<ExampleView>();
  const [lookup, setLookup] = useState<'loading' | 'failed'>();
  const [submission, setSubmission] = useState<Submission>();
  const modal = useRef<HTMLDialogElement>(null);
  const prompt = useRef<HTMLHeadingElement>(null);
  const retry = useRef<HTMLButtonElement>(null);
  const leave = useRef<HTMLButtonElement>(null);
  const id = useId();
  const view = furthestView(example, refreshed);
  const contrast = view.phase === 'contrast' || view.phase === 'compared';
  const done = view.phase === 'review' || view.phase === 'compared';
  const last = view.phase === 'review' || (view.phase === 'practice' && practice);
  const part: Part = contrast ? 'contrast' : last ? 'independent' : 'completion';
  const draft = notes[part];
  const solution = view.phase === 'review' ? view.independent : view.phase === 'practice' && !practice ? view.completion : null;
  const revealed = view.phase === 'compared' || solution !== null;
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
    if (!open || revealed) return;
    if (status === 'uncertain') retry.current?.focus();
    if (status === 'refused') leave.current?.focus();
  }, [open, revealed, status]);

  async function refresh() {
    const page = await client.getConversationPage(projectId, { sessionId, before: seq + 1, limit: 1 });
    const current = page.entries.find((item) => item.entryId === entryId)?.example;
    if (current) setRefreshed((previous) => furthestView(current, previous));
    return current;
  }

  async function show() {
    if (older && !done) {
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

  function close() {
    modal.current?.close();
    setOpen(false);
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
  const title = contrast ? 'Confronto fra casi' : 'Esempio guidato';
  const start = view.phase === 'compared' ? 'Rivedi il confronto' : contrast ? 'Confronta i casi'
    : view.phase === 'review' ? 'Rivedi le soluzioni' : older ? 'Apri l’esempio'
    : view.phase === 'completion' ? 'Completa il caso' : 'Riprendi l’esempio';
  const note = draft.trim() && <div className="example-note"><strong>Il tuo appunto</strong><p>{draft}</p></div>;
  const form = <>
    <label htmlFor={id}>{contrast ? 'Quale condizione cambia la conclusione e perché?' : last ? 'Come risolvi il caso?' : 'Come concludi?'}</label>
    <textarea id={id} rows={3} autoComplete="off" spellCheck={false} aria-describedby={`${id}-help`} value={draft}
      onChange={(event) => {
        const next = { ...notes, [part]: event.target.value };
        if (next.completion || next.independent || next.contrast) {
          drafts.current ??= new Map();
          drafts.current.set(entryId, { sessionId, notes: next });
        } else drafts.current?.delete(entryId);
        setNotes(next);
      }} />
    <small id={`${id}-help`}>Appunto facoltativo, solo qui. Si perde se ricarichi o cambi chat. Nessun voto.</small>
    {status === 'uncertain' ? <p role="alert">Conferma non ricevuta. <button ref={retry} type="button" onClick={reveal}>Riprova</button></p>
      : status === 'refused' ? <p role="alert">{contrast ? 'Regola non disponibile. Torna alla chat e riapri il confronto quando puoi riprendere lo studio.'
        : 'Soluzione non disponibile. Torna alla chat e riapri l’esempio quando puoi riprendere lo studio.'}</p>
      : <div className="teach-actions"><button type="button" className="primary" disabled={status === 'sending'} onClick={reveal}>
        {status === 'sending' ? contrast ? 'Apro la regola…' : 'Apro la soluzione…'
          : contrast ? 'Mostra la regola' : draft.trim() ? 'Confronta' : last ? 'Mostra la soluzione' : 'Mostra il passaggio'}
      </button></div>}
  </>;
  return <div className="teach-actions">
    <button className="small" type="button" aria-haspopup="dialog" aria-busy={lookup === 'loading'} onClick={() => { if (lookup !== 'loading') void show(); }}>{start}</button>
    {lookup === 'failed' && <p role="alert">{contrast ? 'Non ho potuto aggiornare il confronto. Riprova ad aprirlo.' : 'Non ho potuto aggiornare l’esempio. Riprova ad aprirlo.'}</p>}
    {open && createPortal(<dialog ref={modal} aria-label={title} className="study-coach teach-back worked-example" data-compact
      onCancel={(event) => { event.preventDefault(); close(); }} onKeyDown={(event) => { if (event.key === 'Escape') event.stopPropagation(); }}>
      <header><h2>{title}</h2><button ref={leave} className="ghost small" type="button" onClick={close}>Torna alla chat</button></header>
      {contrast ? <>
        <h3 ref={prompt} tabIndex={-1}>{view.phase === 'compared' ? 'La regola' : 'In quale dei due casi vale l’ipotesi?'}</h3>
        <p>{view.situation}</p>
        <p><strong>Ipotesi</strong> · {view.claim}</p>
        <dl className="example-cases">
          <div><dt>Caso A</dt><dd>{view.caseA}</dd></div>
          <div><dt>Caso B</dt><dd>{view.caseB}</dd></div>
        </dl>
        {view.phase === 'compared' ? <>
          {note}
          <p><strong>Il caso {view.counterexample} è il controesempio.</strong> L’ipotesi vale nel caso {view.counterexample === 'A' ? 'B' : 'A'}.</p>
          <p>{view.rule}</p>
          <small>Quale dettaglio potresti cambiare senza cambiare la conclusione?</small>
        </> : form}
      </> : <>
        <h3 ref={prompt} tabIndex={-1}>{last ? solution ? 'Soluzione del terzo caso' : 'Terzo caso, senza aiuti'
          : solution ? 'Soluzione del secondo caso' : 'Secondo caso, manca un passo'}</h3>
        <p>{view.task}</p>
        <p className="example-value">{view.variable}: <strong>{last ? view.independent.given : view.completion.given}</strong></p>
        {!last && <p>{view.completion.step}</p>}
        {solution ? <>
          {note}
          <p><strong>Il ragionamento del Tutor</strong></p>
          {last && <p>{solution.step}</p>}
          <p>{solution.result}</p>
          {view.phase === 'review' ? <>
            <small>Quale passaggio è rimasto uguale cambiando il dato?</small>
            <details><summary>Confronta con il secondo caso</summary>
              <p>{view.variable}: {view.completion.given}</p><p>{view.completion.step}</p><p>{view.completion.result}</p>
            </details>
          </> : <div className="teach-actions"><button type="button" className="primary" onClick={() => setPractice(true)}>Prova con altri dati</button></div>}
        </> : form}
      </>}
    </dialog>, document.body)}
  </div>;
}
