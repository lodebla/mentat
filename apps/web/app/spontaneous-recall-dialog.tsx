'use client';

import { useId, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { recall, startRecall, type RecallEvent, type RecallState } from './spontaneous-recall';
import { currentContext, markKey, type VerifyAnchor } from './verify-concept';
import { reserveMark } from './verify-concept-dialog';
import { substantive } from './verify-evidence';

type Opened = { anchor: VerifyAnchor; topic?: string; state: RecallState };
type Shown = Exclude<RecallState, { phase: 'expired' }>;

export function useSpontaneousRecall(current: VerifyAnchor | null, composer: RefObject<HTMLTextAreaElement | null>) {
  const [opened, setOpened] = useState<Opened | null>(null);
  if (opened && opened.state.phase !== 'expired' && !currentContext(opened.anchor, current)) {
    setOpened({ anchor: opened.anchor, state: recall(opened.state, { type: 'expire' }) });
  }
  const reading = opened?.state.phase === 'reading';
  function dispatch(event: RecallEvent) {
    if (!opened) return;
    const state = recall(opened.state, event);
    if (state === opened.state) return;
    if (event.type === 'commit' || event.type === 'read') {
      const { anchor } = opened;
      reserveMark(markKey(anchor, { kind: 'node', id: anchor.conceptId }), anchor.afterTurnId);
    }
    setOpened({ ...opened, state });
  }
  function close() {
    setOpened(null);
    requestAnimationFrame(() => composer.current?.focus());
  }
  const back = () => dispatch({ type: 'back' });
  return {
    open(anchor: VerifyAnchor, topic: string | undefined) {
      setOpened({ anchor, topic, state: startRecall() });
    },
    reading,
    back,
    dialog: opened && (opened.state.phase === 'recall' || opened.state.phase === 'compare')
      && <SpontaneousRecallDialog state={opened.state} topic={opened.topic} dispatch={dispatch} close={close} />,
    strip: reading && <RecallStrip onBack={back} close={close} />,
  };
}

function RecallStrip({ onBack, close }: { onBack(): void; close(): void }) {
  const back = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => { back.current?.focus(); }, []);
  return <div className="tutor-return recall-strip" role="group" aria-label="Richiamo a memoria" data-testid="recall-strip">
    <span>Chat in sola lettura</span>
    <button ref={back} type="button" className="ghost small" data-testid="recall-back" onClick={onBack}>Torna al confronto</button>
    <button type="button" className="ghost small" data-testid="recall-strip-close" onClick={close}>Chiudi il richiamo</button>
  </div>;
}

function SpontaneousRecallDialog({ state, topic, dispatch, close }: {
  state: Shown; topic: string | undefined; dispatch(event: RecallEvent): void; close(): void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const id = useId();
  useLayoutEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);
  useLayoutEffect(() => {
    const element = dialog.current!;
    const input = field.current!;
    element.scrollTop = 0;
    input.focus({ preventScroll: true });
    input.setSelectionRange(input.value.length, input.value.length);
    if (input.getBoundingClientRect().bottom > element.getBoundingClientRect().bottom) input.scrollIntoView({ block: 'nearest' });
  }, [state.phase]);
  const attempted = state.phase === 'recall' && substantive(state.draft);
  return createPortal(<dialog ref={dialog} aria-labelledby={`${id}-title`} className="study-coach teach-back spontaneous-recall" data-compact
    onCancel={(event) => { event.preventDefault(); close(); }} onKeyDown={(event) => { if (event.key === 'Escape') event.stopPropagation(); }}>
    <header><h2 id={`${id}-title`}>Richiamo a memoria</h2>
      <button className="ghost small" type="button" data-testid="recall-close" onClick={close}>Chiudi il richiamo</button></header>
    {topic && <p>Tema scelto da te · <bdi>{topic}</bdi></p>}
    {state.phase === 'recall' ? <>
      <p id={`${id}-prompt`}>Senza guardare la chat o gli appunti, spiega con parole tue cosa succede e perché. Metti un punto interrogativo dove hai un dubbio.</p>
      <label htmlFor={`${id}-draft`}>Cosa ricordi?</label>
      <textarea ref={field} id={`${id}-draft`} rows={6} autoComplete="off" autoCorrect="off" spellCheck={false} value={state.draft} aria-describedby={`${id}-prompt ${id}-private`}
        onChange={(event) => dispatch({ type: 'write', text: event.target.value })} />
      <p id={`${id}-private`}><small>Mentat non invia il testo, non dà un voto e non cambia il ripasso. Se esci o ricarichi, il testo si perde.</small></p>
      <div className="teach-actions">
        <button type="button" className="primary" data-testid="recall-commit" disabled={!attempted} onClick={() => dispatch({ type: 'commit' })}>Fissa il tentativo</button>
        {!attempted && <button type="button" data-testid="recall-blank" onClick={() => dispatch({ type: 'blank' })}>Non ricordo</button>}
      </div>
    </> : <>
      <h3>Il tuo primo tentativo</h3>
      <p className="recall-first" data-testid="recall-first" dir="auto">{state.first ?? 'Non ricordavo'}</p>
      <p id={`${id}-check`}>{state.first === null ? 'Scegli una cosa che vuoi capire e cercala in una fonte affidabile.' : 'Confronta un passaggio del tuo tentativo con una fonte affidabile.'} Se non hai una fonte, annota il dubbio.</p>
      <label htmlFor={`${id}-note`}>Cosa vuoi correggere o verificare?</label>
      <textarea ref={field} id={`${id}-note`} rows={4} autoComplete="off" autoCorrect="off" spellCheck={false} value={state.note} aria-describedby={`${id}-check ${id}-apart`}
        onChange={(event) => dispatch({ type: 'note', text: event.target.value })} />
      <p id={`${id}-apart`}><small>La nota resta separata e il primo tentativo non cambia. Chiudendo o ricaricando perdi i testi.</small></p>
      <div className="teach-actions">
        <button type="button" data-testid="recall-read" aria-describedby={`${id}-read`} onClick={() => dispatch({ type: 'read' })}>Rileggi la chat</button>
      </div>
      <p id={`${id}-read`}><small>Vedi solo i messaggi già presenti, poi torni qui.</small></p>
    </>}
  </dialog>, document.body);
}
