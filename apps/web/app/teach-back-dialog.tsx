'use client';

import { useContext, useId, useLayoutEffect, useReducer, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { TeachBackStrategy } from '@mentat/contract';
import { MentatApiError, type MentatClient, newCommandId } from '@mentat/sdk';
import { NotebookContext } from './notebook-context';
import { canSubmit, currentDraft, explanationLimit, recoverTeachBack, topicLimit, transition, validTopic, type Anchor, type Explanation, type GuidePoint, type Section, type Submission, type TeachBackState } from './teach-back';
import { SocraticDialog } from './socratic-dialog';

const roles = {
  spiega: { label: 'Spiega', hint: 'Il Tutor ti indica il passaggio che funziona o quello da rivedere. Anche una formula può bastare.' },
  critico: { label: 'Critico', hint: 'Il Critico vede solo la scelta che invii. Puoi cambiare idea o fermarti.' },
  allievo: { label: 'Allievo', hint: 'Scrivi la regola e, se lo hai, un risultato da confrontare. Senza un risultato l’Allievo prova un caso nuovo.' },
} satisfies Record<TeachBackStrategy, { label: string; hint: string }>;
const choices = [undefined, ...Object.keys(roles) as TeachBackStrategy[]];
export const roleLabel = (role: TeachBackStrategy) => roles[role].label;

type Visible = Exclude<TeachBackState, { phase: 'closed' | 'guiding' }>;
function Dialog({ state, anchor, title, draft, edit, close, send, discard, outdated }: {
  outdated: boolean; draft: Explanation;
  state: Visible; anchor: Anchor | null; title: string; edit(patch: Partial<Omit<Explanation, 'reference'>>): void; close(): void; send(): void; discard(): void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const notice = useRef<HTMLParagraphElement>(null);
  const id = useId();
  const [openedTitle] = useState(title);
  useLayoutEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    input.current?.focus();
    return () => dialog.close();
  }, []);
  useLayoutEffect(() => {
    if (state.phase === 'uncertain' || state.phase === 'refused') notice.current?.focus();
  }, [state.phase]);
  const defense = state.phase === 'editing' ? state.defense : undefined;
  const answering = state.phase === 'editing' ? !!defense : state.request.teachBack.strategy === 'critico' && state.request.teachBack.critic === 'answer';
  const choosing = draft.strategy === 'critico' && !answering;
  const value = choosing && state.phase === 'editing' ? draft.choice ?? '' : draft.text;
  const stale = state.phase === 'editing' && !currentDraft(state.anchor, anchor);
  const locked = state.phase !== 'editing' || stale;
  const feedback = state.phase === 'editing' && !stale ? state.feedback : undefined;
  const showHint = !locked && (choosing || !feedback);
  const issue = outdated ? 'La fonte è cambiata. Copia il testo e riapri il brano.'
    : state.phase === 'uncertain' && !canSubmit(state, anchor) ? 'Conferma non ricevuta. La chat non è disponibile per la riprova. Copia il testo.'
    : state.phase === 'uncertain' ? 'Conferma non ricevuta. Riprova lo stesso invio senza duplicarlo.'
    : state.phase === 'refused' && state.reason === 'passage' ? 'Spiegazione non inviata. La fonte è cambiata. Copia il testo e riapri il brano.'
    : state.phase === 'refused' && state.reason === 'exercise' ? 'Invio bloccato. Copia il testo e termina la prova prima di usare Teach Back.'
    : state.phase === 'refused' ? `${choosing ? 'Scelta' : answering ? 'Risposta' : 'Spiegazione'} non inviata. Copia il testo e riapri Teach Back nella chat attuale.`
    : stale ? 'La chat è cambiata. Copia il testo e riapri Teach Back.'
    : choosing ? !validTopic(value) ? `Scrivi la scelta su una riga di massimo ${topicLimit} caratteri.` : null
    : !answering && !validTopic(draft.topic) ? `Scrivi il concetto su una riga di massimo ${topicLimit} caratteri.`
    : value.length > explanationLimit ? `Riduci il testo a ${explanationLimit} caratteri.` : null;
  const compact = !!draft.reference || draft.strategy === 'critico' || draft.strategy === 'allievo' || !!feedback;
  return <dialog ref={ref} aria-label="Teach Back" className="study-coach teach-back" data-compact={compact || undefined} onCancel={close}
    onKeyDown={(event) => { if (event.key === 'Escape') event.stopPropagation(); }}>
    <header><h2>Teach Back</h2><button data-testid="teach-back-close" className="ghost small" type="button" onClick={close}>Riprendi lo studio</button></header>
    {answering ? defense && <div className="study-advice" id={`${id}-question`}>
      <strong>La tua scelta</strong> · {defense.choice}<p>{defense.question}</p>
    </div> : choosing ? <p id={`${id}-choice`}>Scrivi la scelta senza i motivi. Una riga, massimo {topicLimit} caratteri.</p>
      : <>
        {feedback
          ? <p id={`${id}-feedback`}><strong>Sulla versione precedente</strong><br /><span style={{ whiteSpace: 'pre-wrap' }}>{feedback}</span></p>
          : !draft.reference && <p>Spiega un’idea al Tutor con parole tue. Non ricevi un voto. Se hai una domanda aperta, resta in sospeso.</p>}
        {draft.reference && <p id={`${id}-reference`}>Il Tutor riceve la spiegazione e il concetto, non il brano. Nessun voto. Le domande in sospeso restano aperte.</p>}
        <label htmlFor={`${id}-topic`}>Concetto</label>
        <input data-testid="teach-back-topic" id={`${id}-topic`} type="text" placeholder={openedTitle} value={draft.topic ?? ''} readOnly={locked} onChange={(e) => edit({ topic: e.target.value })} />
      </>}
    <label htmlFor={`${id}-text`}>{choosing ? 'La tua scelta' : answering ? 'La tua risposta' : 'La tua spiegazione'}</label>
    <textarea data-testid="teach-back-text" id={`${id}-text`} ref={input} rows={choosing ? 2 : 4} readOnly={locked} value={value}
      onChange={(e) => edit(choosing ? { choice: e.target.value } : { text: e.target.value })}
      aria-describedby={[defense && `${id}-question`, choosing && `${id}-choice`, feedback && `${id}-feedback`, draft.reference && `${id}-reference`].filter(Boolean).join(' ') || undefined}
      placeholder={choosing ? 'Scelgo…' : answering ? undefined : 'Descrivi un passaggio, una scelta o una regola.'} />
    {answering ? <p>Il Critico legge solo la scelta e questa risposta. Puoi anche dire che non sai.</p>
      : <fieldset disabled={locked} aria-describedby={showHint ? `${id}-hint` : undefined}>
      <legend>Chi ti risponde?</legend>
      <div className="teach-roles">{choices.map((strategy) => draft.reference && strategy === 'critico' ? null : <label key={strategy ?? 'tutor'}>
        <input data-testid={`teach-back-role-${strategy ?? 'tutor'}`} type="radio" name={id} checked={draft.strategy === strategy} onChange={() => edit({ strategy })} />
        {strategy ? roleLabel(strategy) : 'Sceglie il Tutor'}
      </label>)}</div>
      {showHint && <p role="status" id={`${id}-hint`}>{draft.strategy ? roles[draft.strategy].hint : 'Il Tutor legge la tua spiegazione e sceglie come risponderti.'}</p>}
    </fieldset>}
    {issue && <p ref={notice} role="alert" tabIndex={-1}>{issue}</p>}
    <div className="teach-actions">
      {state.phase === 'uncertain' && <button data-testid="teach-back-discard" className="ghost" type="button" onClick={discard}>Non riprovare</button>}
      {state.phase !== 'refused' && <button data-testid="teach-back-send" type="button" className="primary" disabled={!canSubmit(state, anchor)} onClick={send} aria-busy={state.phase === 'sending'}>
        {state.phase === 'uncertain' ? 'Riprova invio' : state.phase === 'sending' ? 'Invio in corso…'
          : choosing ? 'Invia scelta' : answering ? 'Invia risposta' : 'Invia spiegazione'}
      </button>}
    </div>
  </dialog>;
}

