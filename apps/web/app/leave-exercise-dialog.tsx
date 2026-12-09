'use client';

import { useEffect, useRef } from 'react';
import { Icon } from './icons';

/**
 * Shown when a node change, or «Metti in pausa» (`ending`), meets an exercise without an answer. Opening it records nothing:
 * «Torna all’esercizio» is the default (it holds the focus) and also the outcome of Esc; only the «Non lo so» choice changes anything.
 */
export function LeaveExerciseDialog({ busy, onBack, onDontKnow, choosingNode = false, ending = false }: { busy: boolean; onBack: () => void; onDontKnow: () => void; choosingNode?: boolean; ending?: boolean }) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    if (dialog.current && !dialog.current.open) dialog.current.showModal();
  }, []);
  return (
    <dialog
      className="leave-exercise-dialog"
      ref={dialog}
      aria-labelledby="leave-exercise-title"
      onCancel={(event) => { event.preventDefault(); onBack(); }}
    >
      <h2 id="leave-exercise-title"><Icon name="alert" size={20} />Hai un esercizio senza risposta</h2>
      <p>{ending ? 'Per mettere in pausa la sessione' : 'Per cambiare nodo'} rispondi all’esercizio oppure scegli «Non lo so»: così il Tutor sa a che punto sei.</p>
      <div className="actions">
        <button type="button" className="primary" data-testid="leave-exercise-back" autoFocus onClick={onBack}><Icon name="arrowLeft" />Torna all’esercizio</button>
        <button type="button" className="ghost" data-testid="leave-exercise-dont-know" disabled={busy} aria-busy={busy} onClick={onDontKnow}>{ending ? 'Rispondo “Non lo so” e metto in pausa' : choosingNode ? 'Scegli un nodo e rispondi “Non lo so” al cambio' : 'Rispondo “Non lo so” e cambio nodo'}</button>
      </div>
    </dialog>
  );
}
