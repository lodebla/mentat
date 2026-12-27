'use client';

import { createContext, useContext, useId, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import type { ExampleView, RevealExampleRequest } from '@mentat/contract';
import { MentatApiError, type MentatClient, newCommandId } from '@mentat/sdk';
import { EXAMPLE_PHASES, type Isolated } from './tutor-commands';

type Part = RevealExampleRequest['part'];
type Submission = { request: RevealExampleRequest; status: 'sending' | 'uncertain' | 'refused' };
type Drafts = Map<string, { sessionId: string; notes: Record<Part, string> }>;
type Card = Record<'title' | 'start' | 'review' | 'ask' | 'reveal' | 'revealing' | 'refused' | 'lookup', string>;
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

const NO_NOTES: Record<Part, string> = { completion: '', independent: '', contrast: '', challenge: '' };

/** The words of an isolated study; those of the worked example depend on its step. */
const ISOLATED_CARD = {
  contrast: {
    title: 'Confronto fra casi', start: 'Confronta i casi', review: 'Rivedi il confronto', ask: 'Quale condizione cambia la conclusione e perché?',
    reveal: 'Mostra la regola', revealing: 'Apro la regola…', lookup: 'Non ho potuto aggiornare il confronto. Riprova ad aprirlo.',
    refused: 'Regola non disponibile. Torna alla chat e riapri il confronto quando puoi riprendere lo studio.',
  },
  challenge: {
    title: 'Sfida senza voto', start: 'Apri la sfida', review: 'Rivedi la sfida', ask: 'Cosa decidi e perché?',
    reveal: 'Mostra una soluzione', revealing: 'Apro la soluzione…', lookup: 'Non ho potuto aggiornare la sfida. Riprova ad aprirla.',
    refused: 'Soluzione non disponibile. Torna alla chat e riapri la sfida quando puoi riprendere lo studio.',
  },
} as const satisfies Record<Isolated, Card>;

function furthestView(live: ExampleView, page?: ExampleView) {
  return page && EXAMPLE_PHASES[page.phase].stage > EXAMPLE_PHASES[live.phase].stage ? page : live;
}

export function ExampleGuide({ client, projectId, sessionId, entryId, seq, version, example, older, onFollow }: {
  client: MentatClient; projectId: string; sessionId: string; entryId: string; seq: number; version: number; example: ExampleView; older: boolean;
  onFollow: (stale: boolean) => void;
}) {
  const [open, setOpen] = useState(false);
  const [practice, setPractice] = useState(false);
  const drafts = useContext(DraftContext)!;
  const [notes, setNotes] = useState(() => drafts.current?.get(entryId)?.notes ?? NO_NOTES);
  const [refreshed, setRefreshed] = useState<ExampleView>();
  const [lookup, setLookup] = useState<'loading' | 'failed'>();
  const [submission, setSubmission] = useState<Submission>();
  const modal = useRef<HTMLDialogElement>(null);
  const prompt = useRef<HTMLHeadingElement>(null);
  const retry = useRef<HTMLButtonElement>(null);
  const leave = useRef<HTMLButtonElement>(null);
  const id = useId();
  const view = furthestView(example, refreshed);
  const { study, stage } = EXAMPLE_PHASES[view.phase];
  const done = stage === 2;
  const last = view.phase === 'review' || (view.phase === 'practice' && practice);
  const part: Part = study === 'example' ? last ? 'independent' : 'completion' : study;
  const draft = notes[part];
  const solution = view.phase === 'review' ? view.independent : view.phase === 'practice' && !practice ? view.completion : null;
  const revealed = done || solution !== null;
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

  async function show(trigger: HTMLButtonElement) {
    if (older && !done) {
      setLookup('loading');
      try {
        if (!await refresh()) return setLookup('failed');
      } catch {
        setLookup('failed');
        return;
      }
      setLookup(undefined);
      if (trigger.matches(':disabled')) return;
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
  const card: Card = study === 'example' ? {
    title: 'Esempio guidato', review: 'Rivedi le soluzioni',
    start: older ? 'Apri l’esempio' : view.phase === 'completion' ? 'Completa il caso' : 'Riprendi l’esempio',
    ask: last ? 'Come risolvi il caso?' : 'Come concludi?',
    reveal: draft.trim() ? 'Confronta' : last ? 'Mostra la soluzione' : 'Mostra il passaggio', revealing: 'Apro la soluzione…',
    refused: 'Soluzione non disponibile. Torna alla chat e riapri l’esempio quando puoi riprendere lo studio.',
    lookup: 'Non ho potuto aggiornare l’esempio. Riprova ad aprirlo.',
  } : ISOLATED_CARD[study];
  const note = draft.trim() && <div className="example-note"><strong>Il tuo appunto</strong><p>{draft}</p></div>;
  const form = <>
    <label htmlFor={id}>{card.ask}</label>
    <textarea id={id} rows={3} autoComplete="off" spellCheck={false} aria-describedby={`${id}-help`} value={draft}
      onChange={(event) => {
        const next = { ...notes, [part]: event.target.value };
        if (Object.values(next).some(Boolean)) {
          drafts.current ??= new Map();
          drafts.current.set(entryId, { sessionId, notes: next });
        } else drafts.current?.delete(entryId);
        setNotes(next);
      }} />
    <small id={`${id}-help`}>Appunto facoltativo, solo qui. Si perde se ricarichi o cambi chat. Nessun voto.</small>
    {status === 'uncertain' ? <p role="alert">Conferma non ricevuta. <button ref={retry} type="button" onClick={reveal}>Riprova</button></p>
      : status === 'refused' ? <p role="alert">{card.refused}</p>
      : <div className="teach-actions"><button type="button" className="primary" disabled={status === 'sending'} onClick={reveal}>
        {status === 'sending' ? card.revealing : card.reveal}
      </button></div>}
  </>;
  return <div className="teach-actions">
    <button className="small" type="button" aria-haspopup="dialog" aria-busy={lookup === 'loading'} onClick={(event) => { if (lookup !== 'loading') void show(event.currentTarget); }}>{done ? card.review : card.start}</button>
    {lookup === 'failed' && <p role="alert">{card.lookup}</p>}
    {open && createPortal(<dialog ref={modal} aria-label={card.title} className="study-coach teach-back worked-example" data-compact
      onCancel={(event) => { event.preventDefault(); close(); }} onKeyDown={(event) => { if (event.key === 'Escape') event.stopPropagation(); }}>
      <header><h2>{card.title}</h2><button ref={leave} className="ghost small" type="button" onClick={close}>Torna alla chat</button></header>
      {view.phase === 'contrast' || view.phase === 'compared' ? <>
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
      </> : view.phase === 'challenge' || view.phase === 'resolved' ? <>
        <h3 ref={prompt} tabIndex={-1}>{view.phase === 'resolved' ? 'Una soluzione' : 'Un caso nuovo'}</h3>
        <p><strong>{view.situation}</strong></p>
        <p>{view.facts}</p>
        <p><strong>{view.decision}</strong></p>
        {view.phase === 'resolved' ? <>
          {note}
          <p><strong>Una scelta motivata</strong></p>
          <p>{view.solution}</p>
          <p><strong>Il principio</strong> · {view.connection}</p>
          <p><strong>Quando cambia la scelta</strong> · {view.limit}</p>
          <small>Quale dato ti ha aiutato a decidere?</small>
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
