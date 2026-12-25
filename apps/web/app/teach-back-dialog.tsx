'use client';

import { useId, useLayoutEffect, useReducer, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { TeachBackStrategy } from '@mentat/contract';
import { MentatApiError, type MentatClient, newCommandId } from '@mentat/sdk';
import { canSubmit, currentDraft, explanationLimit, recoverTeachBack, topicLimit, transition, validTopic, type Anchor, type Explanation, type Section, type Submission, type TeachBackState } from './teach-back';

const roles = {
  spiega: { label: 'Spiega', hint: 'Il Tutor ti indica il passaggio che funziona o quello da rivedere. Anche una formula può bastare.' },
  critico: { label: 'Critico', hint: 'Il Tutor ti chiede quale dato ti farebbe cambiare scelta.' },
  allievo: { label: 'Allievo', hint: 'Il Tutor prova la tua regola con dati diversi. Controlla se il risultato torna.' },
} satisfies Record<TeachBackStrategy, { label: string; hint: string }>;
const choices = [undefined, ...Object.keys(roles) as TeachBackStrategy[]];
export const roleLabel = (role: TeachBackStrategy) => roles[role].label;

type Visible = Exclude<TeachBackState, { phase: 'closed' }>;
function Dialog({ state, anchor, title, edit, close, send, discard }: {
  state: Visible; anchor: Anchor | null; title: string; edit(patch: Partial<Explanation>): void; close(): void; send(): void; discard(): void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const id = useId();
  const [openedTitle] = useState(title);
  useLayoutEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    input.current?.focus();
    return () => dialog.close();
  }, []);
  const draft = state.phase === 'editing' ? state.draft : { text: state.request.text, ...state.request.teachBack };
  const stale = state.phase === 'editing' && !currentDraft(state.anchor, anchor);
  const locked = state.phase !== 'editing' || stale;
  const feedback = state.phase === 'editing' && !stale ? state.feedback : undefined;
  const issue = state.phase === 'uncertain' ? 'Conferma non ricevuta. Riprova lo stesso invio senza duplicarlo.'
    : state.phase === 'refused' ? 'Spiegazione non inviata. Copia il testo e riapri Teach Back nella chat attuale.'
    : stale ? 'La chat è cambiata. Copia il testo e riapri Teach Back.'
    : !validTopic(draft.topic) ? `Scrivi il concetto su una riga di massimo ${topicLimit} caratteri.`
    : draft.text.length > explanationLimit ? `Riduci la spiegazione a ${explanationLimit} caratteri.` : null;
  return <dialog ref={ref} aria-label="Teach Back" className="study-coach teach-back" onCancel={close}
    onKeyDown={(event) => { if (event.key === 'Escape') event.stopPropagation(); }}>
    <header><h2>Teach Back</h2><button className="ghost small" type="button" onClick={close}>Riprendi lo studio</button></header>
    {feedback
      ? <p id={`${id}-feedback`}><strong>Sulla versione precedente</strong><br /><span style={{ whiteSpace: 'pre-wrap' }}>{feedback}</span></p>
      : <p>Spiega un’idea al Tutor con parole tue. Non ricevi un voto. Se hai una domanda aperta, resta in sospeso.</p>}
    <label htmlFor={`${id}-topic`}>Concetto</label>
    <input id={`${id}-topic`} type="text" placeholder={openedTitle} value={draft.topic ?? ''} readOnly={locked} onChange={(e) => edit({ topic: e.target.value })} />
    <label htmlFor={`${id}-text`}>La tua spiegazione</label>
    <textarea id={`${id}-text`} ref={input} rows={4} readOnly={locked} value={draft.text} onChange={(e) => edit({ text: e.target.value })}
      aria-describedby={feedback ? `${id}-feedback` : undefined}
      placeholder="Descrivi un passaggio, una scelta o una regola." />
    <fieldset disabled={locked} aria-describedby={feedback ? undefined : `${id}-hint`}>
      <legend>Chi ti risponde?</legend>
      <div className="teach-roles">{choices.map((strategy) => <label key={strategy ?? 'tutor'}>
        <input type="radio" name={id} checked={draft.strategy === strategy} onChange={() => edit({ strategy })} />
        {strategy ? roleLabel(strategy) : 'Sceglie il Tutor'}
      </label>)}</div>
      {!feedback && <p role="status" id={`${id}-hint`}>{draft.strategy ? roles[draft.strategy].hint : 'Il Tutor legge la tua spiegazione e sceglie come risponderti.'}</p>}
    </fieldset>
    {issue && <p role="alert">{issue}</p>}
    <div className="teach-actions">
      {state.phase === 'uncertain' && <button className="ghost" type="button" onClick={discard}>Non riprovare</button>}
      {state.phase !== 'refused' && <button type="button" className="primary" disabled={!canSubmit(state, anchor)} onClick={send} aria-busy={state.phase === 'sending'}>
        {state.phase === 'uncertain' ? 'Riprova invio' : state.phase === 'sending' ? 'Invio in corso…' : 'Invia spiegazione'}
      </button>}
    </div>
  </dialog>;
}

