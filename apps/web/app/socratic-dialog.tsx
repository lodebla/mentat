'use client';

import { useId, useLayoutEffect, useRef, useState } from 'react';
import { advance, initial, question, type Socratic } from './socratic';
import { canSubmit, type Anchor, type TeachBackState } from './teach-back';

type Guide = Exclude<TeachBackState, { phase: 'closed' | 'editing' }>;

export function SocraticDialog({ state, anchor, close, send, discard }: {
  state: Guide; anchor: Anchor | null; close(): void; send(): void; discard(): void;
}) {
  const id = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const notice = useRef<HTMLParagraphElement>(null);
  const [step, setStep] = useState<Socratic>(initial);
  const [draft, setDraft] = useState('');
  const current = canSubmit(state, anchor);
  const stale = state.phase === 'guiding' && !current;
  if (stale && step.phase !== 'closed') setStep(advance(step, { type: 'invalidate' }));
  useLayoutEffect(() => {
    const modal = dialog.current!;
    modal.showModal();
    return () => modal.close();
  }, []);
  useLayoutEffect(() => { (input.current ?? notice.current)?.focus(); }, [state.phase, step.phase]);

  function proceed(next: Socratic) {
    if (!current) return;
    setStep(next);
    setDraft('');
    if (next.phase === 'explain') send();
  }
  function leave() {
    setStep(advance(step, { type: 'exit' }));
    close();
  }
  const prompt = question(step);
  const written = advance(step, { type: 'write', text: draft });
  return <dialog ref={dialog} aria-label="Guida passo passo" className="study-coach teach-back socratic" data-compact onCancel={leave}
    onKeyDown={(event) => { if (event.key === 'Escape') event.stopPropagation(); }}>
    <header><h2>Guida passo passo</h2><button className="ghost small" type="button" onClick={leave}>Torna alla chat</button></header>
    {state.phase !== 'guiding' ? <>
      <p>{state.request.text}</p>
      <p ref={notice} tabIndex={-1} role={state.phase === 'sending' ? 'status' : 'alert'}>
        {state.phase === 'sending' ? 'Chiedo la spiegazione…'
          : state.phase === 'uncertain' ? current ? 'Conferma non ricevuta. Puoi riprovare senza duplicare la richiesta.' : 'Conferma non ricevuta. Riprova quando la chat sarà disponibile.'
          : state.phase === 'refused' && state.reason === 'exercise' ? 'Richiesta non inviata. Concludi la prova prima di chiedere aiuto.' : 'Richiesta non inviata. Riapri la guida nella chat attuale.'}
      </p>
      {state.phase === 'uncertain' && <div className="teach-actions">
        <button type="button" className="primary" disabled={!current} onClick={send}>Riprova invio</button>
        <button type="button" className="ghost" onClick={discard}>Non riprovare</button>
      </div>}
    </> : !('attempts' in step) ? <p ref={notice} role="alert" tabIndex={-1}>La chat è cambiata. Riapri la guida quando puoi riprendere lo studio.</p> : <>
      {state.point.question ? <details><summary>Rileggi la domanda su {state.point.title}</summary>
        <p>{state.point.question.text}</p>
        {state.point.question.options && <ol>{state.point.question.options.map((option, i) => <li key={i}>{option}</li>)}</ol>}
      </details> : <p className="socratic-point">{state.point.topic ?? state.point.title}</p>}
      {step.attempts.length > 0 && <div className="socratic-notes"><strong>I tuoi appunti</strong>
        {step.attempts.map((text, i) => <p key={i}>{text}</p>)}
      </div>}
      {prompt ? <>
        <label htmlFor={id} aria-live="polite">{prompt}</label>
        <textarea id={id} ref={input} rows={3} value={draft} aria-describedby={`${id}-help`} onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing) return;
            e.preventDefault();
            if (!e.repeat) proceed(written);
          }} />
      </> : <p ref={notice} tabIndex={-1} role="status">Puoi fermarti qui o chiedere al Tutor di spiegarti il passaggio.</p>}
      <p id={`${id}-help`}>Gli appunti restano qui fino alla chiusura. {prompt ? 'Scrivi “dimmelo” o premi ' : 'Premi '}<strong>Dimmelo</strong> per inviare solo il punto al Tutor.</p>
      <div className="teach-actions">
        {prompt && written.phase !== 'explain' && <button type="button" className="primary" disabled={!draft.trim()} onClick={() => proceed(written)}>Continua</button>}
        {prompt && <button type="button" onClick={() => proceed(advance(step, { type: 'stuck' }))}>Mi blocco</button>}
        <button type="button" className={!prompt || written.phase === 'explain' ? 'primary' : 'ghost'} onClick={() => proceed(advance(step, { type: 'tell' }))}>Dimmelo</button>
      </div>
    </>}
  </dialog>;
}