export function useTeachBack({ client, projectId, section, anchor, ready, title, follow, guideReady, focusComposer }: {
  client: MentatClient; projectId: string; section: Section; anchor: Anchor | null; ready: boolean; title: string; follow(request: Submission): void;
  guideReady: boolean; focusComposer(): void;
}) {
  const key = `mentat-teach-back:${section.sessionId}`;
  const [state, dispatch] = useReducer(transition, section, (initial) => {
    try { return recoverTeachBack(sessionStorage.getItem(key), initial); } catch { return recoverTeachBack(null, initial); }
  });
  const notes = useContext(NotebookContext);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const reference = state.phase === 'editing' ? state.draft.reference : undefined;
  const outdated = !!reference && !notes?.data?.sources.some((source) => source.sourceId === reference.sourceId && source.version === reference.version);
  const guided = state.phase === 'guiding' || ('request' in state && state.request.teachBack.strategy === 'socratic');
  const target = !outdated && (!guided || guideReady) && (ready || state.phase === 'uncertain') ? anchor : null;
  if (guided && 'request' in state && state.hidden && state.request.expectedActivationVersion !== section.expectedActivationVersion) dispatch({ type: 'reset' });
  const open = (seed?: Partial<Explanation>, feedback?: string) => { if (ready && anchor) dispatch({ type: 'open', anchor, seed, feedback }); };
  const answer = (choice: string, question: string) => { if (ready && anchor) dispatch({ type: 'open', anchor, defense: { choice, question } }); };
  const guide = (point: GuidePoint) => { if (ready && anchor && guideReady) dispatch({ type: 'guide', anchor, point }); };
  function close() {
    if (state.phase === 'refused') persist(state.request, 'forget');
    dispatch({ type: 'close' });
    requestAnimationFrame(() => { if (guided) focusComposer(); else if (document.activeElement === document.body) triggerRef.current?.focus(); });
  }
  function persist(request: Submission, operation: 'save' | 'forget' | 'refused', reason?: string) {
    try {
      if (operation === 'save') sessionStorage.setItem(key, JSON.stringify(request));
      else if (JSON.parse(sessionStorage.getItem(key) ?? 'null')?.commandId === request.commandId) {
        if (operation === 'forget') sessionStorage.removeItem(key);
        else sessionStorage.setItem(key, JSON.stringify({ commandId: request.commandId, refused: request, reason }));
      }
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
    follow(request);
    try {
      await client.sendTutorMessage(projectId, request);
      persist(request, 'forget');
      if (guided) requestAnimationFrame(() => { if (document.activeElement === document.body) focusComposer(); });
      dispatch({ type: 'accepted', commandId });
    } catch (error) {
      if (!(error instanceof MentatApiError) || error.status >= 500
          || (state.phase === 'uncertain' && (error.status === 401 || error.status === 403))) {
        dispatch({ type: 'uncertain', commandId });
        return;
      }
      const conflict = error.details && 'conflictType' in error.details ? error.details.conflictType : null;
      const reason = conflict === 'notebook_passage_unavailable' ? 'passage' : conflict === 'exercise_answer_required' ? 'exercise' : undefined;
      persist(request, guided ? 'forget' : 'refused', reason);
      dispatch({ type: 'refused', commandId, reason });
    }
  }
  const available = !!anchor && ready && state.phase === 'closed';
  const trigger = state.phase === 'uncertain' || state.phase === 'refused'
    ? <button data-testid="teach-back-resume" ref={triggerRef} className="small study-open" type="button" aria-haspopup="dialog" onClick={() => dispatch({ type: 'show' })}>Verifica invio {guided ? 'guida' : 'Teach Back'}</button>
    : <button data-testid="teach-back-open" ref={triggerRef} className="ghost small study-open" type="button" aria-haspopup="dialog" disabled={!available} onClick={() => open()}>Teach Back</button>;
  function discard() {
    if (state.phase !== 'uncertain') return;
    persist(state.request, 'forget');
    dispatch({ type: 'discard' });
    if (guided) requestAnimationFrame(focusComposer);
  }
  function content() {
    if (state.phase === 'closed' || ('hidden' in state && state.hidden)) return null;
    const actions = { anchor: target, close, send, discard };
    if (state.phase === 'guiding') return <SocraticDialog state={state} {...actions} />;
    let draft: Explanation;
    if (state.phase === 'editing') draft = state.draft;
    else {
      const { teachBack, text } = state.request;
      if (teachBack.strategy === 'socratic') return <SocraticDialog state={state} {...actions} />;
      draft = { text, ...teachBack };
    }
    return <Dialog state={state} draft={draft} {...actions} outdated={outdated} title={title} edit={(patch) => dispatch({ type: 'edit', patch })} />;
  }
  const modal = content();
  const refusedGuide = guided && state.phase === 'refused' && state.hidden;
  return { available, open, answer, guide, trigger, refusedGuide, dialog: modal && createPortal(modal, document.body) };
}