export function useTeachBack({ client, projectId, section, anchor, ready, title, follow }: {
  client: MentatClient; projectId: string; section: Section; anchor: Anchor | null; ready: boolean; title: string; follow(): void;
}) {
  const key = `mentat-teach-back:${section.sessionId}`;
  const [state, dispatch] = useReducer(transition, section, (initial) => {
    try { return recoverTeachBack(sessionStorage.getItem(key), initial); } catch { return recoverTeachBack(null, initial); }
  });
  const target = ready || state.phase === 'uncertain' ? anchor : null;
  if ('request' in state && state.request.expectedActivationVersion !== section.expectedActivationVersion) dispatch({ type: 'reset' });
  const open = (seed?: Partial<Explanation>, feedback?: string) => { if (ready && anchor) dispatch({ type: 'open', anchor, seed, feedback }); };
  const close = () => dispatch({ type: 'close' });
  function persist(request: Submission, operation: 'save' | 'forget') {
    try {
      if (operation === 'save') sessionStorage.setItem(key, JSON.stringify(request));
      else if (JSON.parse(sessionStorage.getItem(key) ?? 'null')?.commandId === request.commandId) sessionStorage.removeItem(key);
    } catch { /* storage disabled */ }
  }
  async function send() {
    if (!canSubmit(state, target)) return;
    const event = { type: 'send' as const, anchor: target, commandId: state.phase === 'uncertain' ? state.request.commandId : newCommandId() };
    const next = transition(state, event);
    if (next.phase !== 'sending') return;
    dispatch(event);
    const { request } = next;
    const { commandId } = request;
    persist(request, 'save');
    follow();
    try {
      await client.sendTutorMessage(projectId, request);
      persist(request, 'forget');
      dispatch({ type: 'accepted', commandId });
    } catch (error) {
      const refused = error instanceof MentatApiError && error.status < 500;
      if (refused) persist(request, 'forget');
      dispatch({ type: refused ? 'refused' : 'uncertain', commandId });
    }
  }
  const available = !!anchor && ready && state.phase === 'closed';
  const trigger = state.phase === 'uncertain' || state.phase === 'refused'
    ? <button className="small study-open" type="button" aria-haspopup="dialog" onClick={() => dispatch({ type: 'show' })}>Verifica invio Teach Back</button>
    : <button className="ghost small study-open" type="button" aria-haspopup="dialog" disabled={!available} onClick={() => open()}>Teach Back</button>;
  const dialog = state.phase !== 'closed' && !('hidden' in state && state.hidden) && createPortal(
    <Dialog state={state} anchor={target} title={title} close={close} edit={(patch) => dispatch({ type: 'edit', patch })} send={() => void send()}
      discard={() => { if (state.phase === 'uncertain') { persist(state.request, 'forget'); dispatch({ type: 'discard' }); } }} />,
    document.body);
  return { available, open, trigger, dialog };
}
